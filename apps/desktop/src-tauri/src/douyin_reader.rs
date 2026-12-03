//! Reads Douyin posts (with likes / comments / shares) for the autopilot: a creator's recent
//! posts, or the videos a search query finds (world news).
//!
//! Douyin's web API needs signed requests, so instead of calling it we open the creator's
//! (or the search) page in a hidden webview and keep the post-list responses the page itself loads
//! (douyin_capture.js). The page reports back by setting document.title to
//! "VDCAP|<i>|<n>|<len>|<chunk>"; each chunk is acknowledged with `__vdAck(i)`. The webview shares
//! the app's cookie store, so after the user logs in or solves a captcha once (the same
//! window, shown with `visible: true`) later reads go through.

use std::collections::BTreeMap;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "douyin-reader";
const CAPTURE_JS: &str = include_str!("douyin_capture.js");
const TIMEOUT: Duration = Duration::from_secs(75);

#[cfg(target_os = "macos")]
pub(crate) const USER_AGENT: Option<&str> = Some(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15",
);
#[cfg(not(target_os = "macos"))]
pub(crate) const USER_AGENT: Option<&str> = None;

fn creator_url(input: &str) -> Result<String, String> {
    let parsed = tauri::Url::parse(input.trim()).map_err(|_| "Link kênh Douyin không hợp lệ.".to_string())?;
    let host = parsed.host_str().unwrap_or_default();
    if !(host == "douyin.com" || host.ends_with(".douyin.com")) {
        return Err("Chỉ hỗ trợ link kênh douyin.com/user/...".into());
    }
    let mut segments = parsed.path_segments().ok_or("Link kênh Douyin không hợp lệ.")?;
    if segments.next() != Some("user") {
        return Err("Link phải có dạng https://www.douyin.com/user/<id>.".into());
    }
    let id = segments.next().unwrap_or_default();
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err("Link kênh Douyin không hợp lệ.".into());
    }
    Ok(format!("https://www.douyin.com/user/{id}"))
}

/// The video search page for `query` (percent-encoded path segment).
fn search_url(query: &str) -> Result<String, String> {
    let query = query.trim();
    if query.is_empty() || query.chars().count() > 60 {
        return Err("Từ khoá tìm kiếm không hợp lệ.".into());
    }
    let mut url = tauri::Url::parse("https://www.douyin.com/search/").unwrap();
    url.path_segments_mut().map_err(|_| "Từ khoá tìm kiếm không hợp lệ.".to_string())?.pop_if_empty().push(query);
    url.set_query(Some("type=video"));
    Ok(url.to_string())
}

/// Open (or show) the Douyin window so the user can log in or pass a captcha: on a creator
/// page (`url`), a search page (`query`; search asks for a captcha more often) or the home page.
#[tauri::command]
pub async fn douyin_open_window(app: AppHandle, url: Option<String>, query: Option<String>) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        window.show().map_err(|e| e.to_string())?;
        let _ = window.set_focus();
        return Ok(());
    }
    let target = match (url.filter(|u| !u.trim().is_empty()), query) {
        (Some(u), _) => creator_url(&u)?,
        (None, Some(q)) => search_url(&q)?,
        (None, None) => "https://www.douyin.com/".to_string(),
    };
    let mut builder = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(target.parse().unwrap()))
        .title("Douyin — đăng nhập / xác minh")
        .inner_size(1100.0, 800.0);
    if let Some(ua) = USER_AGENT {
        builder = builder.user_agent(ua);
    }
    builder.build().map_err(|e| e.to_string())?;
    Ok(())
}

/// Read a creator page; returns the JSON written by douyin_capture.js
/// (`{status, url, profile, has_more, items: [...]}`), status ok | verify | missing | empty.
#[tauri::command]
pub async fn douyin_read_creator(app: AppHandle, url: String, max_items: Option<u32>) -> Result<String, String> {
    let target = creator_url(&url)?;
    let want = max_items.unwrap_or(40).clamp(5, 120);
    let script = CAPTURE_JS.replace("__VD_MAX_ITEMS__", &want.to_string()).replace("__VD_MODE__", "creator");
    read_page(&app, &target, &script).await
}

/// Read the video search results for `query`; same JSON as `douyin_read_creator` (no profile).
#[tauri::command]
pub async fn douyin_read_search(app: AppHandle, query: String, max_items: Option<u32>) -> Result<String, String> {
    let target = search_url(&query)?;
    let want = max_items.unwrap_or(30).clamp(5, 120);
    let script = CAPTURE_JS.replace("__VD_MAX_ITEMS__", &want.to_string()).replace("__VD_MODE__", "search");
    read_page(&app, &target, &script).await
}

/// Open `target` in the hidden reader window with `script` injected and wait for the
/// "VDCAP|..." hand-off; returns the decoded payload.
pub(crate) async fn read_page(app: &AppHandle, target: &str, script: &str) -> Result<String, String> {
    if let Some(existing) = app.get_webview_window(LABEL) {
        if existing.is_visible().unwrap_or(false) {
            return Err("Cửa sổ Douyin đang mở: đóng nó sau khi đăng nhập / xác minh xong rồi thử lại.".into());
        }
        let _ = existing.destroy();
    }

    let (tx, rx) = mpsc::channel::<String>();
    let chunks: Arc<Mutex<BTreeMap<usize, String>>> = Arc::new(Mutex::new(BTreeMap::new()));
    let tx = Arc::new(Mutex::new(Some(tx)));

    let on_title = {
        let chunks = chunks.clone();
        let tx = tx.clone();
        move |window: tauri::WebviewWindow, title: String| {
            let Some(rest) = title.strip_prefix("VDCAP|") else { return };
            let mut parts = rest.splitn(4, '|');
            let (Some(i), Some(n), Some(len), Some(chunk)) = (parts.next(), parts.next(), parts.next(), parts.next()) else { return };
            let (Ok(i), Ok(n), Ok(len)) = (i.parse::<usize>(), n.parse::<usize>(), len.parse::<usize>()) else { return };
            if chunk.len() != len {
                return; // cut short on the way: not acknowledged, the page sends it again
            }
            let mut map = chunks.lock().unwrap();
            map.insert(i, chunk.to_string());
            let _ = window.eval(format!("window.__vdAck && window.__vdAck({i})"));
            if map.len() == n {
                let joined: String = map.values().cloned().collect();
                if let Some(sender) = tx.lock().unwrap().take() {
                    let _ = sender.send(joined);
                }
            }
        }
    };

    let mut builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(target.parse().map_err(|_| "Link không hợp lệ.".to_string())?))
        .title("Douyin")
        .inner_size(1100.0, 800.0)
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .initialization_script(script)
        .on_document_title_changed(on_title);
    if let Some(ua) = USER_AGENT {
        builder = builder.user_agent(ua);
    }
    let window = builder.build().map_err(|e| e.to_string())?;

    let received = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(TIMEOUT))
        .await
        .map_err(|e| e.to_string())?;
    let _ = window.destroy();
    let encoded = received.map_err(|_| "Douyin không phản hồi (quá thời gian). Thử lại sau.".to_string())?;
    urlencoding_decode(&encoded)
}

fn urlencoding_decode(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(|e| e.to_string())?;
            out.push(u8::from_str_radix(hex, 16).map_err(|e| e.to_string())?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_percent_encoding() {
        assert_eq!(urlencoding_decode("%7B%22a%22%3A%22%E4%BD%A0%22%7D").unwrap(), "{\"a\":\"你\"}");
    }

    #[test]
    fn accepts_only_creator_links() {
        assert_eq!(
            creator_url("https://www.douyin.com/user/MS4wLjABAAAA_x-1?from_tab_name=main").unwrap(),
            "https://www.douyin.com/user/MS4wLjABAAAA_x-1"
        );
        assert!(creator_url("https://www.douyin.com/video/123").is_err());
        assert!(creator_url("https://evil.com/user/abc").is_err());
    }

    #[test]
    fn builds_search_links() {
        assert_eq!(
            search_url(" 国际新闻 ").unwrap(),
            "https://www.douyin.com/search/%E5%9B%BD%E9%99%85%E6%96%B0%E9%97%BB?type=video"
        );
        assert_eq!(search_url("a/b?c").unwrap(), "https://www.douyin.com/search/a%2Fb%3Fc?type=video");
        assert!(search_url("  ").is_err());
    }
}
