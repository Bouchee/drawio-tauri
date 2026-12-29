use tauri::{Manager, WebviewWindow};

#[path = "../../../../src/platform/windows/image_actions.rs"]
mod actions;

pub fn install(window: &WebviewWindow) -> tauri::Result<()> {
    let Some(asset) = window
        .app_handle()
        .asset_resolver()
        .get("image-menu.json".into())
    else {
        return Ok(());
    };
    let order: Vec<String> = serde_json::from_slice(asset.bytes())?;
    // SAFETY: all WebView2 objects stay on the controller thread, including the callback.
    window.with_webview(move |host| unsafe {
        if let Ok(view) = host.controller().CoreWebView2() {
            actions::install(view, order, |_| Ok(()));
        }
    })
}
