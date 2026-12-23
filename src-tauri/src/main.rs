#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
mod cli;
mod dialogs;
mod document;
mod live;
mod live_ipc;
mod placement;
use clap::Parser;
mod company;
mod draft;
mod export;
mod library;
mod mac;
#[cfg(target_os = "macos")]
mod menu;
mod sync;
use sync::Document;

use draft::{Draft, Snapshot};
use serde::Serialize;
use std::collections::HashMap;
#[cfg(test)]
use std::{fs, time::UNIX_EPOCH};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{Manager, State, WebviewWindow};

#[derive(Serialize)]
struct Entry {
    id: usize,
    path: PathBuf,
    name: String,
}
#[derive(Default)]
struct Files {
    docs: HashMap<usize, Document>,
    next_id: usize,
    pending: Option<Entry>,
    copy: Option<Snapshot>,
    draft: Option<Draft>,
    candidates: Vec<Draft>,
    ready: bool,
    placement: placement::Placement,
    pending_frame: Option<tauri::async_runtime::JoinHandle<()>>,
}
// Visio 2003 XML (VDX/VSX) cannot be converted by the offline importer.
fn diagram_path(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some(
            "drawio"
                | "dio"
                | "xml"
                | "png"
                | "svg"
                | "pdf"
                | "vsdx"
                | "vstx"
                | "vssx"
                | "vsd"
                | "vst"
                | "vss"
                | "mmd"
                | "mermaid"
        )
    )
}

type Store = Mutex<HashMap<String, Files>>;
fn editor<'a>(
    map: &'a mut HashMap<String, Files>,
    window: &WebviewWindow,
) -> Result<&'a mut Files, String> {
    map.get_mut(window.label())
        .ok_or_else(|| "Unknown editor".into())
}
fn drafts(app: &tauri::AppHandle) -> PathBuf {
    if cfg!(debug_assertions) {
        if let Some(dir) = std::env::var_os("DRAWIO_TEST_DIR") {
            return PathBuf::from(dir).join("drafts");
        }
    }
    app.path().app_data_dir().expect("app data").join("drafts")
}

#[tauri::command]
async fn pick(
    purpose: dialogs::Purpose,
    source: Option<usize>,
    name: Option<String>,
    window: WebviewWindow,
    store: State<'_, Store>,
) -> Result<Option<Entry>, String> {
    let _guard = dialogs::Dialog::begin()?;
    let dialog = dialogs::picker(&window, name.as_deref(), source, &store, purpose)?;
    let selected = if name.is_some() {
        dialog.save_file().await
    } else {
        dialog.pick_file().await
    };
    if let Some(ref file) = selected {
        purpose.remember(&window, file.path());
    }
    selected
        .map(|file| editor(&mut store.lock().unwrap(), &window)?.register(file.path().to_owned()))
        .transpose()
}
#[derive(Serialize)]
struct Startup {
    entry: Option<Entry>,
    draft: Option<Snapshot>,
    copy: Option<Snapshot>,
}

#[tauri::command]
fn ready(window: WebviewWindow, store: State<Store>) -> Result<Startup, String> {
    // A window may already be key when its event listener is attached.
    if window.is_focused().unwrap_or(false) {
        window.state::<live::Focus>().record(window.label());
    }
    #[cfg(debug_assertions)]
    if std::env::var("DRAWIO_SMOKE_TEST").as_deref() == Ok("1")
        && std::env::var_os("DRAWIO_TEST_DIR").is_some()
        && window.label() == "main"
        && window.state::<live::Focus>().0.lock().unwrap().is_empty()
    {
        eprintln!("TEST simulated initial editor focus");
        window.state::<live::Focus>().record(window.label());
    }
    let mut map = store.lock().unwrap();
    let files = editor(&mut map, &window)?;
    files.ready = true;
    Ok(Startup {
        entry: files.pending.take(),
        draft: Draft::load(&mut files.draft).map_err(|e| e.to_string())?,
        copy: files.copy.take(),
    })
}
#[tauri::command]
fn snapshot(
    window: WebviewWindow,
    store: State<Store>,
    data: Option<Snapshot>,
    source: Option<usize>,
    preserve: Option<bool>,
) -> Result<(), String> {
    let mut map = store.lock().unwrap();
    let files = editor(&mut map, &window)?;
    if let Some(data) = data {
        if let Some(id) = source {
            let path = files.document(id)?.path.clone();
            Draft::write_named(&path, &mut files.draft, &data.xml)
        } else {
            Draft::write(&drafts(window.app_handle()), &mut files.draft, data)
        }
    } else if preserve == Some(true) {
        files.draft = None;
        Ok(())
    } else {
        Draft::clear(&mut files.draft)
    }
    .map_err(|e| e.to_string())
}
#[tauri::command]
fn set_title(window: WebviewWindow, title: String) {
    let _ = window.set_title(&title);
}
#[tauri::command]
fn report(message: String) {
    if cfg!(debug_assertions) || std::env::var_os("DRAWIO_DIAGNOSTICS").is_some() {
        use std::io::Write;
        // A failed diagnostic stream must not abort an editor with unsaved changes.
        let _ = writeln!(std::io::stderr(), "{message}");
    }
}
#[tauri::command]
async fn close_choice(window: WebviewWindow, title: String) -> String {
    let result = rfd::AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("是否保存更改？")
        .set_description(title)
        .set_buttons(rfd::MessageButtons::YesNoCancelCustom(
            if cfg!(windows) {
                "保存(&S)"
            } else {
                "保存"
            }
            .into(),
            if cfg!(windows) {
                "放弃更改(&D)"
            } else {
                "不保存"
            }
            .into(),
            "取消".into(),
        ))
        .show()
        .await;
    close_action(result).into()
}

fn close_action(result: rfd::MessageDialogResult) -> &'static str {
    match result {
        rfd::MessageDialogResult::Yes => "save",
        rfd::MessageDialogResult::No => "discard",
        rfd::MessageDialogResult::Custom(v) if v == "保存" || v == "保存(&S)" => "save",
        rfd::MessageDialogResult::Custom(v) if v == "不保存" || v == "放弃更改(&D)" => {
            "discard"
        }
        _ => "cancel",
    }
}
#[tauri::command]
fn close_editor(window: WebviewWindow) -> Result<(), String> {
    if let Err(e) = placement::save(&window) {
        eprintln!("Window state: {e}");
    }
    window.destroy().map_err(|e| e.to_string())
}
fn open_editor(
    app: &tauri::AppHandle,
    path: Option<PathBuf>,
    draft: Option<Draft>,
) -> Result<(), String> {
    let mut files = Files {
        draft,
        ..Default::default()
    };
    if let Some(path) = path {
        files.pending = Some(files.register(path)?);
    }
    build_editor(app, files, false)
}

fn build_editor(app: &tauri::AppHandle, files: Files, new_diagram: bool) -> Result<(), String> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let mut config = app.config().app.windows[0].clone();
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    if n > 0 {
        config.label = format!("editor-{n}");
    }
    app.state::<Store>()
        .lock()
        .unwrap()
        .insert(config.label.clone(), files);
    if let Err(e) = mac::build(app, &config, n, new_diagram) {
        app.state::<Store>().lock().unwrap().remove(&config.label);
        return Err(e.to_string());
    }
    Ok(())
}
#[tauri::command]
async fn new_window(app: tauri::AppHandle, copy: Option<Snapshot>) -> Result<(), String> {
    build_editor(
        &app,
        Files {
            copy,
            ..Default::default()
        },
        true,
    )
}
#[tauri::command]
async fn open_window(window: WebviewWindow, source: Option<usize>) -> Result<(), String> {
    let _guard = dialogs::Dialog::begin()?;
    if let Some(file) = dialogs::picker(
        &window,
        None,
        source,
        &window.state::<Store>(),
        dialogs::Purpose::Open,
    )?
    .pick_file()
    .await
    {
        dialogs::Purpose::Open.remember(&window, file.path());
        open_editor(window.app_handle(), Some(file.path().to_owned()), None)?;
    }
    Ok(())
}

fn launch_path(input: &Path) -> Result<PathBuf, String> {
    let describe = |e| format!("{}: {e}", input.display());
    let path = std::path::absolute(input).map_err(describe)?;
    if !path.metadata().map_err(describe)?.is_file() {
        return Err(format!("{}: expected a regular file", input.display()));
    }
    Ok(path)
}

fn main() {
    cli::mark("main");
    let mut args = cli::Args::parse_from(
        std::env::args_os().filter(|a| !a.to_string_lossy().starts_with("-psn_")),
    );
    let context = tauri::generate_context!();
    if args.export {
        if let Err(e) = cli::run(args, context) {
            eprintln!("{e}");
            std::process::exit(1)
        }
        return;
    }
    args.inputs = args
        .inputs
        .into_iter()
        .filter_map(|path| launch_path(&path).inspect_err(|e| eprintln!("{e}")).ok())
        .collect();
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        if dialogs::active() {
            return;
        }
        let Ok(args) = cli::Args::try_parse_from(argv) else {
            return;
        };
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            if args.inputs.is_empty() {
                if let Err(e) = open_editor(&handle, None, None) {
                    eprintln!("{e}");
                }
            }
            for input in args.inputs {
                if let Err(e) = launch_path(&Path::new(&cwd).join(input))
                    .and_then(|path| open_editor(&handle, Some(path), None))
                {
                    eprintln!("{e}");
                }
            }
        });
    }));
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::build).on_menu_event(menu::dispatch);
    builder
        .manage(Store::default())
        .manage(live::Focus::default())
        .setup(move |app| {
            app.manage(mac::Launch::from_args(&args, app.handle()));
            if let Err(error) = live::start(app.handle().clone()) {
                eprintln!("Live MCP disabled: {error}");
            }
            #[cfg(target_os = "macos")]
            mac::install_wheel_monitor(app.handle().clone());
            for path in args.inputs {
                if let Err(e) = open_editor(app.handle(), Some(path), None) {
                    eprintln!("{e}")
                }
            }
            for draft in Draft::recover(&drafts(app.handle()))? {
                open_editor(app.handle(), None, Some(draft))?;
            }
            if app.webview_windows().is_empty() {
                open_editor(app.handle(), None, None)?;
            }
            Ok(())
        })
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("navigation")
                .on_navigation(|_, url| {
                    #[cfg(windows)]
                    let local = "http://tauri.localhost";
                    #[cfg(not(windows))]
                    let local = "tauri://localhost";
                    url.as_str()
                        .strip_prefix(local)
                        .is_some_and(|rest| rest.starts_with('/'))
                        && matches!(url.path(), "/" | "/index.html")
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            mac::font_book,
            mac::interface_zoom,
            mac::editor_fullscreen,
            mac::developer_tools,
            mac::quit_editors,
            mac::open_external,
            mac::download_diagram,
            #[cfg(target_os = "macos")]
            menu::copy_png,
            #[cfg(target_os = "macos")]
            menu::update_menu,
            export::local_fonts,
            export::encode_webp,
            export::print_preview,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            menu::test_menu_key,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            menu::test_clipboard,
            library::restore_libraries,
            library::remember_library,
            library::forget_library,
            pick,
            export::capture_pdf,
            sync::read_document,
            sync::write_document,
            sync::changed,
            sync::refresh_document,
            sync::recent_files,
            sync::open_recent,
            sync::clear_recent,
            sync::backup_document,
            sync::release_document,
            ready,
            report,
            set_title,
            snapshot,
            draft::file_drafts,
            draft::choose_draft,
            close_choice,
            new_window,
            dialogs::writable,
            open_window,
            close_editor
        ])
        .on_window_event(|window, event| {
            let state = window.state::<Store>();
            match event {
                tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                    if let Some(w) = window.get_webview_window(window.label()) {
                        if let Some(files) = state.lock().unwrap().get_mut(window.label()) {
                            // Windows moves the frame before it reports the maximized state.
                            if let Some(previous) = files.pending_frame.take() {
                                previous.abort();
                            }
                            files.pending_frame = Some(tauri::async_runtime::spawn(async move {
                                tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                                let _ = placement::capture(&w);
                            }));
                        }
                    }
                }
                tauri::WindowEvent::Focused(true) => {
                    if state.lock().unwrap().contains_key(window.label()) {
                        window.state::<live::Focus>().record(window.label());
                    }
                }
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if state
                        .lock()
                        .unwrap()
                        .get(window.label())
                        .is_some_and(|f| f.ready)
                    {
                        api.prevent_close();
                        if let Some(w) = window.get_webview_window(window.label()) {
                            let _ = w.eval("window.desktopClose()");
                        }
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    state.lock().unwrap().remove(window.label());
                    window
                        .state::<live::Focus>()
                        .0
                        .lock()
                        .unwrap()
                        .retain(|label| label != window.label());
                }
                _ => {}
            }
        })
        .build(context)
        .expect("build app")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested { api, .. } => {
                for w in app.webview_windows().into_values() {
                    if app
                        .state::<Store>()
                        .lock()
                        .unwrap()
                        .get(w.label())
                        .is_some_and(|f| f.ready)
                    {
                        api.prevent_exit();
                        let _ = w.eval("window.desktopClose()");
                    }
                }
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } if !dialogs::active() => {
                for path in urls.iter().filter_map(|u| u.to_file_path().ok()) {
                    if let Err(e) = open_editor(app, Some(path), None) {
                        eprintln!("{e}")
                    }
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_and_custom_close_buttons_agree() {
        use rfd::MessageDialogResult::*;
        assert_eq!(close_action(Yes), "save");
        assert_eq!(close_action(No), "discard");
        assert_eq!(close_action(Custom("保存".into())), "save");
        assert_eq!(close_action(Custom("不保存".into())), "discard");
        assert_eq!(close_action(Custom("保存(&S)".into())), "save");
        assert_eq!(close_action(Custom("放弃更改(&D)".into())), "discard");
        assert_eq!(close_action(Cancel), "cancel");
        assert_eq!(close_action(Custom("取消".into())), "cancel");
    }

    #[test]
    fn launch_paths_preserve_valid_inputs_and_report_bad_names() {
        let dir = tempfile::tempdir_in(".").unwrap();
        let relative = dir.path().file_name().unwrap();
        let file = std::path::Path::new(relative).join("测试.drawio");
        std::fs::write(&file, "test").unwrap();
        assert_eq!(
            launch_path(&file).unwrap(),
            std::env::current_dir().unwrap().join(&file)
        );
        let missing = file.with_file_name("missing.drawio");
        assert!(launch_path(&missing)
            .unwrap_err()
            .contains("missing.drawio"));
        assert!(!missing.exists());
        assert!(launch_path(dir.path()).is_err());
    }

    #[test]
    fn save_and_detect_concurrent_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("中文.drawio");
        let mut files = Files::default();
        let entry = files.register(path.clone()).unwrap();
        let doc = files.document(entry.id).unwrap();
        doc.save(b"first", true).unwrap();
        doc.save(b"second", true).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"second");
        assert_eq!(
            fs::read(dir.path().join(".$中文.drawio.bkp")).unwrap(),
            b"first"
        );
        doc.save(b"third", false).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"third");
        assert_eq!(
            fs::read(dir.path().join(".$中文.drawio.bkp")).unwrap(),
            b"first"
        );
        fs::write(&path, b"external").unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(UNIX_EPOCH)
            .unwrap();
        assert!(doc.save(b"stale", true).is_err());
        assert_eq!(fs::read(path).unwrap(), b"external");
    }

    #[test]
    #[cfg(unix)]
    fn unsafe_backup_aborts_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("safe.drawio");
        fs::write(&path, b"original").unwrap();
        let mut files = Files::default();
        files.register(path.clone()).unwrap();
        std::os::unix::fs::symlink(&path, dir.path().join(".$safe.drawio.bkp")).unwrap();
        assert!(files
            .document(0)
            .unwrap()
            .save(b"replacement", true)
            .is_err());
        assert_eq!(fs::read(path).unwrap(), b"original");
    }

    #[test]
    fn cancelled_new_file_leaves_nothing_and_existing_files_are_not_clobbered() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("new.drawio");
        let mut files = Files::default();
        let entry = files.register(path.clone()).unwrap();
        assert!(!path.exists());
        fs::write(&path, b"existing").unwrap();
        assert!(files
            .document(entry.id)
            .unwrap()
            .save(b"new", true)
            .is_err());
        assert_eq!(fs::read(&path).unwrap(), b"existing");
        #[cfg(unix)]
        {
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            assert!(files.register(link).is_err());
        }
    }
}
