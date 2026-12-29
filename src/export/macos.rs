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

struct Capture {
    output: mpsc::Sender<Result<Vec<u8>, String>>,
    transparent: bool,
}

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

// A CLI job submits one sheet at a time. Only the view survives between sheets.
#[derive(Default)]
pub struct PdfSession(OnceLock<MainThreadBound<Retained<WKWebView>>>);

pub async fn capture_pdf(
    svg: String,
    width: u32,
    height: u32,
    transparent: bool,
) -> Result<Vec<u8>, String> {
    capture_sheet(&PdfSession::default(), svg, width, height, transparent).await
}

pub async fn capture_sheet(
    session: &PdfSession,
    svg: String,
    width: u32,
    height: u32,
    transparent: bool,
) -> Result<Vec<u8>, String> {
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
        let view = session
            .0
            .get_or_init(|| {
                let view = WKWebView::initWithFrame_configuration(
                    WKWebView::alloc(main),
                    rect,
                    &WKWebViewConfiguration::new(main),
                );
                MainThreadBound::new(view, main)
            })
            .get(main);
        view.setFrame(rect);
        view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        view.loadHTMLString_baseURL(&NSString::from_str(&html), None);
        MainThreadBound::new(delegate, main)
    });
    tokio::time::timeout(Duration::from_secs(30), result.recv())
        .await
        .map_err(|_| "PDF rendering timed out")?
        .ok_or("PDF rendering cancelled")?
}
