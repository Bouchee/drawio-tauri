use base64::{engine::general_purpose::STANDARD, Engine};
use block2::RcBlock;
use dispatch2::{run_on_main, MainThreadBound};
use objc2::{
    define_class, msg_send, rc::Retained, runtime::ProtocolObject, sel, DefinedClass,
    MainThreadMarker, MainThreadOnly,
};
use objc2_app_kit::NSFontManager;
use objc2_foundation::{
    NSData, NSError, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString,
};
use objc2_web_kit::{
    WKNavigation, WKNavigationDelegate, WKPDFConfiguration, WKWebView, WKWebViewConfiguration,
};
use std::{sync::OnceLock, time::Duration};
use tokio::sync::mpsc;

pub fn local_fonts() -> Result<Vec<String>, String> {
    let main = MainThreadMarker::new().ok_or("AppKit requires the main thread")?;
    let families = NSFontManager::sharedFontManager(main).availableFontFamilies();
    Ok((0..families.count())
        .map(|i| families.objectAtIndex(i).to_string())
        .collect())
}

type Output = mpsc::Sender<Result<Vec<u8>, String>>;

struct Capture {
    output: Output,
    transparent: bool,
    sheet: Option<[u32; 3]>,
    navigation: std::cell::OnceCell<Retained<WKNavigation>>,
}

impl Capture {
    fn render(&self, view: &WKWebView, main: MainThreadMarker, index: u32, output: Output) {
        let errors = output.clone();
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
            let config = WKPDFConfiguration::new(main);
            let mut rect = view.bounds();
            if let Some([width, height, cols]) = self.sheet {
                rect.size = NSSize::new(width.into(), height.into());
                rect.origin.x = (index % cols * width).into();
                rect.origin.y = (index / cols * height).into();
            }
            config.setRect(rect);
            if self.transparent {
                if !config.respondsToSelector(sel!(setAllowTransparentBackground:)) {
                    let _ = errors.try_send(Err("Transparent PDF requires macOS 14".into()));
                    return;
                }
                config.setAllowTransparentBackground(true);
            }
            view.createPDFWithConfiguration_completionHandler(Some(&config), &done);
        }
    }

    fn accepts(&self, navigation: Option<&WKNavigation>) -> bool {
        self.sheet.is_none()
            || self.navigation.get().is_some_and(|expected| {
                navigation.is_some_and(|current| std::ptr::eq(&**expected, current))
            })
    }
}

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
            let capture = self.ivars();
            capture.render(view, self.mtm(), 0, capture.output.clone());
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

// One retained view per CLI job or desktop request.
#[derive(Default)]
pub struct PdfSession(OnceLock<MainThreadBound<Retained<WKWebView>>>);

pub const MAX_SHEETS: usize = 8;
pub const MAX_SVG_BYTES: usize = 8 * 1024 * 1024;

// Keep the view below 32 MiB at four bytes per CSS pixel.
fn bounds(width: u32, height: u32, cols: u32, rows: u32) -> Option<[u32; 2]> {
    let w = width.checked_mul(cols)?;
    let h = height.checked_mul(rows)?;
    (w <= 32768 && h <= 32768 && u64::from(w) * u64::from(h) <= 8 * 1024 * 1024).then_some([w, h])
}

pub async fn capture_pdf(
    svg: String,
    width: u32,
    height: u32,
    transparent: bool,
) -> Result<Vec<u8>, String> {
    capture_sheet(
        &PdfSession::default(),
        svg,
        width,
        height,
        transparent,
        Vec::new(),
        None,
    )
    .await
}

pub async fn capture_sheet(
    session: &PdfSession,
    svg: String,
    width: u32,
    height: u32,
    transparent: bool,
    following: Vec<String>,
    tiles: Option<[u32; 2]>,
) -> Result<Vec<u8>, String> {
    if !(1..=32768).contains(&width) || !(1..=32768).contains(&height) {
        return Err("Invalid PDF page dimensions".into());
    }
    if following.len() >= MAX_SHEETS {
        return Err("PDF sheet group too large".into());
    }
    let [cols, rows] = tiles.unwrap_or([1, 1 + following.len() as u32]);
    let count = cols.checked_mul(rows).ok_or("Invalid PDF layout")?;
    if tiles.is_some() && (count < 2 || !following.is_empty())
        || count > 1 && (svg.is_empty() || following.iter().any(String::is_empty))
    {
        return Err("Invalid PDF layout".into());
    }
    if count > 1
        && (count > MAX_SHEETS as u32
            || svg.len() + following.iter().map(String::len).sum::<usize>() > MAX_SVG_BYTES)
    {
        return Err("PDF sheet group too large".into());
    }
    let [w, h] = if count == 1 {
        [width, height]
    } else if let Some(size) = bounds(width, height, cols, rows) {
        size
    } else {
        return Ok(Vec::new());
    };
    let started = tokio::time::Instant::now();
    // Each image is an inert SVG. Only tiles from one diagram share an image.
    let mut html = String::from(
        r#"<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"><body style="margin:0;overflow:hidden">"#,
    );
    let (iw, ih) = if tiles.is_some() {
        (w, h)
    } else {
        (width, height)
    };
    let image = format!(
        r#"<img style="display:block" width="{iw}" height="{ih}" src="data:image/svg+xml;base64,"#
    );
    for sheet in std::iter::once(svg).chain(following) {
        html.push_str(&image);
        STANDARD.encode_string(sheet, &mut html);
        html.push_str("\">");
    }
    let (output, mut result) = mpsc::channel(1);
    // WKWebView holds a weak delegate. Keep it alive until all the page callbacks finish.
    let delegate = run_on_main(move |main| unsafe {
        let delegate = main.alloc::<DrawioPdfDelegate>().set_ivars(Capture {
            output,
            transparent,
            sheet: (count > 1).then_some([width, height, cols]),
            navigation: Default::default(),
        });
        let delegate: Retained<DrawioPdfDelegate> = msg_send![super(delegate), init];
        let rect = NSRect::new(NSPoint::ZERO, NSSize::new(w.into(), h.into()));
        let view = session
            .0
            .get_or_init(|| {
                let config = WKWebViewConfiguration::new(main);
                if count > 1 {
                    config.setWebsiteDataStore(
                        &objc2_web_kit::WKWebsiteDataStore::nonPersistentDataStore(main),
                    );
                }
                let view =
                    WKWebView::initWithFrame_configuration(WKWebView::alloc(main), rect, &config);
                MainThreadBound::new(view, main)
            })
            .get(main);
        view.setFrame(rect);
        view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        let navigation = view.loadHTMLString_baseURL(&NSString::from_str(&html), None);
        if count > 1 {
            delegate
                .ivars()
                .navigation
                .set(navigation.ok_or("Could not load PDF sheet")?)
                .map_err(|_| "Duplicate PDF navigation")?;
        }
        Ok::<_, String>(MainThreadBound::new(delegate, main))
    })?;
    // Keep the old single-page timer. A group shares one deadline including setup.
    let deadline = if count > 1 {
        started
    } else {
        tokio::time::Instant::now()
    } + Duration::from_secs(30);
    let mut bytes = Vec::new();
    for index in 0..count {
        if index != 0 {
            // Only the first rectangle needs a navigation. Each reply has its own receiver.
            let (output, rx) = mpsc::channel(1);
            result = rx;
            let view = session.0.get().ok_or("PDF view closed")?;
            run_on_main(|main| {
                delegate
                    .get(main)
                    .ivars()
                    .render(view.get(main), main, index, output)
            });
        }
        let page = tokio::time::timeout_at(deadline, result.recv())
            .await
            .map_err(|_| "PDF rendering timed out")?
            .ok_or("PDF rendering cancelled")??;
        if count == 1 {
            return Ok(page);
        }
        if page.is_empty() {
            return Err("WebKit returned an empty PDF".into());
        }
        if bytes.len() + 4 + page.len() > MAX_SVG_BYTES {
            return Ok(Vec::new());
        }
        bytes.extend_from_slice(&(page.len() as u32).to_le_bytes());
        bytes.extend(page);
    }
    Ok(bytes)
}

#[test]
fn sheets_bound_both_dimensions_and_pixels_without_overflow() {
    assert_eq!(bounds(1200, 640, 3, 2), Some([3600, 1280]));
    assert_eq!(bounds(1200, 640, 1, 6), Some([1200, 3840]));
    assert_eq!(bounds(256, 4096, 1, 8), Some([256, 32768]));
    assert_eq!(bounds(257, 4096, 1, 8), None);
    assert_eq!(bounds(16, 4097, 1, 8), None);
    assert_eq!(bounds(4097, 16, 8, 1), None);
    assert_eq!(bounds(1, u32::MAX, 1, 8), None);
}
