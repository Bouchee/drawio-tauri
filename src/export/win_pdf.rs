use super::Url;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    cell::RefCell,
    collections::HashMap,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::mpsc;
use webview2_com::{
    CreateCoreWebView2ControllerCompletedHandler, Microsoft::Web::WebView2::Win32::*,
    NavigationCompletedEventHandler, PrintToPdfCompletedHandler,
};
use windows_core::{Interface, HSTRING};

pub fn show_print_ui(controller: ICoreWebView2Controller) -> Result<(), String> {
    // SAFETY: both hosts call this on the controller's UI thread.
    unsafe {
        controller
            .CoreWebView2()
            .and_then(|view| view.cast::<ICoreWebView2_16>())
            .and_then(|view| view.ShowPrintUI(COREWEBVIEW2_PRINT_DIALOG_KIND_SYSTEM))
    }
    .map_err(|error| error.to_string())
}

// The UI thread owns the controller, even between two sheets of one CLI job.
pub struct PdfSession(ICoreWebView2Controller);

impl Drop for PdfSession {
    fn drop(&mut self) {
        // SAFETY: the controller never leaves its WebView2 thread.
        let _ = unsafe { self.0.Close() };
    }
}

struct Pending {
    controller: Option<PdfSession>,
    navigation: Option<i64>,
    _dir: tempfile::TempDir,
}

// Controllers and their files stay on the UI thread until completion or cancellation.
thread_local! {
    static PENDING: RefCell<HashMap<PathBuf, Pending>> = RefCell::new(HashMap::new());
}

pub struct PrintJob {
    pub output: PathBuf,
    dir: tempfile::TempDir,
    url: Url,
    width: u32,
    height: u32,
    tx: mpsc::UnboundedSender<Result<(), String>>,
}

type Completion = mpsc::UnboundedReceiver<Result<(), String>>;

// Bound one navigation and the transient UTF-16 IPC and base64 image buffers.
// Larger jobs split into groups. A single SVG keeps its original size allowance.
pub const MAX_SHEETS: usize = 8;
pub const MAX_SVG_BYTES: usize = 8 * 1024 * 1024;

pub fn prepare(
    svg: String,
    width: u32,
    height: u32,
    transparent: bool,
) -> Result<(PrintJob, Completion), String> {
    prepare_sheets(svg, &[], width, height, transparent)
}

pub fn prepare_sheets(
    svg: String,
    following: &[String],
    width: u32,
    height: u32,
    transparent: bool,
) -> Result<(PrintJob, Completion), String> {
    if !(1..=32768).contains(&width) || !(1..=32768).contains(&height) {
        return Err("Invalid PDF page dimensions".into());
    }
    if !following.is_empty()
        && (following.len() >= MAX_SHEETS
            || svg.len() + following.iter().map(String::len).sum::<usize>() > MAX_SVG_BYTES)
    {
        return Err("PDF sheet group too large".into());
    }
    // NavigateToString has a 2 MB limit. Keep the wrapper local and the SVG inert.
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let source = dir.path().join("page.html");
    let output = dir.path().join("page.pdf");
    let background = if transparent { "transparent" } else { "white" };
    let (layout, open, close) = if following.is_empty() {
        ("", "", "")
    } else {
        // Match the viewport of a single sheet. Percentage-sized containers can round
        // up fractional print areas and change the SVG scale.
        (
            "html,body{overflow:visible}section{position:relative;width:100vw;height:100vh}section+section{break-before:page}",
            "<section>",
            "</section>",
        )
    };
    let mut html = format!(
        r#"<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"><style>@page{{margin:0}}html,body{{margin:0;overflow:hidden;background:{background}}}img{{position:absolute;inset:0;width:100%;height:100%}}{layout}</style>"#,
    );
    for sheet in std::iter::once(&svg).chain(following) {
        html.push_str(open);
        html.push_str(r#"<img src="data:image/svg+xml;base64,"#);
        STANDARD.encode_string(sheet, &mut html);
        html.push_str("\">");
        html.push_str(close);
    }
    std::fs::write(&source, html).map_err(|e| e.to_string())?;
    let url = Url::from_file_path(&source).map_err(|_| "Invalid PDF source path")?;
    let (tx, rx) = mpsc::unbounded_channel();
    Ok((
        PrintJob {
            output,
            dir,
            url,
            width,
            height,
            tx,
        },
        rx,
    ))
}

impl PrintJob {
    pub fn start(self, env: ICoreWebView2Environment, owner: ICoreWebView2Controller) {
        self.start_sheet(env, owner, None);
    }

    pub fn start_sheet(
        self,
        env: ICoreWebView2Environment,
        owner: ICoreWebView2Controller,
        session: Option<PdfSession>,
    ) {
        let Self {
            output: key,
            dir,
            url,
            width,
            height,
            tx,
        } = self;
        if tx.is_closed() {
            return;
        }
        let previous = session.as_ref().map(|s| s.0.clone());
        // Reserve before asynchronous creation. A late controller must never revive a cancelled capture.
        PENDING.with(|map| {
            map.borrow_mut().insert(
                key.clone(),
                Pending {
                    controller: session,
                    navigation: None,
                    _dir: dir,
                },
            )
        });
        // SAFETY: all COM calls and callbacks run on the owning WebView2 thread.
        unsafe {
            let start = || -> windows_core::Result<()> {
                let mut parent = Default::default();
                owner.ParentWindow(&mut parent)?;
                let settings = env
                    .cast::<ICoreWebView2Environment6>()?
                    .CreatePrintSettings()?;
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
                let created = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(
                    move |status, controller| {
                        let load = || -> windows_core::Result<()> {
                            status?;
                            let controller = controller.ok_or_else(windows_core::Error::empty)?;
                            let active = PENDING.with(|map| {
                                let mut pending = map.borrow_mut();
                                if let Some(slot) = pending.get_mut(&key) {
                                    slot.controller
                                        .get_or_insert_with(|| PdfSession(controller.clone()));
                                    true
                                } else {
                                    false
                                }
                            });
                            if !active {
                                return controller.Close();
                            }
                            controller.SetIsVisible(false)?;
                            let view = controller.CoreWebView2()?;
                            view.Settings()?.SetIsScriptEnabled(false)?;
                            view.Settings()?.SetIsWebMessageEnabled(false)?;
                            let registration = key.clone();
                            let result = done.clone();
                            let handler = NavigationCompletedEventHandler::create(Box::new(
                                move |sender, args| {
                                    let render = || -> windows_core::Result<()> {
                                        let mut success = Default::default();
                                        args.ok_or_else(windows_core::Error::empty)?
                                            .IsSuccess(&mut success)?;
                                        if !success.as_bool() {
                                            let _ = result
                                                .send(Err("PDF page navigation failed".into()));
                                            return Ok(());
                                        }
                                        let tx = result.clone();
                                        let finish = PrintToPdfCompletedHandler::create(Box::new(
                                            move |status, ok| {
                                                let _ = tx.send(
                                                    status.map_err(|e| e.to_string()).and_then(
                                                        |_| {
                                                            if ok {
                                                                Ok(())
                                                            } else {
                                                                Err("WebView2 PDF printing failed"
                                                                    .into())
                                                            }
                                                        },
                                                    ),
                                                );
                                                Ok(())
                                            },
                                        ));
                                        sender
                                            .ok_or_else(windows_core::Error::empty)?
                                            .cast::<ICoreWebView2_7>()?
                                            .PrintToPdf(
                                                &HSTRING::from(key.as_path()),
                                                &settings,
                                                &finish,
                                            )
                                    };
                                    if let Err(e) = render() {
                                        let _ = result.send(Err(e.to_string()));
                                    }
                                    Ok(())
                                },
                            ));
                            let mut token = 0;
                            view.add_NavigationCompleted(&handler, &mut token)?;
                            PENDING.with(|map| {
                                if let Some(slot) = map.borrow_mut().get_mut(&registration) {
                                    slot.navigation = Some(token);
                                }
                            });
                            view.Navigate(&HSTRING::from(url.as_str()))
                        };
                        if let Err(e) = load() {
                            let _ = done.send(Err(e.to_string()));
                        }
                        Ok(())
                    },
                ));
                match previous {
                    Some(controller) => created.Invoke(windows_core::HRESULT(0), &controller),
                    None => env.CreateCoreWebView2Controller(parent, &created),
                }
            };
            if let Err(e) = start() {
                let _ = tx.send(Err(e.to_string()));
            }
        }
    }
}

pub async fn wait(mut rx: Completion, output: &Path) -> Result<Vec<u8>, String> {
    tokio::time::timeout(Duration::from_secs(60), rx.recv())
        .await
        .map_err(|_| "WebView2 PDF printing timed out")?
        .ok_or("PDF renderer closed")??;
    let bytes = std::fs::read(output).map_err(|e| e.to_string())?;
    if !bytes.starts_with(b"%PDF-") {
        return Err("WebView2 did not produce a PDF".into());
    }
    Ok(bytes)
}

pub fn finish(output: &Path) -> Option<PdfSession> {
    let pending = PENDING.with(|map| map.borrow_mut().remove(output))?;
    let session = pending.controller?;
    // Never navigate again while the previous sheet's print handler is registered.
    // SAFETY: removal runs on the controller's owning thread.
    unsafe {
        session
            .0
            .CoreWebView2()
            .ok()?
            .remove_NavigationCompleted(pending.navigation?)
            .ok()?;
    }
    Some(session)
}

pub fn close(output: &Path) {
    drop(finish(output));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_page_rejects_invalid_bounds_and_keeps_svg_inert() {
        for (width, height) in [(0, 1), (1, 0), (32769, 1), (1, 32769)] {
            assert!(prepare(String::new(), width, height, false).is_err());
        }
        let (job, _rx) = prepare("<svg/>".into(), 1, 32768, true).unwrap();
        let file = job.url.to_file_path().unwrap();
        let html = std::fs::read_to_string(&file).unwrap();
        assert!(html.contains("data:image/svg+xml;base64,PHN2Zy8+"));
        assert!(html.contains("background:transparent"));
        assert!(!html.contains("<svg/>"));
        drop(job);
        assert!(!file.exists());
    }

    #[test]
    fn grouped_images_are_ordered_inert_and_bounded() {
        let extra = r#"><script>alert(1)</script>"#.to_owned();
        let (job, _) = prepare_sheets(
            "<svg/>".into(),
            std::slice::from_ref(&extra),
            800,
            600,
            false,
        )
        .unwrap();
        let html = std::fs::read_to_string(job.url.to_file_path().unwrap()).unwrap();
        assert_eq!(html.matches("data:image/svg+xml;base64,").count(), 2);
        assert!(html.find("PHN2Zy8+").unwrap() < html.find(&STANDARD.encode(&extra)).unwrap());
        assert!(!html.contains("<script>"));
        assert!(html.contains("default-src 'none'") && html.contains("break-before:page"));
        let many = vec![extra; MAX_SHEETS];
        assert!(prepare_sheets("<svg/>".into(), &many, 1, 1, false).is_err());
        assert!(prepare_sheets("x".repeat(MAX_SVG_BYTES), &many[..1], 1, 1, true).is_err());
    }
}
