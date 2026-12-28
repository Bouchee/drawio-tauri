//! Each WebView owns one trusted page and its request sequence.
use crate::Result;
use serde_json::{json, Value};
use std::cell::Cell;
use tao::event_loop::EventLoopProxy;
use wry::{http::Request, PageLoadEvent, WebView, WebViewBuilder, WebViewBuilderExtDarwin};

pub type Proxy = EventLoopProxy<(usize, Message)>;

pub enum Message {
    Pdf(u64, std::result::Result<String, String>),
    Ready,
    Request(String),
    Delivered(bool),
    Closed,
}

pub fn attach<'a>(
    builder: WebViewBuilder<'a>,
    entry: &'static str,
    proxy: Proxy,
    job_id: usize,
) -> WebViewBuilder<'a> {
    let loaded = proxy.clone();
    let closed = proxy.clone();
    let navigated = Cell::new(false);
    builder
        .with_initialization_script(include_str!("ipc.js"))
        // A new document would restart the request counter while old replies are pending.
        .with_navigation_handler(move |url| url == entry && !navigated.replace(true))
        .with_on_page_load_handler(move |event, url| {
            if matches!(event, PageLoadEvent::Finished) && url == entry {
                let _ = loaded.send_event((job_id, Message::Ready));
            }
        })
        .with_on_web_content_process_terminate_handler(move || {
            let _ = closed.send_event((job_id, Message::Closed));
        })
        .with_ipc_handler(move |request| {
            if let Some(message) = from_page(entry, request) {
                let _ = proxy.send_event((job_id, message));
            }
        })
}

fn from_page(entry: &str, request: Request<String>) -> Option<Message> {
    (request.uri() == entry).then(|| Message::Request(request.into_body()))
}

pub fn request(body: &str, last_id: &mut u64) -> Result<Option<(u64, Value)>> {
    let message: Value = serde_json::from_str(body)?;
    if message["event"] == "pagehide" {
        return Err("IPC page closed".into());
    }
    let id = message["id"]
        .as_u64()
        .filter(|id| (1..=9_007_199_254_740_991).contains(id))
        .ok_or("Invalid IPC request ID")?;
    // WebKit posts calls in order. Never execute a replayed command.
    if id <= *last_id {
        return Ok(None);
    }
    *last_id = id;
    Ok(Some((id, message)))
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
        let entry = "tauri://localhost/index.html?offline=1";
        let frame = |uri: &str| Request::get(uri).body("message".to_owned()).unwrap();
        assert!(matches!(
            from_page(entry, frame(entry)),
            Some(Message::Request(_))
        ));
        for uri in [
            "https://localhost/index.html?offline=1",
            "tauri://remote/index.html?offline=1",
            "tauri://localhost/other.html?offline=1",
            "tauri://localhost/index.html?offline=0",
        ] {
            assert!(from_page(entry, frame(uri)).is_none());
        }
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
