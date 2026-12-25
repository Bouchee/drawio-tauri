use crate::cli::Args;
#[cfg(target_os = "macos")]
use objc2_app_kit::NSWindow;
#[cfg(target_os = "macos")]
use objc2_foundation::NSLocale;
use std::process::Command;
use tauri::{Manager, Url, WebviewWindow, WebviewWindowBuilder};

pub struct Launch {
    pub settings: crate::company::Policy,
    zoom: Option<f64>,
    transform: String,
    inputs: usize,
}

impl Launch {
    pub fn from_args(args: &Args, app: &tauri::AppHandle) -> Self {
        Self {
            settings: crate::company::load(&crate::drafts(app).with_file_name("desktop-policy.json")),
            zoom: args.zoom,
            transform:
                serde_json::json!({"normalize":args.options.normalize,"layout":args.options.layout,"mermaidImage":args.options.mermaid_image})
                    .to_string(),
            inputs: args.inputs.len(),
        }
    }
}

// WebKit reports pixel deltas for both devices. Forward AppKit's precision
// flag on device/window changes and at gesture start after a page reload.
#[cfg(target_os = "macos")]
pub fn install_wheel_monitor(app: tauri::AppHandle) {
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventPhase};
    use std::{cell::Cell, ptr::NonNull};

    let last = Cell::new(None);
    let monitor = block2::RcBlock::new(move |event: NonNull<NSEvent>| {
        // AppKit passes a live event for the duration of this local callback.
        let wheel = unsafe { event.as_ref() };
        let key = (wheel.windowNumber(), wheel.hasPreciseScrollingDeltas());
        if last.get() != Some(key) || wheel.phase().contains(NSEventPhase::Began) {
            for window in app.webview_windows().values() {
                if let Ok(ptr) = window.ns_window() {
                    let native = unsafe { &*ptr.cast::<NSWindow>() };
                    if native.windowNumber() == key.0 {
                        if window
                            .eval(format!("window.desktopPrecise={}", key.1))
                            .is_ok()
                        {
                            last.set(Some(key));
                        }
                        break;
                    }
                }
            }
        }
        event.as_ptr()
    });
    // The monitor lives for the editor application's lifetime and forwards every event.
    unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::ScrollWheel, &monitor)
    };
}

pub fn build(
    app: &tauri::AppHandle,
    config: &tauri::utils::config::WindowConfig,
    n: usize,
    new_diagram: bool,
) -> tauri::Result<()> {
    let launch = app.state::<Launch>();
    let mut builder = WebviewWindowBuilder::from_config(app, config)?
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
    builder = builder.initialization_script(format!(
        "window.desktopPolicy={};window.editorPolicy=JSON.parse({});",
        launch.settings.desktop,
        serde_json::Value::String(launch.settings.editor.to_string())
    ));
    #[cfg(target_os = "macos")]
    if let Some(language) = NSLocale::preferredLanguages().firstObject() {
        let locale = serde_json::Value::String(language.to_string());
        builder = builder.initialization_script(format!("window.desktopLocale={locale};"));
    }
    if n < launch.inputs {
        builder =
            builder.initialization_script(format!("window.launchTransform={};", launch.transform));
    }
    if let Some(zoom) = launch.zoom {
        builder = builder.initialization_script(format!("window.initialInterfaceZoom={zoom};"));
    }
    let window = builder.visible(false).build()?;
    if let Err(e) = crate::placement::restore(&window, new_diagram) {
        eprintln!("Window restore: {e}");
    }
    #[cfg(windows)]
    crate::windows_image_menu::install(&window)?;
    window.show()?;
    if let Some(zoom) = launch.zoom {
        if let Err(err) = window.set_zoom(zoom) {
            eprintln!("Interface zoom: {err}");
        }
    }
    Ok(())
}

#[cfg(windows)]
fn shell_open(target: &str) -> Result<(), String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let value: Vec<_> = target.encode_utf16().chain([0]).collect();
    // SAFETY: value remains NUL-terminated and alive until ShellExecuteW returns.
    let status = unsafe {
        ShellExecuteW(
            null_mut(),
            null(),
            value.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if status as usize <= 32 {
        return Err(format!("ShellExecuteW: {}", status as usize));
    }
    Ok(())
}

fn allowed(url: &Url) -> bool {
    matches!(url.scheme(), "https" | "http" | "mailto")
        && url.username().is_empty()
        && url.password().is_none()
}

// The renderer selects a locale, never the wording of a native confirmation.
fn prompt_title(window: &WebviewWindow, language: &str, key: &str) -> Result<String, String> {
    let resources = window.app_handle().asset_resolver();
    let lookup = |path| {
        let file = resources.get(path)?;
        std::str::from_utf8(file.bytes())
            .ok()?
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once('=')?;
                (name == key && !value.is_empty()).then(|| value.to_owned())
            })
    };
    let locale = language.to_ascii_lowercase();
    let valid = !locale.is_empty() && locale.bytes().all(|b| b.is_ascii_lowercase() || b == b'-');
    if valid && locale != "en" {
        if let Some(text) = lookup(format!("resources/dia_{locale}.txt")) {
            return Ok(text);
        }
    }
    lookup("resources/dia.txt".into()).ok_or_else(|| "mx:cannotLoad".into())
}

#[tauri::command]
pub async fn open_external(
    window: WebviewWindow,
    url: Url,
    language: String,
) -> Result<(), String> {
    if !allowed(&url) {
        return Err("mx:invalidPublicUrl".into());
    }
    let choice = rfd::AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title(prompt_title(&window, &language, "openLink")?)
        .set_description(url.as_str())
        .set_buttons(rfd::MessageButtons::OkCancel)
        .show()
        .await;
    if choice == rfd::MessageDialogResult::Ok {
        #[cfg(windows)]
        shell_open(url.as_str())?;
        #[cfg(target_os = "macos")]
        Command::new("/usr/bin/open")
            .arg(url.as_str())
            .status()
            .map_err(|e| e.to_string())?
            .success()
            .then_some(())
            .ok_or("mx:cannotOpenFile")?;
    }
    Ok(())
}

#[test]
fn link_policy() {
    for (value, ok) in [
        ("https://example.org", true),
        ("mailto:test@example.org", true),
        ("https://user@host", false),
        ("file:///tmp/example", false),
        ("javascript:alert(1)", false),
    ] {
        assert_eq!(allowed(&Url::parse(value).unwrap()), ok);
    }
}

#[tauri::command]
pub fn interface_zoom(window: WebviewWindow, scale: f64) -> Result<(), String> {
    if !(0.25..=5.0).contains(&scale) {
        return Err("Invalid interface zoom".into());
    }
    window.set_zoom(scale).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn editor_fullscreen(window: WebviewWindow, toggle: bool) -> Result<bool, String> {
    let active = window.is_fullscreen().map_err(|e| e.to_string())?;
    if toggle {
        window.set_fullscreen(!active).map_err(|e| e.to_string())?;
    }
    Ok(active ^ toggle)
}

#[tauri::command]
pub fn developer_tools(window: WebviewWindow) {
    window.open_devtools();
}

#[tauri::command]
pub fn quit_editors(app: tauri::AppHandle) {
    app.exit(0);
}

fn download(url: &Url) -> Result<Vec<u8>, String> {
    if !allowed(url) || !matches!(url.scheme(), "http" | "https") {
        return Err("mx:invalidDiagUrl".into());
    }
    #[cfg(windows)]
    let mut curl = {
        use std::os::windows::process::CommandExt;
        let root = std::env::var_os("SystemRoot").ok_or("Missing SystemRoot")?;
        let mut command = Command::new(std::path::PathBuf::from(root).join("System32/curl.exe"));
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        command
    };
    #[cfg(target_os = "macos")]
    let mut curl = Command::new("/usr/bin/curl");
    let output = curl
        .args([
            "-q",
            "--fail",
            "--silent",
            "--show-error",
            "--location",
            "--globoff",
            "--proto",
            "=https,http",
            "--max-redirs",
            "5",
            "--max-time",
            "45",
            "--max-filesize",
            "67108864",
            "--url",
            url.as_str(),
        ])
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }
    Ok(output.stdout)
}

#[tauri::command]
pub async fn download_diagram(
    window: WebviewWindow,
    language: String,
    url: Url,
) -> Result<tauri::ipc::Response, String> {
    if !allowed(&url) || !matches!(url.scheme(), "http" | "https") {
        return Err("mx:invalidDiagUrl".into());
    }
    let choice = rfd::AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title(prompt_title(&window, &language, "download")?)
        .set_description(url.as_str())
        .set_buttons(rfd::MessageButtons::OkCancel)
        .show()
        .await;
    if choice != rfd::MessageDialogResult::Ok {
        return Err("AbortError".into());
    }
    tauri::async_runtime::spawn_blocking(move || download(&url).map(tauri::ipc::Response::new))
        .await
        .map_err(|e| e.to_string())?
}

#[test]
fn download_only_http_documents() {
    use std::io::{Read, Write};
    for invalid in [
        "file:///tmp/ignored",
        "mailto:test@example.com",
        "https://user@host/",
    ] {
        assert!(download(&Url::parse(invalid).unwrap()).is_err());
    }
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = Url::parse(&format!(
        "http://{}/sample.drawio",
        server.local_addr().unwrap()
    ))
    .unwrap();
    std::thread::spawn(move || {
        let (mut conn, _) = server.accept().unwrap();
        let mut request = [0; 1024];
        assert!(conn.read(&mut request).unwrap() > 0);
        conn.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n<mxfile/>")
            .unwrap();
    });
    assert_eq!(download(&url).unwrap(), b"<mxfile/>");
}
