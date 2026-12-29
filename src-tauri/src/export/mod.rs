#[cfg(target_os = "macos")]
#[path = "../../../src/export/macos.rs"]
mod macos;

use base64::{engine::general_purpose::STANDARD, Engine};
#[cfg(target_os = "macos")]
#[path = "../../../src/export/mac_print.rs"]
mod mac_print;
use tauri::WebviewWindow;

#[tauri::command]
pub async fn encode_webp(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let dimension = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok()?.parse::<u32>().ok())
            .filter(|n| (1..=16383).contains(n))
            .ok_or("Invalid WebP dimensions")
    };
    let width = dimension("width")?;
    let height = dimension("height")?;
    let tauri::ipc::InvokeBody::Raw(rgba) = request.body() else {
        return Err("Expected RGBA pixels".into());
    };
    if rgba.len() != (width * height * 4) as usize {
        return Err("Invalid RGBA buffer".into());
    }
    let mut bytes = Vec::new();
    image_webp::WebPEncoder::new(&mut bytes)
        .encode(rgba, width, height, image_webp::ColorType::Rgba8)
        .map_err(|e| e.to_string())?;
    Ok(STANDARD.encode(bytes))
}

#[cfg(windows)]
#[tauri::command]
pub fn local_fonts() -> Result<Vec<String>, String> {
    win_fonts::local_fonts()
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn local_fonts() -> Result<Vec<String>, String> {
    macos::local_fonts()
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn print_preview(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let paper = request
        .headers()
        .get("paper")
        .and_then(|v| serde_json::from_slice(v.as_bytes()).ok())
        .ok_or("Invalid paper settings")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected PDF".into());
    };
    objc2::MainThreadMarker::new().ok_or("AppKit requires the main thread")?;
    let owner = window.ns_window().map_err(|e| e.to_string())?;
    // SAFETY: the live WebviewWindow owns this NSWindow on the main thread.
    let owner = unsafe { owner.cast::<objc2_app_kit::NSWindow>().as_ref() }
        .ok_or("Missing print window")?;
    mac_print::show(owner, bytes, paper)
}

#[cfg(windows)]
#[tauri::command]
pub async fn print_preview(window: WebviewWindow) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |host| {
            let _ = tx.send(win_pdf::show_print_ui(host.controller()));
        })
        .map_err(|error| error.to_string())?;
    rx.await.map_err(|error| error.to_string())?
}

#[cfg(not(any(windows, target_os = "macos")))]
#[tauri::command]
pub fn print_preview(window: WebviewWindow) -> Result<(), String> {
    window.print().map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn capture_pdf(
    svg: String,
    width: u32,
    height: u32,
    transparent: bool,
) -> Result<tauri::ipc::Response, String> {
    macos::capture_pdf(svg, width, height, transparent)
        .await
        .map(tauri::ipc::Response::new)
}

#[cfg(windows)]
#[tauri::command]
pub async fn capture_pdf(
    window: WebviewWindow,
    svg: String,
    width: u32,
    height: u32,
    transparent: bool,
) -> Result<tauri::ipc::Response, String> {
    let (job, result) = win_pdf::prepare(svg, width, height, transparent)?;
    let output = job.output.clone();
    window
        .with_webview(move |host| job.start(host.environment(), host.controller()))
        .map_err(|e| e.to_string())?;
    let bytes = win_pdf::wait(result, &output).await;
    window
        .run_on_main_thread(move || win_pdf::close(&output))
        .map_err(|e| e.to_string())?;
    bytes.map(tauri::ipc::Response::new)
}

#[cfg(windows)]
use tauri::Url;
#[cfg(windows)]
#[path = "../../../src/export/win_fonts.rs"]
mod win_fonts;
#[cfg(windows)]
#[path = "../../../src/export/win_pdf.rs"]
mod win_pdf;
