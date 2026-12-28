#[cfg(target_os = "macos")]
mod macos;

use base64::{engine::general_purpose::STANDARD, Engine};
#[cfg(target_os = "macos")]
use objc2::{msg_send, rc::Retained, MainThreadMarker};
#[cfg(target_os = "macos")]
use objc2_foundation::{NSData, NSObject, NSSize};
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
#[derive(serde::Deserialize)]
pub struct PaperSize {
    width: f64,
    height: f64,
}

#[cfg(target_os = "macos")]
fn print_info(
    size: PaperSize,
    landscape: bool,
) -> Result<Retained<objc2_app_kit::NSPrintInfo>, String> {
    use objc2_app_kit::{NSPaperOrientation, NSPrintInfo};
    use objc2_foundation::NSCopying;
    // Electron uses microns in portrait order. AppKit uses points.
    let points = |microns: f64| microns / 25400.0 * 72.0;
    let (w, h) = (points(size.width), points(size.height));
    if !(w > 0.0 && w <= h && h.is_finite()) {
        return Err("Invalid paper dimensions".into());
    }
    let info = NSPrintInfo::sharedPrintInfo().copy();
    info.setPaperSize(NSSize::new(w, h));
    info.setOrientation(if landscape {
        NSPaperOrientation::Landscape
    } else {
        NSPaperOrientation::Portrait
    });
    info.setScalingFactor(1.0);
    info.setTopMargin(0.0);
    info.setBottomMargin(0.0);
    info.setLeftMargin(0.0);
    info.setRightMargin(0.0);
    Ok(info)
}

#[cfg(target_os = "macos")]
#[link(name = "PDFKit", kind = "framework")]
extern "C" {}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn print_preview(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    MainThreadMarker::new().ok_or("AppKit requires the main thread")?;
    let (size, landscape) = request
        .headers()
        .get("paper")
        .and_then(|v| serde_json::from_slice::<(PaperSize, bool)>(v.as_bytes()).ok())
        .ok_or("Invalid paper settings")?;
    let info = print_info(size, landscape)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected PDF".into());
    };
    let owner = window.ns_window().map_err(|e| e.to_string())?;
    // PDFDocument creates an AppKit operation for the already paginated sheets.
    // PDFKit's kPDFPrintPageScaleToFit is NSInteger 1. Keep the editor's orientation.
    unsafe {
        let owner = owner
            .cast::<objc2_app_kit::NSWindow>()
            .as_ref()
            .ok_or("Missing print window")?;
        let allocated: objc2::rc::Allocated<NSObject> =
            msg_send![objc2::class!(PDFDocument), alloc];
        let document: Option<Retained<NSObject>> =
            msg_send![allocated, initWithData: &*NSData::with_bytes(bytes)];
        let document = document.ok_or("Invalid PDF")?;
        let job: Option<Retained<objc2_app_kit::NSPrintOperation>> = msg_send![&*document,
            printOperationForPrintInfo: &*info, scalingMode: 1isize, autoRotate: false];
        let job = job.ok_or("Unable to create print operation")?;
        job.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
            owner,
            None,
            None,
            std::ptr::null_mut(),
        );
    }
    Ok(())
}

#[cfg(windows)]
#[tauri::command]
pub async fn print_preview(window: WebviewWindow) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_16, COREWEBVIEW2_PRINT_DIALOG_KIND_SYSTEM,
    };
    use windows_core::Interface;

    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |host| {
            // SAFETY: use the controller only on its owning WebView2 thread.
            let result = unsafe {
                host.controller()
                    .CoreWebView2()
                    .and_then(|view| view.cast::<ICoreWebView2_16>())
                    .and_then(|view| view.ShowPrintUI(COREWEBVIEW2_PRINT_DIALOG_KIND_SYSTEM))
            };
            let _ = tx.send(result.map_err(|error| error.to_string()));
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
mod win_fonts;
#[cfg(windows)]
mod win_pdf;

#[cfg(all(test, target_os = "macos"))]
#[test]
fn print_paper_uses_points_without_changing_shared_defaults() {
    use objc2_app_kit::{NSPaperOrientation, NSPrintInfo};
    let shared = NSPrintInfo::sharedPrintInfo();
    let original = (
        shared.paperSize(),
        shared.orientation(),
        shared.leftMargin(),
    );
    let letter = || PaperSize {
        width: 215900.0,
        height: 279400.0,
    };
    let wide = print_info(letter(), true).unwrap();
    assert_eq!(wide.orientation(), NSPaperOrientation::Landscape);
    assert_eq!(wide.paperSize(), NSSize::new(792.0, 612.0));
    assert_eq!(wide.scalingFactor(), 1.0);
    assert_eq!(
        [
            wide.topMargin(),
            wide.leftMargin(),
            wide.bottomMargin(),
            wide.rightMargin()
        ],
        [0.0; 4]
    );
    assert_eq!(
        print_info(letter(), false).unwrap().paperSize(),
        NSSize::new(612.0, 792.0)
    );
    assert_eq!(
        original,
        (
            shared.paperSize(),
            shared.orientation(),
            shared.leftMargin()
        )
    );
    assert!(print_info(
        PaperSize {
            width: 0.0,
            ..letter()
        },
        false
    )
    .is_err());
}
