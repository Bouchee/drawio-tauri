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
    url: Option<tauri::Url>,
    output: PathBuf,
    width: u32,
    height: u32,
) -> Result<(), String> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let key = output.clone();
    // SAFETY: all COM calls and callbacks run on the owning WebView2 thread.
    window
        .with_webview(move |host| unsafe {
            let start = || -> windows_core::Result<()> {
                let env = host.environment();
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
                let path = HSTRING::from(key.as_path());
                let completion = tx.clone();
                let print = move |view: ICoreWebView2| -> windows_core::Result<()> {
                    let tx = completion.clone();
                    let finish = PrintToPdfCompletedHandler::create(Box::new(move |status, ok| {
                        let _ = tx.send(status.map_err(|e| e.to_string()).and_then(|_| {
                            if ok {
                                Ok(())
                            } else {
                                Err("WebView2 PDF printing failed".into())
                            }
                        }));
                        Ok(())
                    }));
                    view.cast::<ICoreWebView2_7>()?
                        .PrintToPdf(&path, &settings, &finish)
                };
                let Some(url) = url else {
                    return print(host.controller().CoreWebView2()?);
                };
                let mut parent = Default::default();
                host.controller().ParentWindow(&mut parent)?;
                let done = tx.clone();
                let created = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(
                    move |status, controller| {
                        let load = || -> windows_core::Result<()> {
                            status?;
                            let controller = controller.ok_or_else(windows_core::Error::empty)?;
                            if done.is_closed() {
                                return controller.Close();
                            }
                            PENDING.with(|map| {
                                map.borrow_mut().insert(key.clone(), controller.clone())
                            });
                            controller.SetIsVisible(false)?;
                            let view = controller.CoreWebView2()?;
                            view.Settings()?.SetIsScriptEnabled(false)?;
                            view.Settings()?.SetIsWebMessageEnabled(false)?;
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
                                        print(sender.ok_or_else(windows_core::Error::empty)?)
                                    };
                                    if let Err(e) = render() {
                                        let _ = result.send(Err(e.to_string()));
                                    }
                                    Ok(())
                                },
                            ));
                            let mut token = 0;
                            view.add_NavigationCompleted(&handler, &mut token)?;
                            view.Navigate(&HSTRING::from(url.as_str()))
                        };
                        if let Err(e) = load() {
                            let _ = done.send(Err(e.to_string()));
                        }
                        Ok(())
                    },
                ));
                env.CreateCoreWebView2Controller(parent, &created)
            };
            if let Err(e) = start() {
                let _ = tx.send(Err(e.to_string()));
            }
        })
        .map_err(|e| e.to_string())?;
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
