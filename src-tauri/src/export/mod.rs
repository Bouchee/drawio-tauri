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
type PdfOutput = mpsc::Sender<Result<Vec<u8>, String>>;
#[cfg(target_os = "macos")]
type PdfView = MainThreadBound<Retained<WKWebView>>;

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, PartialEq)]
struct Sheet {
    width: u32,
    height: u32,
    transparent: bool,
    index: u32,
    cols: u32,
    rows: u32,
}

#[cfg(target_os = "macos")]
impl Sheet {
    fn tile(self, [index, cols, rows]: [u32; 3], empty: bool) -> Result<Self, String> {
        let count = cols.checked_mul(rows).ok_or("Invalid PDF grid")?;
        if !(2..=12).contains(&count)
            || index >= count
            || empty != (index > 0)
            || self.width * cols > 16384
            || self.height * rows > 16384
            || self.width * self.height * count > 16 * 1024 * 1024
        {
            return Err("Invalid PDF grid".into());
        }
        Ok(Self {
            index,
            cols,
            rows,
            ..self
        })
    }

    fn crop(self) -> NSRect {
        NSRect::new(
            NSPoint::new(
                ((self.index % self.cols) * self.width).into(),
                ((self.index / self.cols) * self.height).into(),
            ),
            NSSize::new(self.width.into(), self.height.into()),
        )
    }

    fn next(self) -> Option<Self> {
        (self.index + 1 < self.cols * self.rows).then_some(Self {
            index: self.index + 1,
            ..self
        })
    }
}

#[cfg(target_os = "macos")]
#[derive(Default)]
pub(super) struct PdfSession {
    next_tile: Option<Sheet>,
    view: Option<PdfView>,
    output: Option<PdfOutput>,
}

#[cfg(target_os = "macos")]
impl PdfSession {
    // The receiver is local to one capture. Dropping that command releases its reservation.
    fn active(&self) -> Option<&PdfOutput> {
        self.output.as_ref().filter(|tx| !tx.is_closed())
    }

    fn reserve(&mut self, output: &PdfOutput, sheet: Sheet) -> Result<Option<PdfView>, String> {
        if self.active().is_some() {
            return Err("PDF capture in progress".into());
        }
        if self.next_tile != (sheet.index > 0).then_some(sheet)
            || (sheet.index > 0 && self.view.is_none())
        {
            return Err("Unexpected PDF sheet".into());
        }
        self.next_tile = None;
        self.output = Some(output.clone());
        Ok(self.view.take())
    }

    pub(super) fn cancel(&self) -> bool {
        let Some(output) = self.active() else {
            return false;
        };
        let _ = output.try_send(Err("Expired job".into()));
        true
    }
}

#[cfg(target_os = "macos")]
struct Capture {
    sheet: Sheet,
    output: PdfOutput,
    navigation: std::cell::OnceCell<Retained<WKNavigation>>,
}

#[cfg(target_os = "macos")]
impl Capture {
    fn accepts(&self, navigation: Option<&WKNavigation>) -> bool {
        self.navigation.get().is_none_or(|expected| {
            navigation.is_some_and(|current| std::ptr::eq(&**expected, current))
        })
    }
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
        fn loaded(&self, view: &WKWebView, navigation: Option<&WKNavigation>) {
            if !self.ivars().accepts(navigation) {
                return;
            }
            self.ivars().sheet.capture(view, &self.ivars().output);
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        fn failed(&self, _: &WKWebView, navigation: Option<&WKNavigation>, error: &NSError) {
            if self.ivars().accepts(navigation) {
                let _ = self.ivars().output.try_send(Err(error.to_string()));
            }
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn failed_start(&self, _: &WKWebView, navigation: Option<&WKNavigation>, error: &NSError) {
            if self.ivars().accepts(navigation) {
                let _ = self.ivars().output.try_send(Err(error.to_string()));
            }
        }
    }
);

#[cfg(target_os = "macos")]
impl Sheet {
    fn capture(self, view: &WKWebView, output: &PdfOutput) {
        let tx = output.clone();
        let done = RcBlock::new(move |data: *mut NSData, error: *mut NSError| {
            // WebKit owns both pointers for the duration of this completion block.
            let result = match unsafe { (data.as_ref(), error.as_ref()) } {
                (_, Some(e)) => Err(e.to_string()),
                (Some(pdf), None) => Ok(pdf.to_vec()),
                _ => Err("WebKit returned no PDF".into()),
            };
            let _ = tx.try_send(result);
        });
        // WKWebView callbacks execute on the main thread. Transparency requires macOS 14.
        unsafe {
            let config = WKPDFConfiguration::new(view.mtm());
            config.setRect(self.crop());
            if self.transparent {
                if !config.respondsToSelector(sel!(setAllowTransparentBackground:)) {
                    let _ = output.try_send(Err("Transparent PDF requires macOS 14".into()));
                    return;
                }
                config.setAllowTransparentBackground(true);
            }
            view.createPDFWithConfiguration_completionHandler(Some(&config), &done);
        }
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Keep the existing capture_pdf IPC keys for desktop and CLI callers"
)]
pub async fn capture_pdf(
    window: WebviewWindow,
    svg: String,
    width: u32,
    height: u32,
    transparent: bool,
    job_id: Option<usize>,
    following: Option<Vec<String>>,
    tile: Option<[u32; 3]>,
) -> Result<tauri::ipc::Response, String> {
    use tauri::Manager;
    if !(1..=32768).contains(&width) || !(1..=32768).contains(&height) {
        return Err("Invalid PDF page dimensions".into());
    }
    let following = following.unwrap_or_default();
    let mut sheet = Sheet {
        width,
        height,
        transparent,
        index: 0,
        cols: 1,
        rows: 1,
    };
    if let Some(tile) = tile {
        if job_id.is_none() || !following.is_empty() {
            return Err("Invalid PDF grid".into());
        }
        sheet = sheet.tile(tile, svg.is_empty())?;
    }
    if following.is_empty() {
        return capture_sheet(&window, svg, sheet, job_id, None)
            .await
            .map(tauri::ipc::Response::new);
    }
    let active = || {
        window
            .try_state::<super::Store>()
            .is_some_and(|store| super::editor_ready(&store, window.label()))
    };
    if job_id.is_some() || !active() {
        return Err("Expired job".into());
    }
    check_pdf_group(&svg, &following, MAX_PDF_SHEETS)?;
    if svg.is_empty() || following.iter().any(String::is_empty) {
        return Err("Invalid PDF layout".into());
    }
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut cached = None;
        let mut bytes = Vec::new();
        for svg in std::iter::once(svg).chain(following) {
            let page = capture_sheet(&window, svg, sheet, None, Some(&mut cached)).await?;
            if !active() {
                return Err("Editor closed".to_string());
            }
            if page.is_empty() {
                return Err("WebKit returned an empty PDF".into());
            }
            // A zero-length reply requests the original per-sheet path.
            if bytes.len() + 4 + page.len() > MAX_PDF_SVG_BYTES {
                return Ok(tauri::ipc::Response::new(Vec::<u8>::new()));
            }
            bytes.extend_from_slice(&(page.len() as u32).to_le_bytes());
            bytes.extend(page);
        }
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|_| "PDF rendering timed out")?
}

#[cfg(target_os = "macos")]
type LoadedSheet = MainThreadBound<(Retained<WKWebView>, Retained<DrawioPdfDelegate>)>;

#[cfg(target_os = "macos")]
fn load_sheet(
    svg: String,
    sheet: Sheet,
    output: PdfOutput,
    reuse: bool,
    cached: Option<PdfView>,
) -> Result<LoadedSheet, String> {
    let width = sheet.width * sheet.cols;
    let height = sheet.height * sheet.rows;
    // An SVG image cannot run diagram scripts or reach the editor's IPC context.
    let html = format!(
        r#"<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"><body style="margin:0;overflow:hidden"><img style="display:block" width="{width}" height="{height}" src="data:image/svg+xml;base64,{}">"#,
        STANDARD.encode(svg),
    );
    // WKWebView holds a weak delegate. Retain a fresh one for each sheet.
    run_on_main(move |main| unsafe {
        let delegate = main.alloc::<DrawioPdfDelegate>().set_ivars(Capture {
            output,
            sheet,
            navigation: Default::default(),
        });
        let delegate: Retained<DrawioPdfDelegate> = msg_send![super(delegate), init];
        let rect = NSRect::new(NSPoint::ZERO, NSSize::new(width.into(), height.into()));
        let view = if let Some(view) = cached {
            let view = view.into_inner(main);
            if sheet.index > 0 {
                // Only the next rectangle of this job's successfully loaded image can reuse it.
                sheet.capture(&view, &delegate.ivars().output);
                return Ok(MainThreadBound::new((view, delegate), main));
            }
            view.setFrame(rect);
            view
        } else {
            let config = WKWebViewConfiguration::new(main);
            if reuse {
                config.setWebsiteDataStore(
                    &objc2_web_kit::WKWebsiteDataStore::nonPersistentDataStore(main),
                );
            }
            WKWebView::initWithFrame_configuration(WKWebView::alloc(main), rect, &config)
        };
        view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        let navigation = view.loadHTMLString_baseURL(&NSString::from_str(&html), None);
        if reuse {
            let navigation = navigation.ok_or("Could not load PDF sheet")?;
            delegate
                .ivars()
                .navigation
                .set(navigation)
                .map_err(|_| "Duplicate PDF navigation")?;
        }
        Ok::<_, String>(MainThreadBound::new((view, delegate), main))
    })
}

#[cfg(target_os = "macos")]
async fn capture_sheet(
    window: &WebviewWindow,
    svg: String,
    sheet: Sheet,
    job_id: Option<usize>,
    mut desktop: Option<&mut Option<PdfView>>,
) -> Result<Vec<u8>, String> {
    let (output, mut result) = mpsc::channel(1);
    let session = if let Some(slot) = &mut desktop {
        Some(slot.take())
    } else {
        super::cli::with_pdf_session(window, job_id, |job| job.reserve(&output, sheet))?
    };
    let reuse = session.is_some();
    let cached = session.flatten();
    let reply = output.clone();
    // Only a reserved CLI job may capture its own mxPrintPreview page. A later tile
    // also has an empty SVG, but belongs to the previous isolated image.
    let capture = if svg.is_empty() && sheet.index == 0 {
        if job_id.is_none() || !reuse || sheet.transparent {
            return Err("Invalid PDF preview".into());
        }
        window
            .with_webview(move |webview| {
                // SAFETY: Tauri lends this WKWebView on the main thread for the callback.
                let view = unsafe { &*webview.inner().cast::<WKWebView>() };
                sheet.capture(view, &output);
            })
            .map_err(|err| err.to_string())?;
        None
    } else {
        Some(load_sheet(svg, sheet, output, reuse, cached)?)
    };
    let bytes = tokio::time::timeout(Duration::from_secs(30), result.recv())
        .await
        .map_err(|_| "PDF rendering timed out")?
        .ok_or("PDF rendering cancelled")??;
    if reuse {
        let mut view = capture.map(|capture| {
            run_on_main(move |main| {
                let (view, _delegate) = capture.into_inner(main);
                // SAFETY: disconnect the completed navigation on the view's main thread.
                unsafe { view.setNavigationDelegate(None) };
                MainThreadBound::new(view, main)
            })
        });
        if let Some(slot) = desktop {
            *slot = view;
            return Ok(bytes);
        }
        super::cli::with_pdf_session(window, job_id, |job| {
            if !job.active().is_some_and(|tx| reply.same_channel(tx)) {
                return Err("Expired job".into());
            }
            job.output = None;
            job.view = view.take();
            job.next_tile = sheet.next();
            Ok(())
        })?
        .ok_or("Expired job")?;
    }
    Ok(bytes)
}

#[cfg(any(windows, target_os = "macos"))]
const MAX_PDF_SHEETS: usize = 8;
#[cfg(any(windows, test))]
const MAX_CLI_PDF_SHEETS: usize = 12;
#[cfg(any(windows, target_os = "macos"))]
const MAX_PDF_SVG_BYTES: usize = 8 * 1024 * 1024;

#[cfg(target_os = "macos")]
pub(super) fn pdf_series() -> serde_json::Value {
    serde_json::json!({"sheets":MAX_PDF_SHEETS,"bytes":MAX_PDF_SVG_BYTES,"series":true})
}

#[cfg(windows)]
pub(super) fn pdf_batch() -> serde_json::Value {
    serde_json::json!({"sheets":MAX_PDF_SHEETS,"cliSheets":MAX_CLI_PDF_SHEETS,"bytes":MAX_PDF_SVG_BYTES})
}

#[cfg(any(windows, target_os = "macos"))]
fn check_pdf_group(svg: &str, following: &[String], limit: usize) -> Result<(), String> {
    // Bound a group without restricting the existing single-image path.
    if !following.is_empty()
        && (following.len() >= limit
            || svg.len() + following.iter().map(String::len).sum::<usize>() > MAX_PDF_SVG_BYTES)
    {
        return Err("PDF sheet group too large".into());
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn expand_views(svg: &str, boxes: &[String]) -> Result<Vec<String>, String> {
    let invalid = "Invalid PDF viewports";
    let (head, rest) = svg.split_once(" viewBox=\"").ok_or(invalid)?;
    let (_, tail) = rest.split_once('"').ok_or(invalid)?;
    if head.contains('>') || boxes.len() >= MAX_CLI_PDF_SHEETS || svg.len() > MAX_PDF_SVG_BYTES {
        return Err(invalid.into());
    }
    let mut remaining = MAX_PDF_SVG_BYTES - svg.len();
    let mut sheets = Vec::with_capacity(boxes.len());
    for rect in boxes {
        if rect.len() > 96
            || rect.split(' ').count() != 4
            || !rect
                .split(' ')
                .all(|v| v.parse::<f64>().is_ok_and(f64::is_finite))
        {
            return Err(invalid.into());
        }
        remaining = remaining
            .checked_sub(head.len() + " viewBox=\"\"".len() + rect.len() + tail.len())
            .ok_or(invalid)?;
        sheets.push(format!(r#"{head} viewBox="{rect}"{tail}"#));
    }
    Ok(sheets)
}

#[cfg(windows)]
fn pdf_html(
    svg: String,
    following: Vec<String>,
    transparent: bool,
    limit: usize,
) -> Result<String, String> {
    check_pdf_group(&svg, &following, limit)?;
    let background = if transparent { "transparent" } else { "white" };
    let (layout, open, close) = if following.is_empty() {
        ("", "", "")
    } else {
        // Percentage-sized containers can round up fractional print areas and change the SVG scale.
        (
            "html,body{overflow:visible}section{position:relative;width:100vw;height:100vh}section+section{break-before:page}",
            "<section>",
            "</section>",
        )
    };
    let mut html = format!(
        r#"<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"><style>@page{{margin:0}}html,body{{margin:0;overflow:hidden;background:{background}}}img{{position:absolute;inset:0;width:100%;height:100%}}{layout}</style>"#,
    );
    for sheet in std::iter::once(svg).chain(following) {
        html.push_str(open);
        html.push_str(r#"<img src="data:image/svg+xml;base64,"#);
        STANDARD.encode_string(sheet, &mut html);
        html.push_str("\">");
        html.push_str(close);
    }
    Ok(html)
}

#[cfg(windows)]
#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Keep the existing capture_pdf IPC keys for desktop and CLI callers"
)]
pub async fn capture_pdf(
    window: WebviewWindow,
    svg: String,
    width: u32,
    height: u32,
    transparent: bool,
    following: Option<Vec<String>>,
    view_boxes: Option<Vec<String>>,
    job_id: Option<usize>,
) -> Result<tauri::ipc::Response, String> {
    if !(1..=32768).contains(&width) || !(1..=32768).contains(&height) {
        return Err("Invalid PDF page dimensions".into());
    }
    let following = following.unwrap_or_default();
    if !super::cli::allows_pdf_capture(&window, job_id) {
        return Err("Expired job".into());
    }
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let output = dir.path().join("page.pdf");
    // Only the active CLI PDF may print the prepared mxPrintPreview document.
    let url = if svg.is_empty() {
        if job_id.is_none() || transparent || !following.is_empty() || view_boxes.is_some() {
            return Err("Invalid CLI print preview".into());
        }
        None
    } else {
        // NavigateToString has a 2 MB limit. Keep the wrapper local and the SVG inert.
        let limit = if job_id.is_some() {
            MAX_CLI_PDF_SHEETS
        } else {
            MAX_PDF_SHEETS
        };
        let following = match view_boxes {
            None => following,
            Some(boxes) if job_id.is_some() && following.is_empty() => expand_views(&svg, &boxes)?,
            Some(_) => return Err("Invalid PDF viewports".into()),
        };
        let html = pdf_html(svg, following, transparent, limit)?;
        let source = dir.path().join("page.html");
        std::fs::write(&source, html).map_err(|e| e.to_string())?;
        let url = tauri::Url::from_file_path(&source).map_err(|_| "Invalid PDF source path")?;
        Some(url)
    };
    let direct = url.is_none();
    win_pdf::print(window.clone(), url, output.clone(), width, height).await?;
    if direct && !super::cli::allows_pdf_capture(&window, job_id) {
        return Err("Expired job".into());
    }
    let bytes = std::fs::read(output).map_err(|e| e.to_string())?;
    if !bytes.starts_with(b"%PDF-") {
        return Err("WebView2 did not produce a PDF".into());
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(windows)]
mod win_pdf;

#[cfg(all(test, windows))]
#[test]
fn grouped_print_preserves_single_pages_and_bounds_inert_images() {
    let group = vec!["<svg/>".to_owned(); MAX_CLI_PDF_SHEETS - 1];
    assert!(pdf_html("<svg/>".into(), group.clone(), false, MAX_CLI_PDF_SHEETS).is_ok());
    assert!(pdf_html("<svg/>".into(), group, false, MAX_PDF_SHEETS).is_err());
    let single = pdf_html("<svg/>".into(), vec![], false, MAX_PDF_SHEETS).unwrap();
    assert!(!single.contains("section"));
    assert!(single.ends_with(r#"<img src="data:image/svg+xml;base64,PHN2Zy8+">"#));
    let extra = r#"><script>alert(1)</script>"#.to_owned();
    let html = pdf_html("<svg/>".into(), vec![extra.clone()], true, MAX_PDF_SHEETS).unwrap();
    assert_eq!(html.matches("<section><img").count(), 2);
    assert!(html.contains("width:100vw;height:100vh") && html.contains("break-before:page"));
    assert!(html.contains("background:transparent") && html.contains("default-src 'none'"));
    assert!(html.find("PHN2Zy8+").unwrap() < html.find(&STANDARD.encode(&extra)).unwrap());
    assert!(!html.contains("<script>"));
    assert!(pdf_html(
        "".into(),
        vec![String::new(); MAX_CLI_PDF_SHEETS],
        true,
        MAX_CLI_PDF_SHEETS
    )
    .is_err());
    assert!(pdf_html(
        "x".repeat(MAX_PDF_SVG_BYTES),
        vec![extra],
        false,
        MAX_CLI_PDF_SHEETS
    )
    .is_err());
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn pdf_tiles_are_bounded_and_follow_the_active_job() {
    let first = Sheet {
        width: 900,
        height: 660,
        transparent: false,
        index: 0,
        cols: 1,
        rows: 1,
    };
    let mut tile = first.tile([0, 4, 3], false).unwrap();
    for index in 1..12 {
        tile = tile.next().unwrap();
        assert!(tile == first.tile([index, 4, 3], true).unwrap());
    }
    assert!(tile.next().is_none());
    assert_eq!(tile.crop().origin, NSPoint::new(2700.0, 1320.0));
    for bad in [
        [0, 0, 1],
        [0, 1, 13],
        [0, u32::MAX, 3],
        [1, 2, 1],
        [12, 4, 3],
    ] {
        assert!(first.tile(bad, false).is_err());
    }
    assert!(Sheet {
        width: 8192,
        ..first
    }
    .tile([0, 2, 2], false)
    .is_err());
    let mut job = PdfSession::default();
    let (out, _rx) = mpsc::channel(1);
    assert!(job.reserve(&out, tile).is_err());
    job.next_tile = Some(tile);
    assert!(job.reserve(&out, first).is_err());
    assert!(job.reserve(&out, Sheet { width: 899, ..tile }).is_err());
    assert!(job.reserve(&out, tile).is_err());
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn pdf_cancellation_releases_the_slot_and_keeps_late_replies_separate() {
    let sheet = Sheet {
        width: 100,
        height: 200,
        transparent: false,
        index: 0,
        cols: 1,
        rows: 1,
    };
    let mut job = PdfSession::default();
    let (first, wait) = mpsc::channel(1);
    let (next, mut receiver) = mpsc::channel(1);
    assert!(job.reserve(&first, sheet).unwrap().is_none());
    assert!(job.reserve(&next, sheet).is_err());
    drop(wait);
    assert!(!job.cancel());
    assert!(job.reserve(&next, sheet).unwrap().is_none());
    assert!(first.try_send(Ok(vec![1])).is_err());
    assert!(job.cancel());
    assert_eq!(receiver.try_recv().unwrap(), Err("Expired job".into()));
}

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

#[test]
fn pdf_viewports_only_replace_the_outer_box() {
    let svg = r#"<svg viewBox="0 0 2 4"><svg viewBox="0 0 2 4"/></svg>"#;
    let rect = "2 0 2 4".to_string();
    assert_eq!(
        expand_views(svg, std::slice::from_ref(&rect)).unwrap(),
        [svg.replacen("0 0 2 4", &rect, 1)]
    );
    assert!(expand_views(svg, &["0 0 NaN 4".into()]).is_err());
    assert!(expand_views(svg, &vec![rect.clone(); MAX_CLI_PDF_SHEETS]).is_err());
    assert!(expand_views(&svg.repeat(MAX_PDF_SVG_BYTES / svg.len()), &[rect]).is_err());
}
