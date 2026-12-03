//! Posting assistant: opens Facebook, TikTok Studio, YouTube Studio or Zalo Web in an app
//! window, fills in the caption and attaches the video; the user checks it and presses the
//! site's own Post button. Nothing is posted through an API, so no app review or quota is
//! needed: the staff member just logs in once per account.
//!
//! Every account gets its own browser profile (cookies kept apart): a WebKit data store on
//! macOS 14+, a data directory elsewhere. post_fill.js reports back by setting
//! document.title to "VDPOST|<n>|<kind>|<detail>"; `need-file` makes us stream the video into
//! the page (base64 chunks through `eval`), every other kind is forwarded to the main window as
//! the "post-assistant" event. `logged-in` (sign-in window only) also closes the window: the
//! account shows as connected in the app.

use std::io::Read;
use std::path::{Path, PathBuf};

use base64::Engine;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::douyin_reader::USER_AGENT;

/// The user agent of the Safari installed on this Mac. Sites (Facebook especially) treat a
/// browser whose stated version does not match its engine as an unknown device and block the
/// sign-in, so claim the real Safari version rather than a fixed one.
fn user_agent() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        static UA: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
        let ua = UA.get_or_init(|| {
            let output = std::process::Command::new("/usr/bin/defaults")
                .args(["read", "/Applications/Safari.app/Contents/Info", "CFBundleShortVersionString"])
                .output()
                .ok()?;
            let version = String::from_utf8(output.stdout).ok()?.trim().to_string();
            if version.is_empty() || !version.chars().all(|c| c.is_ascii_digit() || c == '.') {
                return None;
            }
            Some(format!(
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/{version} Safari/605.1.15"
            ))
        });
        if ua.is_some() {
            return ua.clone();
        }
    }
    USER_AGENT.map(str::to_string)
}

const FILL_JS: &str = include_str!("post_fill.js");
const MAX_VIDEO_BYTES: u64 = 1024 * 1024 * 1024;
const CHUNK_BYTES: usize = 768 * 1024; // about 1 MB of base64 per eval

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostTask {
    profile_id: String,
    profile_name: String,
    platform: String,
    url: Option<String>,
    caption: Option<String>,
    video_path: Option<String>,
    task_id: Option<String>,
    target_name: Option<String>,
    /// Press the site's Post button too (scheduled posting).
    auto: Option<bool>,
    /// Run in a window that is never shown.
    hidden: Option<bool>,
    /// TikTok / YouTube: schedule the post in the platform's Studio for this time (ms since epoch)
    /// instead of posting now.
    schedule_at: Option<i64>,
    /// Shown in the window's panel when it is only opened to look at something (no fill).
    note: Option<String>,
    /// Only check whether the account is signed in (hidden window of its own, closes itself).
    probe: Option<bool>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PostEvent {
    profile_id: String,
    task_id: String,
    kind: String,
    detail: String,
}

fn home_url(platform: &str) -> Result<&'static str, String> {
    Ok(match platform {
        "facebook" => "https://www.facebook.com/",
        "tiktok" => "https://www.tiktok.com/tiktokstudio/upload?from=webapp",
        "youtube" => "https://www.youtube.com/upload",
        "zalo" => "https://chat.zalo.me/",
        _ => return Err("Nền tảng không hỗ trợ.".into()),
    })
}

fn allowed_hosts(platform: &str) -> &'static [&'static str] {
    match platform {
        "facebook" => &["facebook.com"],
        "tiktok" => &["tiktok.com"],
        "youtube" => &["youtube.com"],
        "zalo" => &["zalo.me"],
        _ => &[],
    }
}

/// The page to open: the given link (it must belong to the platform) or the platform's start page.
fn target_url(platform: &str, url: Option<&str>) -> Result<String, String> {
    let home = home_url(platform)?;
    let Some(raw) = url.map(str::trim).filter(|u| !u.is_empty()) else { return Ok(home.to_string()) };
    let parsed = tauri::Url::parse(raw).map_err(|_| "Link không hợp lệ.".to_string())?;
    let host = parsed.host_str().unwrap_or_default();
    let ok = parsed.scheme() == "https"
        && allowed_hosts(platform).iter().any(|allowed| host == *allowed || host.ends_with(&format!(".{allowed}")));
    if !ok {
        return Err(format!("Link này không thuộc {platform}."));
    }
    Ok(parsed.to_string())
}

fn window_label(profile_id: &str) -> Result<String, String> {
    if profile_id.is_empty() || profile_id.len() > 40 || !profile_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("Mã tài khoản không hợp lệ.".into());
    }
    Ok(format!("post-{profile_id}"))
}

/// The connection check runs in a window of its own so it never disturbs a post or a sign-in.
fn probe_label(profile_id: &str) -> Result<String, String> {
    Ok(window_label(profile_id)?.replacen("post-", "probe-", 1))
}

/// A background window is shown but placed off-screen (see `post_open`). WebKit would still treat
/// it as hidden because it is occluded, and a hidden page neither renders (Facebook and YouTube
/// only build what is on screen) nor runs its timers for long. Make this webview ignore occlusion
/// and switch off hidden-page throttling and process napping.
#[cfg(target_os = "macos")]
fn keep_running_when_hidden(window: &WebviewWindow) {
    let _ = window.with_webview(|webview| {
        use objc2::msg_send;
        use objc2::runtime::{AnyObject, Bool};
        let wk = webview.inner() as *mut AnyObject;
        if wk.is_null() {
            return;
        }
        // SAFETY: `wk` is the live WKWebView of this window (called on its thread by Tauri).
        // The setters are private WKPreferences API, so each is checked with respondsToSelector:
        // first; on a WebKit without them nothing is called.
        unsafe {
            let responds: Bool = msg_send![wk, respondsToSelector: objc2::sel!(_setWindowOcclusionDetectionEnabled:)];
            if responds.as_bool() {
                let _: () = msg_send![wk, _setWindowOcclusionDetectionEnabled: Bool::NO];
            }
            // The page now plays like a visible one (feed videos, the attached video's preview):
            // keep it silent. _WKMediaAudioMuted = 1 << 0.
            let responds: Bool = msg_send![wk, respondsToSelector: objc2::sel!(_setPageMuted:)];
            if responds.as_bool() {
                let _: () = msg_send![wk, _setPageMuted: 1usize];
            }
            let config: *mut AnyObject = msg_send![wk, configuration];
            if config.is_null() {
                return;
            }
            let prefs: *mut AnyObject = msg_send![config, preferences];
            if prefs.is_null() {
                return;
            }
            let has = |name: &str| -> bool {
                let selector = objc2::runtime::Sel::register(&std::ffi::CString::new(name).unwrap());
                let responds: Bool = msg_send![prefs, respondsToSelector: selector];
                responds.as_bool()
            };
            if has("_setHiddenPageDOMTimerThrottlingEnabled:") {
                let _: () = msg_send![prefs, _setHiddenPageDOMTimerThrottlingEnabled: Bool::NO];
            }
            if has("_setHiddenPageDOMTimerThrottlingAutoIncreases:") {
                let _: () = msg_send![prefs, _setHiddenPageDOMTimerThrottlingAutoIncreases: Bool::NO];
            }
            if has("_setPageVisibilityBasedProcessSuppressionEnabled:") {
                let _: () = msg_send![prefs, _setPageVisibilityBasedProcessSuppressionEnabled: Bool::NO];
            }
        }
    });
}

/// A stable 16-byte id for the account's WebKit data store.
fn store_id(profile_id: &str) -> [u8; 16] {
    let digest = Sha256::digest(format!("vietdub-post-profile:{profile_id}").as_bytes());
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    id
}

fn video_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("m4v") => "video/x-m4v",
        Some("avi") => "video/x-msvideo",
        _ => "video/mp4",
    }
}

/// Send the video into the page in chunks; post_fill.js assembles a File from them.
fn stream_video(window: &WebviewWindow, path: &Path) -> Result<(), String> {
    let meta = std::fs::metadata(path).map_err(|_| "Không tìm thấy file video.".to_string())?;
    if meta.len() > MAX_VIDEO_BYTES {
        return Err("Video lớn hơn 1 GB.".into());
    }
    let total = (meta.len() as usize).div_ceil(CHUNK_BYTES).max(1);
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut buffer = vec![0u8; CHUNK_BYTES];
    for index in 0..total {
        let mut filled = 0;
        while filled < CHUNK_BYTES {
            let read = file.read(&mut buffer[filled..]).map_err(|e| e.to_string())?;
            if read == 0 {
                break;
            }
            filled += read;
        }
        let encoded = base64::engine::general_purpose::STANDARD.encode(&buffer[..filled]);
        window
            .eval(format!("window.__vdChunk && window.__vdChunk({index},{total},'{encoded}')"))
            .map_err(|e| e.to_string())?;
        std::thread::sleep(std::time::Duration::from_millis(4));
    }
    window.eval("window.__vdFileEnd && window.__vdFileEnd()").map_err(|e| e.to_string())
}

/// Open (or reopen) the account's window on `url` and fill in the task. Without a caption or
/// video it is just the account's browser window (to log in).
#[tauri::command]
pub async fn post_open(app: AppHandle, task: PostTask) -> Result<(), String> {
    let probe = task.probe.unwrap_or(false);
    let label = if probe { probe_label(&task.profile_id)? } else { window_label(&task.profile_id)? };
    let target = target_url(&task.platform, task.url.as_deref())?;
    let video: Option<PathBuf> = task.video_path.as_deref().map(str::trim).filter(|p| !p.is_empty()).map(PathBuf::from);
    if let Some(path) = &video {
        if !path.is_file() {
            return Err("Không tìm thấy file video.".into());
        }
    }

    let fill = task.caption.as_deref().is_some_and(|c| !c.trim().is_empty()) || video.is_some();
    let auto = fill && task.auto.unwrap_or(false);
    let hidden = probe || task.hidden.unwrap_or(false);
    let config = serde_json::json!({
        "platform": task.platform,
        "taskId": task.task_id.clone().unwrap_or_default(),
        "account": task.profile_name,
        "target": task.target_name.clone().unwrap_or_default(),
        "caption": task.caption.clone().unwrap_or_default(),
        "fill": fill,
        "auto": auto,
        "scheduleAt": if auto { task.schedule_at } else { None },
        "note": task.note.clone().unwrap_or_default(),
        "probe": probe,
        "hasVideo": video.is_some(),
        "videoName": video.as_ref().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        "videoType": video.as_deref().map(video_type).unwrap_or("video/mp4"),
    });
    let script = FILL_JS.replace("__VD_TASK__", &config.to_string());

    // A window per account: reopen it (same place) so the new task's script is injected.
    let mut bounds = None;
    if let Some(existing) = app.get_webview_window(&label) {
        let scale = existing.scale_factor().unwrap_or(1.0);
        let position = existing.outer_position().ok().map(|p| p.to_logical::<f64>(scale));
        // A background post's window sits far off-screen; anything else is someone's window.
        let background = position.is_some_and(|p| p.x < -10000.0 || p.y < -10000.0) || !existing.is_visible().unwrap_or(false);
        // Never pull a window out from under someone signing in: a background post waits.
        if hidden && !background {
            return Err("busy: cửa sổ của tài khoản này đang mở".into());
        }
        if !background {
            if let (Some(pos), Ok(size)) = (position, existing.inner_size()) {
                bounds = Some((pos, size.to_logical::<f64>(scale)));
            }
        }
        let _ = existing.destroy();
    }

    let profile_id = task.profile_id.clone();
    let task_id = task.task_id.clone().unwrap_or_default();
    let video_for_page = video.clone();
    let events = app.clone();
    let on_title = move |window: WebviewWindow, title: String| {
        let Some(rest) = title.strip_prefix("VDPOST|") else { return };
        let mut parts = rest.splitn(3, '|');
        let _seq = parts.next();
        let kind = parts.next().unwrap_or_default().to_string();
        let detail = parts.next().unwrap_or_default().to_string();
        #[cfg(debug_assertions)]
        eprintln!("[post] {} {kind} {detail}", window.label());
        if kind == "page" {
            return; // where the window is (dev log only)
        }
        if kind == "need-file" {
            let Some(path) = video_for_page.clone() else { return };
            std::thread::spawn(move || {
                #[cfg(debug_assertions)]
                eprintln!("[post] {} streaming {}", window.label(), path.display());
                let result = stream_video(&window, &path);
                #[cfg(debug_assertions)]
                eprintln!("[post] {} streamed: {:?}", window.label(), result);
                if let Err(message) = result {
                    let text = serde_json::to_string(&message).unwrap_or_default();
                    let _ = window.eval(format!("window.__vdFileError && window.__vdFileError({text})"));
                }
            });
            return;
        }
        // Signed in, or a background post finished: the window has done its job.
        let finished = kind == "logged-in"
            || kind == "signed-out"
            || kind == "probe-unknown"
            || (auto && (kind == "done" || kind == "error"));
        let _ = events.emit_to(
            "main",
            "post-assistant",
            PostEvent { profile_id: profile_id.clone(), task_id: task_id.clone(), kind, detail },
        );
        if finished {
            let _ = window.destroy();
            if !hidden {
                if let Some(main) = events.get_webview_window("main") {
                    let _ = main.set_focus();
                }
            }
        }
    };

    let title = if task.target_name.as_deref().unwrap_or_default().is_empty() {
        format!("{} — {}", task.profile_name, task.platform)
    } else {
        format!("{} — {}", task.profile_name, task.target_name.as_deref().unwrap_or_default())
    };
    let mut builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(target.parse().map_err(|_| "Link không hợp lệ.".to_string())?))
        .title(title)
        .inner_size(1200.0, 860.0)
        .initialization_script(&script)
        .on_document_title_changed(on_title);
    if let (Some((position, size)), false) = (bounds, hidden) {
        builder = builder.position(position.x, position.y).inner_size(size.width, size.height);
    }
    if let Some(ua) = user_agent() {
        builder = builder.user_agent(&ua);
    }
    if hidden {
        // Shown (so the page renders and runs) but far off-screen, borderless and in the background.
        #[cfg(target_os = "macos")]
        {
            builder = builder
                .decorations(false)
                .position(-32000.0, -32000.0)
                .focused(false)
                .always_on_bottom(true)
                .skip_taskbar(true)
                .visible(true);
        }
        #[cfg(not(target_os = "macos"))]
        {
            builder = builder.visible(false).focused(false).skip_taskbar(true);
        }
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder.data_store_identifier(store_id(&task.profile_id));
    }
    #[cfg(not(target_os = "macos"))]
    {
        let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("post-profiles").join(&task.profile_id);
        builder = builder.data_directory(dir);
    }
    let window = builder.build().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    if hidden {
        keep_running_when_hidden(&window);
    }
    if !hidden {
        let _ = window.set_focus();
    }
    Ok(())
}

/// Close the account's window (if open).
#[tauri::command]
pub async fn post_close(app: AppHandle, profile_id: String, probe: Option<bool>) -> Result<(), String> {
    let label = if probe.unwrap_or(false) { probe_label(&profile_id)? } else { window_label(&profile_id)? };
    if let Some(window) = app.get_webview_window(&label) {
        window.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_opens_the_platforms_own_pages() {
        assert_eq!(target_url("facebook", Some("https://www.facebook.com/groups/123")).unwrap(), "https://www.facebook.com/groups/123");
        assert_eq!(target_url("facebook", Some("https://m.facebook.com/groups/abc/")).unwrap(), "https://m.facebook.com/groups/abc/");
        assert!(target_url("facebook", Some("https://evilfacebook.com/x")).is_err());
        assert!(target_url("facebook", Some("http://www.facebook.com/")).is_err());
        assert!(target_url("tiktok", Some("https://www.facebook.com/")).is_err());
        assert_eq!(target_url("youtube", None).unwrap(), "https://www.youtube.com/upload");
        assert!(target_url("instagram", None).is_err());
    }

    #[test]
    fn profiles_are_kept_apart() {
        assert_eq!(store_id("a1"), store_id("a1"));
        assert_ne!(store_id("a1"), store_id("a2"));
        assert!(window_label("ab-12_x").is_ok());
        assert!(window_label("../x").is_err());
        assert_eq!(probe_label("ab-12_x").unwrap(), "probe-ab-12_x");
    }
}
