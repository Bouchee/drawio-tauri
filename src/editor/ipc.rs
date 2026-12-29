//! Each WebView owns one trusted page and its request sequence.
use crate::Result;
use serde_json::{json, Value};
use std::cell::Cell;
use tao::event_loop::EventLoopProxy;
#[cfg(target_os = "macos")]
use wry::WebViewBuilderExtDarwin;
use wry::{http::Request, PageLoadEvent, WebView, WebViewBuilder};

pub type Proxy = EventLoopProxy<(usize, Message)>;

pub enum Message {
    Live(String, bool, crate::live::Reply),
    Open(Vec<std::path::PathBuf>),
    #[cfg(windows)]
    SaveImage,
    #[cfg(target_os = "macos")]
    Quit,
    #[cfg(target_os = "macos")]
    Menu(String),
    ConfirmedLink(u64, url::Url),
    LinkFinished(u64, std::result::Result<(), String>),
    Picked(u64, crate::files::Purpose, Option<std::path::PathBuf>),
    Pdf(u64, std::result::Result<String, String>),
    Ready,
    Request(String),
    Delivered(bool),
    HandoffFailed(usize),
    Closed,
}

fn page_url(entry: &str) -> String {
    // WebView2 remaps the URL for navigation and IPC, but restores the protocol for assets.
    if cfg!(windows) {
        entry.replacen("tauri://", "http://tauri.", 1)
    } else {
        entry.to_owned()
    }
}

pub fn attach<'a>(
    builder: WebViewBuilder<'a>,
    entry: &str,
    proxy: Proxy,
    job_id: usize,
) -> WebViewBuilder<'a> {
    let loaded = proxy.clone();
    #[cfg(target_os = "macos")]
    let builder = {
        let closed = proxy.clone();
        builder.with_on_web_content_process_terminate_handler(move || {
            let _ = closed.send_event((job_id, Message::Closed));
        })
    };
    let source = page_url(entry);
    let navigation = source.clone();
    let loaded_url = source.clone();
    let navigated = Cell::new(false);
    builder
        .with_initialization_script(include_str!("ipc.js"))
        // A new document would restart the request counter while old replies are pending.
        .with_navigation_handler(move |url| url == navigation && !navigated.replace(true))
        .with_on_page_load_handler(move |event, url| {
            if matches!(event, PageLoadEvent::Finished) && url == loaded_url {
                let _ = loaded.send_event((job_id, Message::Ready));
            }
        })
        .with_ipc_handler(move |request| {
            if let Some(message) = from_page(&source, request) {
                let _ = proxy.send_event((job_id, message));
            }
        })
}

#[cfg(windows)]
pub fn watch_process(view: &WebView, proxy: Proxy, job_id: usize) -> Result<()> {
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, ProcessFailedEventHandler};
    use wry::WebViewExtWindows;
    // WebView2 keeps the handler on the UI thread for the lifetime of this view.
    unsafe {
        view.webview().add_ProcessFailed(
            &ProcessFailedEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                    args.ProcessFailedKind(&mut kind)?;
                    if matches!(
                        kind,
                        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
                            | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                    ) {
                        let _ = proxy.send_event((job_id, Message::Closed));
                    }
                }
                Ok(())
            })),
            &mut 0,
        )?;
    }
    Ok(())
}

fn from_page(entry: &str, request: Request<String>) -> Option<Message> {
    (request.uri() == entry).then(|| Message::Request(request.into_body()))
}

pub fn request(body: &str, last_id: &mut u64) -> Result<Option<(u64, Value)>> {
    let message: Value = serde_json::from_str(body)?;
    if message["event"] == "pagehide" {
        return Err("IPC page closed".into());
    }
    request_id(&message, last_id).map(|id| id.map(|id| (id, message)))
}

fn request_id(message: &Value, last_id: &mut u64) -> Result<Option<u64>> {
    let id = message["id"]
        .as_u64()
        .filter(|id| (1..=9_007_199_254_740_991).contains(id))
        .ok_or("Invalid IPC request ID")?;
    // WebKit posts calls in order. Never execute a replayed command.
    if id <= *last_id {
        return Ok(None);
    }
    *last_id = id;
    Ok(Some(id))
}

// An invalid frame must not close an editor containing unsaved work.
pub fn editor_request(body: &str, last_id: &mut u64) -> Result<Option<(u64, Value)>> {
    let Ok(message) = serde_json::from_str::<Value>(body) else {
        return Ok(None);
    };
    if message["event"] == "pagehide" {
        return Err("IPC page closed".into());
    }
    Ok(request_id(&message, last_id)
        .ok()
        .flatten()
        .map(|id| (id, message)))
}

// The next request can precede the evaluation callback. Only report rejected handoffs.
pub fn resume(
    view: &WebView,
    proxy: &Proxy,
    page: usize,
    request: u64,
    next: usize,
) -> wry::Result<()> {
    let proxy = proxy.clone();
    let script = format!("window.desktop.receive({{id:{request},result:{next}}})");
    view.evaluate_script_with_callback(&script, move |accepted| {
        if accepted != "true" {
            let _ = proxy.send_event((page, Message::HandoffFailed(next)));
        }
    })
}

pub fn send(
    webview: &WebView,
    mut message: Value,
    terminal: Option<(&Proxy, usize)>,
) -> wry::Result<()> {
    if terminal.is_some() {
        message["terminal"] = Value::Bool(true);
    }
    let text = json!(message.to_string());
    let script = format!("window.desktop.receive(JSON.parse({text}))");
    if let Some((proxy, job_id)) = terminal {
        // Keep the WebView alive until it has settled the final Promise.
        let proxy = proxy.clone();
        webview.evaluate_script_with_callback(&script, move |accepted| {
            let _ = proxy.send_event((job_id, Message::Delivered(accepted == "true")));
        })
    } else {
        webview.evaluate_script(&script)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_configured_entry_can_send_ipc() {
        let expected = page_url("tauri://localhost/index.html?offline=1");
        #[cfg(windows)]
        assert_eq!(expected, "http://tauri.localhost/index.html?offline=1");
        let entry = expected.as_str();
        let frame = |uri: &str| Request::get(uri).body("message".to_owned()).unwrap();
        assert!(matches!(
            from_page(entry, frame(entry)),
            Some(Message::Request(_))
        ));
        for uri in [
            "http://tauri.remote/index.html?offline=1",
            "http://tauri.localhost/index.html?offline=0",
            "http://tauri.localhost/other.html?offline=1",
            "https://localhost/index.html?offline=1",
            "tauri://remote/index.html?offline=1",
            "tauri://localhost/other.html?offline=1",
            "tauri://localhost/index.html?offline=0",
        ] {
            assert!(from_page(entry, frame(uri)).is_none());
        }
    }

    #[test]
    fn malformed_editor_frames_do_not_consume_the_next_call_or_mask_page_close() {
        let mut last = 0;
        for body in ["invalid", "null", r#"{"id":0}"#, r#"{"id":"1"}"#] {
            assert!(editor_request(body, &mut last).unwrap().is_none());
        }
        let body = r#"{"id":1,"command":"report"}"#;
        assert!(editor_request(body, &mut last).unwrap().is_some());
        assert!(editor_request(r#"{"event":"pagehide"}"#, &mut last).is_err());
    }

    #[test]
    fn transport_ids_are_safe_monotonic_and_local_to_the_view() {
        let mut last = 0;
        for id in ["0", "-1", "1.5", "null", "9007199254740992", r#""1""#] {
            assert!(request(&format!(r#"{{"id":{id}}}"#), &mut last).is_err());
        }
        let body = r#"{"id":2,"command":"report","args":{"jobId":0}}"#;
        assert_eq!(request(body, &mut last).unwrap().unwrap().0, 2);
        assert!(request(body, &mut last).unwrap().is_none());
        assert!(request(r#"{"id":1}"#, &mut last).unwrap().is_none());
        let mut another = 0;
        assert!(request(body, &mut another).unwrap().is_some());
    }
}
