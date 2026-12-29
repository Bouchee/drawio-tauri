use crate::ipc::{Message, Proxy};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::path::PathBuf;
use wry::{WebView, WebViewExtWindows};

mod image_actions;
pub mod instance;
use crate::export::{win_fonts, win_pdf};
pub use win_fonts::local_fonts;
pub use win_pdf::{show_print_ui, PdfSession};

pub fn install_image_menu(view: &WebView, root: &std::path::Path, proxy: Proxy, owner: usize) {
    use webview2_com::{
        CoTaskMemPWSTR, CustomItemSelectedEventHandler, Microsoft::Web::WebView2::Win32::*,
    };
    use windows_core::Interface;

    let path = root.join("image-menu.json");
    // Older asset directories lack this template. Keep WebView2's own menu.
    let Ok(bytes) = std::fs::read(path) else {
        return;
    };
    let order = match serde_json::from_slice(&bytes) {
        Ok(order) => order,
        Err(error) => return eprintln!("Image menu: {error}"),
    };
    let Ok(env) = view.environment().cast::<ICoreWebView2Environment9>() else {
        return;
    };
    let handler = CustomItemSelectedEventHandler::create(Box::new(move |_, _| {
        let _ = proxy.send_event((owner, Message::SaveImage));
        Ok(())
    }));
    // WebView2's built-in Save Image As starts a download, which the editor rejects.
    // SAFETY: these COM objects are created and used on the WebView's UI thread.
    image_actions::install(view.webview(), order, move |item| unsafe {
        let mut label = Default::default();
        item.Label(&mut label)?;
        let label = CoTaskMemPWSTR::from(label);
        let mut enabled = Default::default();
        item.IsEnabled(&mut enabled)?;
        let command = env.CreateContextMenuItem(
            *label.as_ref().as_pcwstr(),
            None,
            COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND,
        )?;
        command.SetIsEnabled(enabled.as_bool())?;
        command.add_CustomItemSelected(&handler, &mut 0)?;
        *item = command;
        Ok(())
    });
}

pub struct Capture {
    output: PathBuf,
    task: tokio::task::JoinHandle<()>,
}

impl Capture {
    pub fn finish(&self) -> Option<PdfSession> {
        win_pdf::finish(&self.output)
    }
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
    let (job, result) = if page.following.is_empty() {
        win_pdf::prepare(page.svg, page.width, page.height, page.transparent)?
    } else {
        win_pdf::prepare_sheets(
            page.svg,
            &page.following,
            page.width,
            page.height,
            page.transparent,
        )?
    };
    let output = job.output.clone();
    let path = output.clone();
    match page.session {
        Some(session) => job.start_sheet(view.environment(), view.controller(), Some(session)),
        None => job.start(view.environment(), view.controller()),
    }
    let task = tokio::spawn(async move {
        let result = win_pdf::wait(result, &path)
            .await
            .map(|bytes| STANDARD.encode(bytes));
        let _ = proxy.send_event((index, Message::Pdf(id, result)));
    });
    Ok(Capture { output, task })
}
