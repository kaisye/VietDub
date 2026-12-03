// Hide the extra console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;

use tauri::{AppHandle, Manager, RunEvent, State};

mod douyin_reader;
mod post_assistant;
mod managed_backend;
mod managed_tools;
use managed_tools::{install_9router, start_9router, status_9router};

/// Holds the FastAPI sidecar process so it can be terminated on exit.
struct BackendProcess(Mutex<Option<Child>>);

fn stop_backend_process(state: &BackendProcess) -> Result<(), String> {
    let child = state
        .0
        .lock()
        .map_err(|_| "Backend process lock is unavailable.".to_string())?
        .take();
    if let Some(mut child) = child {
        if child.try_wait().map_err(|err| err.to_string())?.is_none() {
            // The packaged sidecar is a PyInstaller one-file bootloader that runs the
            // real server as its own child. Killing only the bootloader orphans that
            // server (it keeps the port and the database open), so signal the whole
            // process group, give uvicorn a moment to shut down, then force it.
            signal_backend_group(&child, "-TERM");
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
            while child.try_wait().map_err(|err| err.to_string())?.is_none()
                && std::time::Instant::now() < deadline
            {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            signal_backend_group(&child, "-KILL");
            let _ = child.kill();
        }
        child.wait().map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[cfg(unix)]
fn signal_backend_group(child: &Child, signal: &str) {
    // spawn_backend puts the sidecar in its own process group (pgid == pid).
    let _ = Command::new("/bin/kill")
        .args([signal, "--", &format!("-{}", child.id())])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

#[cfg(windows)]
fn signal_backend_group(child: &Child, _signal: &str) {
    // /T ends the bootloader's server child too.
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let _ = Command::new("taskkill")
        .args(["/PID", &child.id().to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

#[tauri::command]
fn prepare_for_update(state: State<'_, BackendProcess>) -> Result<(), String> {
    stop_backend_process(state.inner())
}

/// Locate the repository root by walking up from the current dir and the
/// executable dir until `apps/api/app/main.py` is found. Used only for the dev
/// fallback (running the backend from source via `python -m uvicorn`).
fn find_repo_root() -> Option<PathBuf> {
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            starts.push(dir.to_path_buf());
        }
    }

    for start in starts {
        let mut dir: Option<&Path> = Some(start.as_path());
        while let Some(current) = dir {
            if current.join("apps/api/app/main.py").exists() {
                return Some(current.to_path_buf());
            }
            dir = current.parent();
        }
    }
    None
}

/// Path to the bundled backend sidecar that Tauri places next to the main
/// executable (externalBin copies it there without the target-triple suffix).
fn bundled_sidecar() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let name = if cfg!(windows) {
        "videodubbing-api.exe"
    } else {
        "videodubbing-api"
    };
    let candidate = dir.join(name);
    if candidate.exists() {
        Some(candidate)
    } else {
        None
    }
}

/// Start the FastAPI backend as a child process. Returns `None` when skipped or
/// when the backend cannot be located/launched (the window still opens).
fn spawn_backend(app: &AppHandle) -> Option<Child> {
    if std::env::var("AETHER_DESKTOP_SKIP_BACKEND")
        .map(|v| v == "1")
        .unwrap_or(false)
    {
        eprintln!("[desktop] AETHER_DESKTOP_SKIP_BACKEND=1, not starting the backend.");
        return None;
    }

    // Keep packaged VietDub isolated from the source-development API. Otherwise
    // a locally running VideoDubbing backend on 8386 can serve its database and
    // secrets to the packaged WebView before VietDub's own sidecar starts.
    // 18387, not the classic VietDub's 18386: both apps can be installed side by side.
    let default_port = if cfg!(debug_assertions) {
        "8386"
    } else {
        "18387"
    };
    let port = std::env::var("AETHER_API_PORT").unwrap_or_else(|_| default_port.to_string());

    // Resolve Python — honour AETHER_PYTHON, then probe common Conda/system
    // paths so the spawn works even when PATH is stripped (Windows services,
    // Tauri release builds, etc.).
    let python = std::env::var("AETHER_PYTHON").unwrap_or_else(|_| {
        let home = std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOME"))
            .unwrap_or_default();
        let candidates = [
            format!("{home}\\anaconda3\\python.exe"),
            format!("{home}\\miniconda3\\python.exe"),
            format!("{home}\\AppData\\Local\\Programs\\Python\\Python312\\python.exe"),
            format!("{home}\\AppData\\Local\\Programs\\Python\\Python311\\python.exe"),
            format!("{home}\\AppData\\Local\\Programs\\Python\\Python310\\python.exe"),
            "python".to_string(),
            "python3".to_string(),
        ];
        for c in &candidates {
            if std::path::Path::new(c).exists() {
                eprintln!("[desktop] Found Python at: {c}");
                return c.clone();
            }
        }
        "python".to_string()
    });

    // Per-user writable directory for the SQLite db + media storage. Keeps all
    // mutable state out of a potentially read-only install location.
    let data_dir = app
        .path()
        .app_local_data_dir()
        .ok()
        .unwrap_or_else(|| std::env::temp_dir().join("VideoDubbing"));
    let _ = std::fs::create_dir_all(&data_dir);
    let runtime_dir = data_dir.join("runtime");
    let _ = std::fs::create_dir_all(&runtime_dir);

    // `tauri dev` copies the frozen sidecar from an earlier release build into
    // target/debug. Running it would test stale backend code against the real
    // VietDub Studio data (debug and release share the app identifier), so debug
    // builds run the backend from source on the repo's own storage instead.
    let dev_repo_root = if cfg!(debug_assertions) {
        find_repo_root()
    } else {
        None
    };

    let mut command = if let Some(repo_root) = dev_repo_root.as_ref() {
        // The repo's .venv (created by launch.command) has the backend's packages.
        let venv_python = repo_root.join(".venv").join(if cfg!(windows) {
            "Scripts/python.exe"
        } else {
            "bin/python"
        });
        let python = if std::env::var("AETHER_PYTHON").is_err() && venv_python.exists() {
            venv_python.to_string_lossy().into_owned()
        } else {
            python.clone()
        };
        eprintln!("[desktop] Dev build: running the backend from source with {python}");
        let mut c = Command::new(&python);
        c.current_dir(repo_root).args([
            "-m",
            "uvicorn",
            "app.main:app",
            "--host",
            "127.0.0.1",
            "--port",
            &port,
            "--app-dir",
            "apps/api",
        ]);
        c
    } else if let Some(managed) = managed_backend::managed_backend_executable(&data_dir)
    {
        // Opt-in backend delta track: a verified, newer backend downloaded into
        // the per-user data dir takes precedence over the bundled sidecar.
        eprintln!("[desktop] Using managed backend: {}", managed.display());
        let mut c = Command::new(&managed);
        if let Some(dir) = managed.parent() {
            c.current_dir(dir);
        }
        c
    } else if let Some(sidecar) = bundled_sidecar() {
        // Packaged build: run the frozen single-file backend.
        eprintln!("[desktop] Using bundled backend: {}", sidecar.display());
        let mut c = Command::new(&sidecar);
        if let Some(dir) = sidecar.parent() {
            c.current_dir(dir);
        }
        c
    } else {
        // Development: run the backend from source with uvicorn.
        let repo_root = match find_repo_root() {
            Some(root) => root,
            None => {
                eprintln!(
                    "[desktop] No bundled backend and could not locate apps/api; \
                     start the backend manually."
                );
                return None;
            }
        };
        let mut c = Command::new(&python);
        c.current_dir(&repo_root).args([
            "-m",
            "uvicorn",
            "app.main:app",
            "--host",
            "127.0.0.1",
            "--port",
            &port,
            "--app-dir",
            "apps/api",
        ]);
        c
    };

    if dev_repo_root.is_none() {
        command
            .env("AETHER_DATA_DIR", &data_dir)
            .env("AETHER_RUNTIME_DIR", &runtime_dir);
    }
    command
        .env("AETHER_API_HOST", "127.0.0.1")
        .env("AETHER_API_PORT", &port)
        // The backend exits by itself once this process is gone, so a crash or a
        // force-quit of the shell never leaves an orphaned server behind.
        .env("AETHER_PARENT_PID", std::process::id().to_string());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }

    if let Some(media_bin) = bundled_media_bin(app) {
        let mut paths = vec![media_bin];
        if let Some(current) = std::env::var_os("PATH") {
            paths.extend(std::env::split_paths(&current));
        }
        if let Ok(path) = std::env::join_paths(paths) {
            command.env("PATH", path);
        }
    }

    // Capture the sidecar's stdout/stderr to a log file. The packaged app has no
    // console, so a backend that crashes or stalls on startup (missing native
    // lib, slow one-file self-extraction, import error) otherwise leaves no
    // trace and just looks like "connection failed". Testers can send this file
    // to pinpoint why the backend never bound its port.
    let log_path = data_dir.join("backend.log");
    match std::fs::File::create(&log_path) {
        Ok(out) => match out.try_clone() {
            Ok(err) => {
                command.stdout(std::process::Stdio::from(out));
                command.stderr(std::process::Stdio::from(err));
                eprintln!("[desktop] Backend log -> {}", log_path.display());
            }
            Err(e) => eprintln!("[desktop] Could not duplicate backend log handle: {e}"),
        },
        Err(e) => eprintln!(
            "[desktop] Could not create backend log {}: {e}",
            log_path.display()
        ),
    }

    match command.spawn() {
        Ok(child) => {
            eprintln!("[desktop] FastAPI backend started on 127.0.0.1:{port}.");
            Some(child)
        }
        Err(err) => {
            eprintln!("[desktop] Failed to start FastAPI backend: {err}");
            None
        }
    }
}

fn bundled_media_bin(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        // NSIS preserves the configured `resources/bin/*` prefix, while other
        // Tauri targets may expose the resource directory itself as that
        // `resources` folder. Probe both layouts and require both executables.
        for candidate in [resource_dir.join("bin"), resource_dir.join("resources/bin")] {
            if has_media_tools(&candidate) {
                return Some(candidate);
            }
        }
    }
    if let Ok(executable) = std::env::current_exe() {
        if let Some(executable_dir) = executable.parent() {
            let candidate = executable_dir.join("resources/bin");
            if has_media_tools(&candidate) {
                return Some(candidate);
            }
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("bin");
    has_media_tools(&dev).then_some(dev)
}

fn has_media_tools(directory: &Path) -> bool {
    let extension = if cfg!(windows) { ".exe" } else { "" };
    directory.join(format!("ffmpeg{extension}")).is_file()
        && directory.join(format!("ffprobe{extension}")).is_file()
}

/// Spawn the 9router process (assumes already installed globally via npm).
#[allow(dead_code)]
async fn start_system_9router() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "windows")]
        {
            // Use cmd /c so Windows can resolve the .cmd shim in PATH
            std::process::Command::new("cmd")
                .args(["/c", "9router"])
                .spawn()
                .map_err(|e| format!("Không tìm thấy lệnh 9router: {e}"))?;
        }
        #[cfg(not(target_os = "windows"))]
        {
            std::process::Command::new("9router")
                .spawn()
                .map_err(|e| format!("9router not found: {e}"))?;
        }
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Run `npm install -g 9router` (blocking, may take 1-2 minutes).
#[allow(dead_code)]
async fn install_system_9router() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "windows")]
        let output = std::process::Command::new("cmd")
            .args(["/c", "npm install -g 9router"])
            .output()
            .map_err(|_| "Node.js / npm chưa được cài. Tải tại https://nodejs.org".to_string())?;
        #[cfg(not(target_os = "windows"))]
        let output = std::process::Command::new("npm")
            .args(["install", "-g", "9router"])
            .output()
            .map_err(|_| "Node.js / npm not found — install from https://nodejs.org".to_string())?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("npm install -g 9router thất bại:\n{stderr}"));
        }
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Open a URL in the system default browser.
/// https:// URLs and http://localhost / http://127.0.0.1 are accepted.
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let allowed = url.starts_with("https://")
        || url.starts_with("http://localhost")
        || url.starts_with("http://127.0.0.1");
    if !allowed {
        return Err("Only https:// or http://localhost URLs are allowed".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        // rundll32 url.dll,FileProtocolHandler opens URLs in the default browser
        // without going through cmd.exe, which would parse '&' as a command separator.
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", &url])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Show a local file in Finder / Explorer (selected), e.g. a calendar post's video.
#[tauri::command]
fn reveal_local_file(path: String) -> Result<(), String> {
    let file = PathBuf::from(&path);
    if !file.is_absolute() || !file.exists() {
        return Err(format!("File not found: {path}"));
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&file)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // explorer's /select, takes the path in the same argument.
        std::process::Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{}\"", file.display()))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        let folder = file.parent().unwrap_or(&file).to_path_buf();
        std::process::Command::new("xdg-open")
            .arg(folder)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn install_wsl_ubuntu() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(install_wsl_ubuntu_blocking)
        .await
        .map_err(|error| error.to_string())?
}

#[cfg(target_os = "windows")]
fn install_wsl_ubuntu_blocking() -> Result<(), String> {
    // Keep this command fixed: the UI cannot inject arbitrary elevated shell
    // arguments. Start-Process is used solely to request the Windows UAC prompt.
    //
    // --no-launch is only understood by newer wsl.exe builds; older ones reject
    // the whole command line. A non-zero exit that is not a declined prompt is
    // therefore retried without it, which costs a second prompt only on the
    // machines that actually need it.
    //
    // A declined UAC prompt makes Start-Process throw rather than return a code,
    // so it is caught and mapped to ERROR_CANCELLED (1223) to tell "the user
    // said no" apart from "wsl.exe failed".
    let script = concat!(
        "$p = $null\n",
        "try {\n",
        "  $p = Start-Process -FilePath 'wsl.exe' -ArgumentList @('--install','-d','Ubuntu-24.04','--no-launch') -Verb RunAs -Wait -PassThru\n",
        "} catch {\n",
        "  [Console]::Error.WriteLine($_.Exception.Message)\n",
        "  exit 1223\n",
        "}\n",
        "$code = 0\n",
        "if ($null -ne $p.ExitCode) { $code = $p.ExitCode }\n",
        "if ($code -ne 0) {\n",
        "  [Console]::Error.WriteLine(\"wsl --install --no-launch exited $code; retrying without --no-launch\")\n",
        "  try {\n",
        "    $p = Start-Process -FilePath 'wsl.exe' -ArgumentList @('--install','-d','Ubuntu-24.04') -Verb RunAs -Wait -PassThru\n",
        "  } catch {\n",
        "    [Console]::Error.WriteLine($_.Exception.Message)\n",
        "    exit 1223\n",
        "  }\n",
        "  $code = 0\n",
        "  if ($null -ne $p.ExitCode) { $code = $p.ExitCode }\n",
        "}\n",
        "exit $code\n"
    );
    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .output()
        .map_err(|error| format!("Unable to start the WSL installer: {error}"))?;
    if output.status.success() {
        return Ok(());
    }

    let code = output.status.code().unwrap_or(-1);
    if code == 1223 {
        return Err(
            "The Windows Administrator prompt was declined, so WSL was not installed.".to_string(),
        );
    }
    // The elevated child writes to its own console, so only PowerShell's own
    // stderr reaches us -- still far better than reporting a bare exit code.
    let detail = String::from_utf8_lossy(&output.stderr);
    let detail = detail.trim();
    if detail.is_empty() {
        Err(format!("wsl --install failed with exit code {code}."))
    } else {
        Err(format!("wsl --install failed with exit code {code}: {detail}"))
    }
}

#[cfg(not(target_os = "windows"))]
fn install_wsl_ubuntu_blocking() -> Result<(), String> {
    Err("Automatic WSL installation is only available on Windows.".to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(BackendProcess(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            open_external_url,
            reveal_local_file,
            install_wsl_ubuntu,
            start_9router,
            status_9router,
            install_9router,
            managed_backend::update_backend,
            prepare_for_update,
            douyin_reader::douyin_read_creator,
            douyin_reader::douyin_read_search,
            douyin_reader::douyin_open_window,
            post_assistant::post_open,
            post_assistant::post_close,
        ])
        .setup(|app| {
            let child = spawn_backend(app.handle());
            let state: State<BackendProcess> = app.state();
            *state.0.lock().unwrap() = child;

            // Bring the local translation router (9router) up in the background so
            // the translate stage finds it ready. Best-effort and detached — it
            // never blocks window creation, and does nothing when 9router is not
            // installed yet.
            if let Ok(data_dir) = app.handle().path().app_local_data_dir() {
                std::thread::spawn(move || {
                    managed_tools::autostart_managed_9router(&data_dir);
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Video Dubbing desktop app")
        .run(|app_handle, event| {
            // Quitting from the macOS menu or via an Apple Event can reach Exit
            // without ExitRequested; stopping twice is harmless (the child is taken).
            if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
                let state: State<BackendProcess> = app_handle.state();
                let _ = stop_backend_process(state.inner());
            }
        });
}
