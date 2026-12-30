//! One event loop owns all editors. A retired window key is never reused.
use self::ipc::{Message, Proxy};
use crate::{diagnostic, files::Files, open_view, shared_command, Result};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tao::{
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopWindowTarget},
    platform::run_return::EventLoopExtRunReturn,
    window::{Window, WindowBuilder},
};
use tokio::runtime::Runtime;
use url::Url;
use wry::WebView;

#[cfg(target_os = "macos")]
use crate::export::mac_print;
#[cfg(target_os = "macos")]
mod clipboard;
pub(crate) mod ipc;
mod links;

struct Editor {
    #[cfg(target_os = "macos")]
    _wheel: crate::pointer::Wheel,
    capture: Option<crate::PendingCapture>,
    // Drop the WebView before its parent.
    view: WebView,
    window: Window,
    files: Files,
    #[cfg(target_os = "macos")]
    menu: crate::menu::State,
    #[cfg(windows)]
    image_token: Option<std::num::NonZeroU32>,
    deadline: Option<Instant>,
    dialog: Option<u64>,
    last_id: u64,
}

pub(crate) fn window_focused(window: &Window) -> bool {
    #[cfg(target_os = "macos")]
    {
        window.is_focused()
    }
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowExtWindows;
        // WebView2 can hold keyboard focus in a child HWND while Tao reports false.
        // SAFETY: only compare the foreground handle with the live parent window.
        unsafe {
            windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() as isize
                == window.hwnd()
        }
    }
}

fn external_url(args: &Value) -> std::result::Result<Url, String> {
    args["url"]
        .as_str()
        .filter(|raw| !raw.contains(char::is_control))
        .and_then(|raw| Url::parse(raw).ok())
        .filter(|url| links::allowed(url) && url.host_str() != Some("tauri.localhost"))
        .ok_or_else(|| "mx:invalidPublicUrl".into())
}

#[test]
fn external_link_requires_a_public_target() {
    for raw in [
        "relative/page",
        "#page",
        "http://tauri.localhost/index.html",
        "https://user@host",
        "file:///tmp/test",
        "http://example.org\n",
    ] {
        assert_eq!(
            external_url(&json!({"url":raw})).unwrap_err(),
            "mx:invalidPublicUrl"
        );
    }
    assert_eq!(
        external_url(&json!({"url":"HTTP://LOCALHOST:80/a b"}))
            .unwrap()
            .as_str(),
        "http://localhost/a%20b"
    );
}

#[cfg(target_os = "macos")]
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct PrintRequest {
    data: String,
    paper: (mac_print::PaperSize, bool),
}

#[cfg(target_os = "macos")]
fn print_request(
    args: Value,
) -> std::result::Result<(Vec<u8>, (mac_print::PaperSize, bool)), String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let request: PrintRequest = serde_json::from_value(args).map_err(|e| e.to_string())?;
    let bytes = STANDARD.decode(request.data).map_err(|_| "Invalid PDF")?;
    if !bytes.starts_with(b"%PDF-") {
        return Err("Invalid PDF".into());
    }
    Ok((bytes, request.paper))
}

#[cfg(windows)]
fn print_request(args: Value) -> std::result::Result<(), String> {
    args.is_null()
        .then_some(())
        .ok_or_else(|| "Unexpected print arguments".into())
}

#[test]
fn reject_invalid_print_payloads() {
    assert!(print_request(json!({"path":"sample.pdf"})).is_err());
    assert!(
        print_request(json!({"data":"AA==","paper":[{"width":200000,"height":300000},false]}))
            .is_err()
    );
    assert!(print_request(json!({"data":"JVBERi0="})).is_err());
}

impl Editor {
    #[cfg(target_os = "macos")]
    fn owner(&self) -> &objc2_app_kit::NSWindow {
        use tao::platform::macos::WindowExtMacOS;
        // SAFETY: Tao owns this live NSWindow. Editor only accesses it on the event loop.
        unsafe { &*self.window.ns_window().cast() }
    }

    // Print APIs return as soon as they show the panel. Its owner stays modal until dismissal.
    fn has_dialog(&self) -> bool {
        if self.dialog.is_some() {
            return true;
        }
        #[cfg(target_os = "macos")]
        {
            self.owner().attachedSheet().is_some()
        }
        #[cfg(windows)]
        {
            use tao::platform::windows::WindowExtWindows;
            use windows_sys::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
            // SAFETY: the HWND belongs to this live window on the current UI thread.
            unsafe { IsWindowEnabled(self.window.hwnd() as _) == 0 }
        }
    }

    fn print_preview(&self, args: Value) -> std::result::Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            let (bytes, paper) = print_request(args)?;
            mac_print::show(self.owner(), &bytes, paper)
        }
        #[cfg(windows)]
        {
            use wry::WebViewExtWindows;
            print_request(args)?;
            crate::windows::show_print_ui(self.view.controller())
        }
    }

    fn reply(&self, id: u64, result: std::result::Result<Value, String>) -> Result<()> {
        let message = match result {
            Ok(value) => json!({"id":id,"result":value}),
            Err(error) => json!({"id":id,"error":error}),
        };
        Ok(ipc::send(&self.view, message, None)?)
    }

    fn request_close(&self) -> Result<()> {
        diagnostic("native window close requested");
        if self.window.is_minimized() {
            self.window.set_minimized(false);
        }
        self.window.set_focus();
        Ok(ipc::send(
            &self.view,
            json!({"event":"close-requested"}),
            None,
        )?)
    }
}

#[derive(Clone)]
struct Live {
    proxy: Proxy,
    focus: Arc<Mutex<Vec<usize>>>,
}

#[cfg(target_os = "macos")]
fn generated_diagram(name: &str) -> bool {
    name.strip_prefix("diagram-")
        .and_then(|s| s.strip_suffix(".drawio").or_else(|| s.strip_suffix(".mmd")))
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric()))
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn only_forward_generated_diagrams() {
    for name in ["diagram-abC901.drawio", "diagram-123.mmd"] {
        assert!(generated_diagram(name));
    }
    for name in [
        "diagram-.drawio",
        "diagram-../other.drawio",
        "/tmp/diagram-a.mmd",
        "diagram-a.js",
    ] {
        assert!(!generated_diagram(name));
    }
}

impl crate::live::Host for Live {
    #[cfg(target_os = "macos")]
    fn open_diagram(&self, name: &str) -> std::result::Result<(), &'static str> {
        if !generated_diagram(name) {
            return Err("Invalid diagram name");
        }
        let path = std::env::home_dir()
            .ok_or("Missing home directory")?
            .join("Drawio MCP")
            .join(name);
        if !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
            return Err("Missing diagram");
        }
        self.proxy
            .send_event((0, Message::Open(vec![path])))
            .map_err(|_| "Editor closed")
    }

    fn dispatch(
        &self,
        script: String,
        write: bool,
        reply: crate::live::Reply,
    ) -> std::result::Result<(), String> {
        // Bind to the same window even if another editor gains focus before delivery.
        let key = self
            .focus
            .lock()
            .unwrap()
            .last()
            .copied()
            .ok_or("Focus an editor window first")?;
        self.proxy
            .send_event((key, Message::Live(script, write, reply)))
            .map_err(|_| "Editor closed".into())
    }
}

struct Desktop<'a> {
    focus: Arc<Mutex<Vec<usize>>>,
    root: &'a Path,
    runtime: &'a Runtime,
    proxy: Proxy,
    windows: BTreeMap<usize, Editor>,
    next_key: usize,
    quitting: Option<usize>,
}

type Target = EventLoopWindowTarget<(usize, Message)>;

impl Desktop<'_> {
    fn open(&mut self, target: &Target, files: Files) -> Result<()> {
        let key = self.next_key;
        self.next_key += 1;
        let window = WindowBuilder::new()
            .with_title("draw.io")
            .with_inner_size(tao::dpi::LogicalSize::new(1200, 800))
            .build(target)?;
        let view = open_view(
            &window,
            self.root,
            None,
            files.has_pending_file(),
            key,
            &self.proxy,
        )?;
        #[cfg(windows)]
        {
            use tao::platform::windows::WindowExtWindows;
            use wry::WebViewExtWindows;
            // A switch between WebView2 children need not focus the Tao parent.
            let focus = Arc::clone(&self.focus);
            let hwnd = window.hwnd();
            let handler = webview2_com::FocusChangedEventHandler::create(Box::new(move |_, _| {
                // SAFETY: compare handles only. The controller owns this callback.
                if unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }
                    as isize
                    == hwnd
                {
                    Desktop::focused(&focus, key);
                }
                Ok(())
            }));
            // SAFETY: register on the controller's UI thread for its lifetime.
            unsafe { view.controller().add_GotFocus(&handler, &mut 0)? };
            crate::windows::install_image_menu(&view, self.root, self.proxy.clone(), key);
        }
        self.windows.insert(
            key,
            Editor {
                #[cfg(target_os = "macos")]
                _wheel: crate::pointer::Wheel::new(&view)?,
                view,
                window,
                files,
                #[cfg(target_os = "macos")]
                menu: Default::default(),
                #[cfg(windows)]
                image_token: None,
                deadline: Some(Instant::now() + Duration::from_secs(30)),
                dialog: None,
                capture: None,
                last_id: 0,
            },
        );
        diagnostic(format_args!("native window visible {key}"));
        Ok(())
    }

    fn focused(focus: &Mutex<Vec<usize>>, key: usize) {
        let mut order = focus.lock().unwrap();
        order.retain(|&old| old != key);
        order.push(key);
    }

    fn remove(&mut self, key: usize) {
        self.focus.lock().unwrap().retain(|&old| old != key);
        self.windows.remove(&key);
    }

    // Prompt only one window at a time. A cancellation or failed save stops the sequence.
    fn quit(&mut self, first: usize) -> Result<()> {
        if self.quitting.is_none() {
            let editor = &self.windows[&first];
            if editor.deadline.is_none() && !editor.has_dialog() {
                editor.request_close()?;
                self.quitting = Some(first);
            }
        }
        Ok(())
    }

    fn close(&mut self, key: usize) -> Result<()> {
        self.remove(key);
        diagnostic(format_args!("native window closed {key}"));
        if self.quitting == Some(key) {
            self.quitting = None;
            if let Some(&next) = self.windows.keys().next() {
                self.quit(next)?;
            }
        }
        Ok(())
    }

    fn message(&mut self, target: &Target, key: usize, message: Message) -> Result<()> {
        let Some(editor) = self.windows.get_mut(&key) else {
            return Ok(());
        };
        let body = match message {
            Message::Pdf(id, result) if editor.capture.as_ref().map(|job| job.id) == Some(id) => {
                editor.capture = None;
                return editor.reply(id, result.map(Value::String));
            }
            Message::Live(script, write, reply) => {
                if editor.deadline.is_some() {
                    let _ = reply.send(Err("Editor not ready"));
                } else if self.focus.lock().unwrap().last() != Some(&key) {
                    let _ = reply.send(Err("Focused editor changed. Read the target again."));
                } else if write
                    && (self.quitting.is_some() || editor.has_dialog() || editor.capture.is_some())
                {
                    let _ = reply.send(Err("Editor busy or read-only"));
                } else if let Err(e) =
                    editor
                        .view
                        .evaluate_script_with_callback(&script, move |value| {
                            let _ = reply.send(Ok(value));
                        })
                {
                    eprintln!("Live MCP request failed: {e}");
                }
                return Ok(());
            }
            Message::Closed => return Err("Web content process terminated".into()),
            // Recheck the owner and pending request before handing anything to the OS.
            Message::ConfirmedLink(id, url) if editor.dialog == Some(id) => {
                let proxy = self.proxy.clone();
                self.runtime.spawn_blocking(move || {
                    let result = links::open(&url).map_err(|_| "mx:cannotOpenFile".to_owned());
                    let _ = proxy.send_event((key, Message::LinkFinished(id, result)));
                });
                return Ok(());
            }
            Message::LinkFinished(id, result) if editor.dialog == Some(id) => {
                editor.dialog = None;
                return editor.reply(id, result.map(|_| Value::Null));
            }
            Message::Picked(id, purpose, path) if editor.dialog == Some(id) => {
                editor.dialog = None;
                let result = editor.files.finish_pick(path, purpose);
                return editor.reply(id, result);
            }
            #[cfg(target_os = "macos")]
            Message::Menu(command) => {
                if editor.has_dialog()
                    || !editor.window.is_focused()
                    || !editor.menu.accepts(&command)
                {
                    return Ok(());
                }
                let result = match command.as_str() {
                    "quit" => self.quit(key),
                    "close" if self.quitting.is_some() => return Ok(()),
                    "close" => editor.request_close(),
                    _ => editor
                        .view
                        .evaluate_script(&format!("window.desktopMenu?.({})", json!(command)))
                        .map_err(Into::into),
                };
                if let Err(e) = result {
                    eprintln!("Menu dispatch failed: {e}");
                }
                return Ok(());
            }
            #[cfg(windows)]
            Message::SaveImage => {
                // A delayed script must not act on a newly opened context menu.
                let Some(token) = editor.image_token.take() else {
                    return Ok(());
                };
                if !editor.has_dialog()
                    && editor.deadline.is_none()
                    && window_focused(&editor.window)
                {
                    if let Err(error) = editor
                        .view
                        .evaluate_script(&format!("window.desktopImageMenu?.({token},0)"))
                    {
                        eprintln!("Image menu: {error}");
                    }
                }
                return Ok(());
            }
            Message::Request(body) => body,
            _ => return Ok(()),
        };
        let Some((id, mut request)) = ipc::editor_request(&body, &mut editor.last_id)? else {
            return Ok(());
        };
        let args = request["args"].take();
        let result = match request["command"].as_str() {
            Some("ready") => {
                if editor.deadline.take().is_some() {
                    // The window may have gained focus before its listener was attached.
                    if window_focused(&editor.window) {
                        Self::focused(&self.focus, key);
                    }
                    diagnostic(format_args!("native window ready {key}"));
                }
                let data = editor.files.ready();
                #[cfg(windows)]
                let data = crate::with_pdf_batch(data);
                #[cfg(target_os = "macos")]
                let data = {
                    let mut data = data;
                    data["pdfSeries"] = serde_json::json!({
                        "sheets": crate::macos::MAX_SHEETS, "bytes": crate::macos::MAX_SVG_BYTES,
                        "series": true, "tiles": true
                    });
                    data
                };
                Ok(data)
            }
            Some("set_title") => match args["title"].as_str() {
                Some(title) if !title.contains('\0') => {
                    editor.window.set_title(title);
                    Ok(Value::Null)
                }
                _ => Err("Invalid title".into()),
            },
            #[cfg(target_os = "macos")]
            Some("update_menu") => editor.menu.update(key, args, editor.window.is_focused()),
            Some("editor_fullscreen") => match args["toggle"].as_bool() {
                Some(toggle) => {
                    let active = editor.window.fullscreen().is_some();
                    if toggle {
                        editor.window.set_fullscreen(
                            (!active).then_some(tao::window::Fullscreen::Borderless(None)),
                        );
                    }
                    Ok(Value::Bool(active ^ toggle))
                }
                None => Err("Invalid fullscreen request".into()),
            },
            Some("interface_zoom") => match args["scale"].as_f64() {
                Some(scale) if (0.25..=5.0).contains(&scale) => editor
                    .view
                    .zoom(scale)
                    .map(|_| Value::Null)
                    .map_err(|e| e.to_string()),
                _ => Err("Invalid interface zoom".into()),
            },
            cmd if editor.deadline.is_some() => shared_command(cmd.unwrap_or_default(), &args),
            Some("capture_pdf") if args.get("jobId").is_some() => Err("Expired job".into()),
            Some("capture_pdf") if editor.capture.is_some() => {
                Err("PDF capture in progress".into())
            }
            Some("capture_pdf") => {
                let page: crate::Capture = match serde_json::from_value(args) {
                    Ok(page) => page,
                    Err(error) => return editor.reply(id, Err(error.to_string())),
                };
                let _guard = self.runtime.enter();
                match page.start(&editor.view, key, id, self.proxy.clone()) {
                    Ok(capture) => {
                        editor.capture = Some(capture);
                        return Ok(());
                    }
                    Err(error) => Err(error),
                }
            }
            #[cfg(target_os = "macos")]
            Some("image_menu") => crate::pointer::image_menu(&editor.view, args),
            #[cfg(windows)]
            Some("image_menu") => {
                editor.image_token = None;
                serde_json::from_value(args["token"].clone())
                    .map(|token| {
                        editor.image_token = token;
                        Value::Null
                    })
                    .map_err(|_| "Invalid image menu".to_string())
            }
            #[cfg(target_os = "macos")]
            Some("copy_png") => {
                use base64::{engine::general_purpose::STANDARD, Engine};
                if editor.has_dialog() || (!editor.window.is_focused() && !clipboard::private()) {
                    Err("mx:busy".into())
                } else {
                    args["data"]
                        .as_str()
                        .ok_or_else(|| "Invalid PNG".to_owned())
                        .and_then(clipboard::copy_png)
                        .map(|bytes| Value::String(STANDARD.encode(bytes)))
                }
            }
            Some(
                "pick" | "open_external" | "print_preview" | "close_editor" | "quit_editors"
                | "new_window",
            ) if editor.has_dialog() => Err("mx:busy".into()),
            Some("print_preview") => {
                if self.quitting.is_some()
                    || !window_focused(&editor.window)
                    || editor.capture.is_some()
                {
                    Err("mx:busy".into())
                } else {
                    editor.print_preview(args).map(|_| Value::Null)
                }
            }
            Some("open_external") => {
                let url = match external_url(&args) {
                    Ok(url) => url,
                    Err(error) => return editor.reply(id, Err(error)),
                };
                if self.quitting.is_some() || !window_focused(&editor.window) {
                    return editor.reply(id, Err("mx:busy".into()));
                }
                let language = args["language"].as_str().unwrap_or_default();
                let title = match links::prompt_title(language, "openLink", |path| {
                    std::fs::read_to_string(self.root.join(path)).ok()
                }) {
                    Ok(title) => title,
                    Err(error) => return editor.reply(id, Err(error)),
                };
                editor.dialog = Some(id);
                let answer = rfd::AsyncMessageDialog::new()
                    .set_parent(&editor.window)
                    .set_title(title)
                    .set_description(url.as_str())
                    .set_buttons(rfd::MessageButtons::OkCancel)
                    .show();
                let proxy = self.proxy.clone();
                self.runtime.spawn(async move {
                    let message = if answer.await == rfd::MessageDialogResult::Ok {
                        Message::ConfirmedLink(id, url)
                    } else {
                        Message::LinkFinished(id, Ok(()))
                    };
                    let _ = proxy.send_event((key, message));
                });
                return Ok(());
            }
            Some("pick") => match editor.files.pick(
                args,
                &editor.window,
                self.proxy.clone(),
                (key, id),
                self.runtime,
            ) {
                Ok(()) => {
                    editor.dialog = Some(id);
                    return Ok(());
                }
                Err(e) => Err(e),
            },
            Some("new_window") => {
                let result = serde_json::from_value(args["copy"].clone())
                    .map_err(|e| e.to_string())
                    .and_then(|copy| Files::copy(copy).map_err(|e| e.to_string()))
                    .and_then(|files| self.open(target, files).map_err(|e| e.to_string()));
                return self.windows[&key].reply(id, result.map(|_| Value::Null));
            }
            Some("quit_editors") => {
                editor.reply(id, Ok(Value::Null))?;
                return self.quit(key);
            }
            Some("cancel_close") => {
                if self.quitting == Some(key) {
                    self.quitting = None;
                }
                Ok(Value::Null)
            }
            Some("close_editor") => {
                editor.reply(id, Ok(Value::Null))?;
                return self.close(key);
            }
            cmd => editor.files.command(cmd.unwrap_or_default(), args),
        };
        editor.reply(id, result)
    }
}

// Finder can deliver the same launch paths before Tao's first MainEventsCleared.
fn enqueue(pending: &mut Vec<Option<PathBuf>>, startup: &mut Vec<PathBuf>, path: PathBuf) {
    if let Some(pos) = startup.iter().position(|p| p == &path) {
        startup.remove(pos);
    } else {
        pending.push(Some(path));
    }
}

pub fn run(root: &Path, paths: Vec<PathBuf>) -> Result<ExitCode> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()?;
    let mut events = EventLoopBuilder::with_user_event().build();
    let proxy = events.create_proxy();
    #[cfg(windows)]
    let Some(_server) = crate::instance::listen(root, &paths, proxy.clone(), &runtime)?
    else {
        return Ok(ExitCode::SUCCESS);
    };
    #[cfg(target_os = "macos")]
    {
        intercept_quit(proxy.clone())?;
        crate::menu::listen(proxy.clone());
        crate::pointer::install();
    }
    let focus = Arc::default();
    let _listener = crate::live::start(Live {
        proxy: proxy.clone(),
        focus: Arc::clone(&focus),
    })
    .map_err(|e| eprintln!("Live MCP disabled: {e}"))
    .ok();
    let mut desktop = Desktop {
        focus,
        root,
        runtime: &runtime,
        proxy,
        windows: BTreeMap::new(),
        next_key: 1,
        quitting: None,
    };
    let mut pending: Vec<_> = paths.iter().cloned().map(Some).collect();
    let mut startup = paths;
    let mut recovery = Some(Files::recover()?);
    let mut status = ExitCode::SUCCESS;
    events.run_return(|event, target, flow| {
        let mut error = None;
        match event {
            Event::Opened { urls } => {
                for path in urls.into_iter().filter_map(|url| url.to_file_path().ok()) {
                    enqueue(&mut pending, &mut startup, path);
                }
            }
            Event::Reopen {
                has_visible_windows: false,
                ..
            } => {
                if let Some(editor) = desktop.windows.values().next_back() {
                    editor.window.set_minimized(false);
                    editor.window.set_focus();
                }
            }
            Event::UserEvent((_, Message::Open(paths))) => {
                if paths.is_empty() {
                    pending.push(None)
                }
                pending.extend(paths.into_iter().map(Some));
            }
            #[cfg(target_os = "macos")]
            Event::UserEvent((_, Message::Quit)) => {
                if let Some((&key, _)) = desktop
                    .windows
                    .iter()
                    .max_by_key(|(_, e)| e.window.is_focused())
                {
                    if let Err(e) = desktop.quit(key) {
                        eprintln!("{e}")
                    }
                }
            }
            Event::UserEvent((key, message)) => {
                if let Err(e) = desktop.message(target, key, message) {
                    error = Some((key, e));
                }
            }
            Event::WindowEvent {
                window_id, event, ..
            } => {
                if let Some((&key, editor)) = desktop
                    .windows
                    .iter_mut()
                    .find(|(_, w)| w.window.id() == window_id)
                {
                    match event {
                        WindowEvent::Focused(true) if window_focused(&editor.window) => {
                            #[cfg(target_os = "macos")]
                            if let Err(e) = editor.menu.focus() {
                                eprintln!("Menu activation failed: {e}");
                            }
                            Desktop::focused(&desktop.focus, key);
                        }
                        WindowEvent::CloseRequested
                            if !editor.has_dialog() && desktop.quitting.is_none() =>
                        {
                            if editor.deadline.is_some() {
                                desktop.remove(key);
                            } else if let Err(e) = editor.request_close() {
                                eprintln!("{e}")
                            }
                        }
                        WindowEvent::Resized(size) => diagnostic(format_args!(
                            "native window resized {}x{}",
                            size.width, size.height
                        )),
                        _ => {}
                    }
                }
            }
            Event::MainEventsCleared => {
                if !desktop.windows.values().any(Editor::has_dialog) && desktop.quitting.is_none() {
                    let mut recovered = recovery.take().unwrap_or_default();
                    if !startup.is_empty() {
                        startup.clear();
                    }
                    if pending.is_empty() && recovered.is_empty() && desktop.next_key == 1 {
                        pending.push(None);
                    }
                    for files in pending
                        .drain(..)
                        .map(Files::new)
                        .chain(recovered.drain(..).map(Ok))
                    {
                        if let Err(e) = files.and_then(|files| desktop.open(target, files)) {
                            eprintln!("{e}");
                            status = ExitCode::FAILURE;
                        }
                    }
                }
                let now = Instant::now();
                if let Some((&key, _)) = desktop
                    .windows
                    .iter()
                    .find(|(_, w)| w.deadline.is_some_and(|t| now >= t))
                {
                    error = Some((key, "Editor startup timed out".into()));
                }
            }
            _ => {}
        }
        if let Some((key, e)) = error {
            eprintln!("{e}");
            status = ExitCode::FAILURE;
            desktop.remove(key);
            desktop.quitting = None;
        }
        *flow = if recovery.is_none() && desktop.windows.is_empty() && pending.is_empty() {
            ControlFlow::Exit
        } else {
            desktop
                .windows
                .values()
                .filter_map(|e| e.deadline)
                .min()
                .map_or(ControlFlow::Wait, ControlFlow::WaitUntil)
        };
    });
    drop(desktop);
    runtime.shutdown_background();
    Ok(status)
}

#[cfg(target_os = "macos")]
fn intercept_quit(proxy: Proxy) -> Result<()> {
    use objc2::{
        ffi,
        runtime::{AnyObject, Imp, Sel},
        sel, MainThreadMarker,
    };
    use objc2_app_kit::NSApplication;
    use std::cell::OnceCell;
    thread_local! {
        static PROXY: OnceCell<Proxy> = const { OnceCell::new() };
    }
    extern "C-unwind" fn should_terminate(_: &AnyObject, _: Sel, _: &NSApplication) -> usize {
        PROXY.with(|holder| {
            if let Some(proxy) = holder.get() {
                let _ = proxy.send_event((0, Message::Quit));
            }
        });
        0 // NSTerminateCancel: leave the event loop alive until every page agrees.
    }
    let app =
        NSApplication::sharedApplication(MainThreadMarker::new().ok_or("Expected main thread")?);
    let delegate = app.delegate().ok_or("Missing Tao delegate")?;
    let object: &AnyObject = delegate.as_ref();
    type Reply = extern "C-unwind" fn(&AnyObject, Sel, &NSApplication) -> usize;
    // SAFETY: Add only the optional delegate callback absent from Tao. NSApplicationTerminateReply
    // is NSUInteger; AppKit invokes this on the main thread. Never replace an existing method.
    let added = unsafe {
        ffi::class_addMethod(
            std::ptr::from_ref(object.class()).cast_mut(),
            sel!(applicationShouldTerminate:),
            std::mem::transmute::<Reply, Imp>(should_terminate),
            c"Q@:@".as_ptr(),
        )
    };
    if !added.as_bool() {
        return Err("Cannot install editor quit handler".into());
    }
    PROXY.with(|holder| {
        let _ = holder.set(proxy);
    });
    app.setDelegate(Some(&delegate));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_the_startup_delivery_is_deduplicated() {
        let path = PathBuf::from("项目 甲.drawio");
        let mut startup = vec![path.clone()];
        let mut pending = vec![Some(path.clone())];
        enqueue(&mut pending, &mut startup, path.clone());
        assert_eq!(pending.len(), 1);
        enqueue(&mut pending, &mut startup, path);
        assert_eq!(pending.len(), 2);
    }
}
