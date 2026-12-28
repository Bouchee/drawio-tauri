use crate::ipc::{Message, Proxy};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::path::PathBuf;
use url::Url;
use wry::{WebView, WebViewExtWindows};

#[path = "../../src-tauri/src/export/win_fonts.rs"]
mod win_fonts;
#[path = "../../src-tauri/src/export/win_pdf.rs"]
mod win_pdf;
pub use win_fonts::local_fonts;

pub struct Capture {
    output: PathBuf,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.task.abort();
        win_pdf::close(&self.output);
    }
}

pub fn capture_pdf(
    view: &WebView,
    page: crate::Capture,
    index: usize,
    id: u64,
    proxy: Proxy,
) -> Result<Capture, String> {
    let (job, result) = win_pdf::prepare(page.svg, page.width, page.height, page.transparent)?;
    let output = job.output.clone();
    let path = output.clone();
    job.start(view.environment(), view.controller());
    let task = tokio::spawn(async move {
        let result = win_pdf::wait(result, &path)
            .await
            .map(|bytes| STANDARD.encode(bytes));
        let _ = proxy.send_event((index, Message::Pdf(id, result)));
    });
    Ok(Capture { output, task })
}
