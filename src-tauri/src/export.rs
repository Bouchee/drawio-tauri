use base64::{engine::general_purpose::STANDARD, Engine};
#[cfg(target_os = "macos")]
use block2::RcBlock;
#[cfg(target_os = "macos")]
use dispatch2::{run_on_main, MainThreadBound};
#[cfg(target_os = "macos")]
use objc2::{
    define_class, msg_send, rc::Retained, runtime::ProtocolObject, sel, DefinedClass,
    MainThreadMarker, MainThreadOnly,
};
#[cfg(target_os = "macos")]
use objc2_app_kit::NSFontManager;
#[cfg(target_os = "macos")]
use objc2_foundation::{
    NSData, NSError, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString,
};
#[cfg(target_os = "macos")]
use objc2_web_kit::{
    WKNavigation, WKNavigationDelegate, WKPDFConfiguration, WKWebView, WKWebViewConfiguration,
};
#[cfg(target_os = "macos")]
use std::time::Duration;
use tauri::WebviewWindow;
#[cfg(target_os = "macos")]
use tokio::sync::mpsc;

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
    use std::collections::BTreeSet;
    use windows_sys::Win32::Graphics::Gdi::*;
    unsafe extern "system" fn collect(
        font: *const LOGFONTW,
        _: *const TEXTMETRICW,
        _: u32,
        ctx: isize,
    ) -> i32 {
        // SAFETY: EnumFontFamiliesExW supplies LOGFONTW and calls synchronously.
        let face = unsafe { &(*font).lfFaceName };
        let names = unsafe { &mut *(ctx as *mut BTreeSet<String>) };
        let name = String::from_utf16_lossy(
            &face[..face.iter().position(|&n| n == 0).unwrap_or(face.len())],
        );
        if !name.starts_with('@') {
            names.insert(name);
        }
        1
    }
    let mut names = BTreeSet::<String>::new();
    let font = LOGFONTW {
        lfCharSet: DEFAULT_CHARSET,
        ..Default::default()
    };
    // SAFETY: use the screen DC only during this synchronous enumeration.
    unsafe {
        let dc = GetDC(std::ptr::null_mut());
        if dc.is_null() {
            return Err("GetDC failed".into());
        }
        EnumFontFamiliesExW(
            dc,
            &font,
            Some(collect),
            std::ptr::addr_of_mut!(names) as isize,
            0,
        );
        ReleaseDC(std::ptr::null_mut(), dc);
    }
    Ok(names.into_iter().collect())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn local_fonts() -> Result<Vec<String>, String> {
    let main = MainThreadMarker::new().ok_or("AppKit requires the main thread")?;
    let families = NSFontManager::sharedFontManager(main).availableFontFamilies();
    Ok((0..families.count())
        .map(|i| families.objectAtIndex(i).to_string())
        .collect())
}

#[tauri::command]
pub fn print_preview(window: WebviewWindow) -> Result<(), String> {
    window.print().map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
struct Capture {
    output: mpsc::Sender<Result<Vec<u8>, String>>,
    transparent: bool,
}

#[cfg(target_os = "macos")]
define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = Capture]
    struct DrawioPdfDelegate;

    unsafe impl NSObjectProtocol for DrawioPdfDelegate {}

    unsafe impl WKNavigationDelegate for DrawioPdfDelegate {
        #[unsafe(method(webView:didFinishNavigation:))]
        fn loaded(&self, view: &WKWebView, _: Option<&WKNavigation>) {
            let output = self.ivars().output.clone();
            let done = RcBlock::new(move |data: *mut NSData, error: *mut NSError| {
                // WebKit owns both pointers for the duration of this completion block.
                let result = match unsafe { (data.as_ref(), error.as_ref()) } {
                    (_, Some(e)) => Err(e.to_string()),
                    (Some(pdf), None) => Ok(pdf.to_vec()),
                    _ => Err("WebKit returned no PDF".into()),
                };
                let _ = output.try_send(result);
            });
            // Delegate callbacks execute on the main thread. Transparency requires macOS 14.
            unsafe {
                let config = WKPDFConfiguration::new(self.mtm());
                config.setRect(view.bounds());
                if self.ivars().transparent {
                    if !config.respondsToSelector(sel!(setAllowTransparentBackground:)) {
                        let _ = self
                            .ivars()
                            .output
                            .try_send(Err("Transparent PDF requires macOS 14".into()));
                        return;
                    }
                    config.setAllowTransparentBackground(true);
                }
                view.createPDFWithConfiguration_completionHandler(Some(&config), &done);
            }
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        fn failed(&self, _: &WKWebView, _: Option<&WKNavigation>, error: &NSError) {
            let _ = self.ivars().output.try_send(Err(error.to_string()));
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn failed_start(&self, _: &WKWebView, _: Option<&WKNavigation>, error: &NSError) {
            let _ = self.ivars().output.try_send(Err(error.to_string()));
        }
    }
);

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn capture_pdf(
    svg: String,
    width: u32,
    height: u32,
    transparent: bool,
) -> Result<tauri::ipc::Response, String> {
    if !(1..=32768).contains(&width) || !(1..=32768).contains(&height) {
        return Err("Invalid PDF page dimensions".into());
    }
    // An SVG image cannot run diagram scripts or reach the editor's IPC context.
    let html = format!(
        r#"<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"><body style="margin:0;overflow:hidden"><img style="display:block" width="{width}" height="{height}" src="data:image/svg+xml;base64,{}">"#,
        STANDARD.encode(svg),
    );
    let (output, mut result) = mpsc::channel(1);
    // WKWebView holds a weak delegate. Keep both alive until completion or cancellation.
    let _capture = run_on_main(move |main| unsafe {
        let delegate = main.alloc::<DrawioPdfDelegate>().set_ivars(Capture {
            output,
            transparent,
        });
        let delegate: Retained<DrawioPdfDelegate> = msg_send![super(delegate), init];
        let rect = NSRect::new(NSPoint::ZERO, NSSize::new(width.into(), height.into()));
        let view = WKWebView::initWithFrame_configuration(
            WKWebView::alloc(main),
            rect,
            &WKWebViewConfiguration::new(main),
        );
        view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        view.loadHTMLString_baseURL(&NSString::from_str(&html), None);
        MainThreadBound::new((view, delegate), main)
    });
    tokio::time::timeout(Duration::from_secs(30), result.recv())
        .await
        .map_err(|_| "PDF rendering timed out")?
        .ok_or("PDF rendering cancelled")?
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
    if !(1..=32768).contains(&width) || !(1..=32768).contains(&height) {
        return Err("Invalid PDF page dimensions".into());
    }
    // NavigateToString has a 2 MB limit. Keep the wrapper local and the SVG inert.
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let source = dir.path().join("page.html");
    let output = dir.path().join("page.pdf");
    let background = if transparent { "transparent" } else { "white" };
    let html = format!(
        r#"<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"><style>@page{{margin:0}}html,body{{margin:0;overflow:hidden;background:{background}}}img{{position:absolute;inset:0;width:100%;height:100%}}</style><img src="data:image/svg+xml;base64,{}">"#,
        STANDARD.encode(svg),
    );
    std::fs::write(&source, html).map_err(|e| e.to_string())?;
    let url = tauri::Url::from_file_path(&source).map_err(|_| "Invalid PDF source path")?;
    win_pdf::print(window, url, output.clone(), width, height).await?;
    let bytes = std::fs::read(output).map_err(|e| e.to_string())?;
    if !bytes.starts_with(b"%PDF-") {
        return Err("WebView2 did not produce a PDF".into());
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(windows)]
mod win_pdf {
    use std::{cell::RefCell, collections::HashMap, path::PathBuf, time::Duration};
    use webview2_com::{
        CreateCoreWebView2ControllerCompletedHandler, Microsoft::Web::WebView2::Win32::*,
        NavigationCompletedEventHandler, PrintToPdfCompletedHandler,
    };
    use windows_core::{Interface, HSTRING};

    // WebView2 controllers are STA-bound. Retain them on the UI thread until completion or timeout.
    thread_local! {
        static PENDING: RefCell<HashMap<PathBuf, ICoreWebView2Controller>> = RefCell::new(HashMap::new());
    }

    pub async fn print(
        window: tauri::WebviewWindow,
        url: tauri::Url,
        output: PathBuf,
        width: u32,
        height: u32,
    ) -> Result<(), String> {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let key = output.clone();
        // SAFETY: all COM calls and callbacks run on the owning WebView2 thread.
        window.with_webview(move |host| unsafe {
            let start = || -> windows_core::Result<()> {
                let env = host.environment();
                let mut parent = Default::default();
                host.controller().ParentWindow(&mut parent)?;
                let settings = env.cast::<ICoreWebView2Environment6>()?.CreatePrintSettings()?;
                let dpi = 96.0_f64.max(width.max(height) as f64 / 190.0);
                settings.SetMarginLeft(0.0)?;
                settings.SetMarginRight(0.0)?;
                settings.SetMarginTop(0.0)?;
                settings.SetMarginBottom(0.0)?;
                settings.SetPageWidth(width as f64 / dpi)?;
                settings.SetPageHeight(height as f64 / dpi)?;
                settings.SetShouldPrintBackgrounds(true)?;
                settings.SetShouldPrintHeaderAndFooter(false)?;
                let done = tx.clone();
                let created = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |status, controller| {
                    let load = || -> windows_core::Result<()> {
                        status?;
                        let controller = controller.ok_or_else(windows_core::Error::empty)?;
                        if done.is_closed() { return controller.Close(); }
                        PENDING.with(|map| map.borrow_mut().insert(key.clone(), controller.clone()));
                        controller.SetIsVisible(false)?;
                        let view = controller.CoreWebView2()?;
                        view.Settings()?.SetIsScriptEnabled(false)?;
                        view.Settings()?.SetIsWebMessageEnabled(false)?;
                        let result = done.clone();
                        let handler = NavigationCompletedEventHandler::create(Box::new(move |sender, args| {
                            let render = || -> windows_core::Result<()> {
                                let mut success = Default::default();
                                args.ok_or_else(windows_core::Error::empty)?.IsSuccess(&mut success)?;
                                if !success.as_bool() {
                                    let _ = result.send(Err("PDF page navigation failed".into()));
                                    return Ok(());
                                }
                                let tx = result.clone();
                                let finish = PrintToPdfCompletedHandler::create(Box::new(move |status, ok| {
                                    let _ = tx.send(status.map_err(|e|e.to_string()).and_then(|_| if ok {Ok(())} else {Err("WebView2 PDF printing failed".into())}));
                                    Ok(())
                                }));
                                sender.ok_or_else(windows_core::Error::empty)?.cast::<ICoreWebView2_7>()?.PrintToPdf(&HSTRING::from(key.as_path()), &settings, &finish)
                            };
                            if let Err(e) = render() { let _ = result.send(Err(e.to_string())); }
                            Ok(())
                        }));
                        let mut token = 0;
                        view.add_NavigationCompleted(&handler, &mut token)?;
                        view.Navigate(&HSTRING::from(url.as_str()))
                    };
                    if let Err(e) = load() { let _ = done.send(Err(e.to_string())); }
                    Ok(())
                }));
                env.CreateCoreWebView2Controller(parent, &created)
            };
            if let Err(e) = start() { let _ = tx.send(Err(e.to_string())); }
        }).map_err(|e|e.to_string())?;
        let outcome = tokio::time::timeout(Duration::from_secs(60), rx.recv()).await;
        rx.close();
        window
            .run_on_main_thread(move || {
                if let Some(controller) = PENDING.with(|map| map.borrow_mut().remove(&output)) {
                    // SAFETY: removal and close occur on the same thread as creation.
                    let _ = unsafe { controller.Close() };
                }
            })
            .map_err(|e| e.to_string())?;
        outcome
            .map_err(|_| "WebView2 PDF printing timed out")?
            .ok_or("PDF renderer closed")?
    }
}
