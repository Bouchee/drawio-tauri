use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
};
use tauri::{
    menu::{
        CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu, SubmenuBuilder,
        HELP_SUBMENU_ID, WINDOW_SUBMENU_ID,
    },
    AppHandle, Manager, Wry,
};

type Labels = HashMap<String, String>;

#[derive(Default, PartialEq, serde::Deserialize)]
#[serde(default)]
pub struct Entry {
    id: String,
    key: String,
    label: String,
    accelerator: String,
    items: Option<Vec<Entry>>,
    enabled: Option<bool>,
    checked: bool,
    checkable: bool,
    separator: bool,
}

// Only editor paths can become commands. Bare IDs belong to the native host.
fn valid_entries<'a>(items: &'a [Entry], parent: &str, seen: &mut HashSet<&'a str>) -> bool {
    items.iter().all(|item| {
        if item.separator {
            return !parent.is_empty();
        }
        let path = if parent.is_empty() {
            item.items.is_some() && item.id == item.key && !item.id.contains('/')
        } else {
            item.id
                .strip_prefix(parent)
                .is_some_and(|tail| tail.starts_with('/') && tail.len() > 1)
        };
        path && !item.id.is_empty()
            && !item.label.is_empty()
            && seen.insert(&item.id)
            && item
                .items
                .as_ref()
                .is_none_or(|children| valid_entries(children, &item.id, seen))
    })
}

#[derive(Default, PartialEq)]
struct Bar {
    owner: String,
    menus: Vec<Entry>,
    labels: Labels,
    blocked: bool,
}

// app-menu.js normalizes shortcuts before IPC. Accept only its Command combinations.
fn accelerator(value: &str) -> Option<String> {
    let rest = value.strip_prefix("Command+")?;
    let key = rest.strip_prefix("Control+").unwrap_or(rest);
    let key = key.strip_prefix("Alt+").unwrap_or(key);
    let key = key.strip_prefix("Shift+").unwrap_or(key);
    matches!(key.as_bytes(), [b'A'..=b'Z' | b'0'..=b'9' | b',' | b'.']).then(|| {
        value
            .replace("Command+", "Cmd+")
            .replace("Control+", "Ctrl+")
    })
}

impl Bar {
    fn label<'a>(&'a self, key: &str, fallback: &'a str) -> &'a str {
        self.labels.get(key).map(String::as_str).unwrap_or(fallback)
    }

    fn zoom(&self, app: &AppHandle) -> tauri::Result<Submenu<Wry>> {
        SubmenuBuilder::with_id(
            app,
            "interfaceSize",
            self.label("interfaceSize", "Interface Size"),
        )
        .text("desktopResetZoom", self.label("actualSize", "Actual Size"))
        .text("desktopZoomIn", self.label("zoomIn", "Zoom In"))
        .text("desktopZoomOut", self.label("zoomOut", "Zoom Out"))
        .build()
    }

    fn submenu(
        &self,
        app: &AppHandle,
        group: &Entry,
        top: bool,
        used: &mut HashSet<String>,
    ) -> tauri::Result<Submenu<Wry>> {
        let id = if top && group.key == "help" {
            HELP_SUBMENU_ID
        } else {
            &group.id
        };
        let mut menu = SubmenuBuilder::with_id(app, id, group.label.replace('&', "&&"))
            .enabled(top || group.enabled != Some(false));
        let mut separator = false;
        let mut any = false;
        let mut close = false;
        let mut fullscreen = self.label("fullScreen", "Toggle Full Screen");
        for item in group.items.iter().flatten() {
            if item.separator {
                separator = any;
                continue;
            }
            let key = item.key.as_str();
            if matches!(key, "exit" | "simpleSettings") {
                continue;
            }
            if top && group.key == "view" && key == "fullscreen" {
                fullscreen = &item.label;
                continue;
            }
            if separator {
                menu = menu.separator();
                separator = false
            }
            any = true;
            if item.items.is_some() {
                menu = menu.item(&self.submenu(app, item, false, used)?);
                continue;
            }
            // Electron converts trailing dots to the standard Mac menu ellipsis.
            let label = item.label.replace('&', "&&");
            let label = match label.strip_suffix("...") {
                Some(text) if group.key != "openRecent" => format!("{text}…"),
                _ => label,
            };
            if top && group.key == "file" && key == "close" {
                menu = menu.close_window_with_text(label);
                close = true;
                continue;
            }
            let edit = if top && group.key == "edit" { key } else { "" };
            let shortcut = match edit {
                "cut" => {
                    menu = menu.cut_with_text(label);
                    continue;
                }
                "copy" => {
                    menu = menu.copy_with_text(label);
                    continue;
                }
                "paste" => {
                    menu = menu.paste_with_text(label).item(
                        &PredefinedMenuItem::paste_and_match_style(
                            app,
                            Some(self.label("pasteAndMatchStyle", "Paste and Match Style")),
                        )?,
                    );
                    continue;
                }
                "undo" => Some("Cmd+Z".to_owned()),
                "redo" => Some("Cmd+Shift+Z".to_owned()),
                "selectAll" => Some("Cmd+A".to_owned()),
                _ => match key {
                    "zoomIn" => Some("Cmd+Equal".to_owned()),
                    "zoomOut" => Some("Cmd+Minus".to_owned()),
                    _ => accelerator(&item.accelerator)
                        .filter(|s| !matches!(s.as_str(), "Cmd+Z" | "Cmd+Shift+Z" | "Cmd+A")),
                },
            }
            .filter(|s| used.insert(s.clone()));
            let enabled = matches!(edit, "undo" | "redo" | "selectAll")
                || (!self.blocked && item.enabled != Some(false));
            menu = if item.checkable {
                menu.item(&CheckMenuItem::with_id(
                    app,
                    item.id.as_str(),
                    label,
                    enabled,
                    item.checked,
                    shortcut,
                )?)
            } else {
                menu.item(&MenuItem::with_id(
                    app,
                    item.id.as_str(),
                    label,
                    enabled,
                    shortcut,
                )?)
            };
        }
        if top && group.key == "file" && !close {
            if any {
                menu = menu.separator()
            }
            menu = menu.close_window_with_text(self.label("close", "Close Window"));
        }
        if top && group.key == "view" {
            if any {
                menu = menu.separator()
            }
            menu = menu.item(&self.zoom(app)?).fullscreen_with_text(fullscreen);
        }
        menu.build()
    }

    fn render(&self, app: &AppHandle) -> tauri::Result<Menu<Wry>> {
        let application = SubmenuBuilder::with_id(app, "application", "draw.io Tauri")
            .about_with_text(
                self.label("about", "About draw.io Tauri"),
                Some(tauri::menu::AboutMetadata {
                    // muda maps short_version to AppKit's build number.
                    short_version: Some(String::new()),
                    ..Default::default()
                }),
            )
            .separator()
            .item(&MenuItem::with_id(
                app,
                "settings",
                self.label("settings", "Settings…"),
                !self.blocked,
                Some("Cmd+Comma"),
            )?)
            .separator()
            .services_with_text(self.label("services", "Services"))
            .separator()
            .hide_with_text(self.label("hide", "Hide draw.io Tauri"))
            .hide_others_with_text(self.label("hideOthers", "Hide Others"))
            .show_all_with_text(self.label("showAll", "Show All"))
            .separator()
            // AppKit's predefined terminate: bypasses the editor's pending-save check.
            .item(&MenuItem::with_id(
                app,
                "quit",
                self.label("quit", "Quit draw.io Tauri"),
                true,
                Some("Cmd+Q"),
            )?)
            .build()?;
        let mut window =
            SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, self.label("window", "Window"))
                .minimize_with_text(self.label("minimize", "Minimize"))
                .maximize_with_text(self.label("zoom", "Zoom"));
        if !self.menus.iter().any(|m| m.key == "view") {
            window = window.separator().item(&self.zoom(app)?)
        }
        let mut window = Some(
            window
                .separator()
                .bring_all_to_front_with_text(self.label("front", "Bring All to Front"))
                .build()?,
        );
        let bar = Menu::with_items(app, &[&application])?;
        let mut used = HashSet::from(
            [
                "Cmd+Q",
                "Cmd+W",
                "Cmd+H",
                "Cmd+Alt+H",
                "Cmd+Ctrl+F",
                "Cmd+,",
                "Cmd+M",
                "Cmd+Alt+Shift+V",
                "Cmd+X",
                "Cmd+C",
                "Cmd+V",
            ]
            .map(str::to_owned),
        );
        for group in &self.menus {
            if group.key == "help" {
                if let Some(window) = window.take() {
                    bar.append(&window)?
                }
            }
            bar.append(&self.submenu(app, group, true, &mut used)?)?;
        }
        if let Some(window) = window {
            bar.append(&window)?
        }
        Ok(bar)
    }
}

pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    app.manage(Mutex::new(Bar::default()));
    Bar::default().render(app)
}

#[tauri::command]
pub fn update_menu(
    window: tauri::WebviewWindow,
    menus: Vec<Entry>,
    labels: Labels,
    blocked: bool,
) -> Result<(), String> {
    if !valid_entries(&menus, "", &mut HashSet::new()) {
        return Err("Invalid editor menu".into());
    }
    let app = window.app_handle();
    let bar = Bar {
        owner: window.label().to_string(),
        menus,
        labels,
        blocked,
    };
    if !window.is_focused().map_err(|e| e.to_string())? {
        #[cfg(debug_assertions)]
        if std::env::var("DRAWIO_SMOKE_TEST").as_deref() == Ok("1") {
            TEST_BARS.with(|bars| bars.borrow_mut().insert(bar.owner.clone(), bar));
        }
        return Ok(());
    }
    show(app, bar)
}

fn show(app: &AppHandle, bar: Bar) -> Result<(), String> {
    let cache = app.state::<Mutex<Bar>>();
    if *cache.lock().map_err(|e| e.to_string())? == bar {
        return Ok(());
    }
    let menu = bar.render(app).map_err(|e| e.to_string())?;
    app.set_menu(menu).map_err(|e| e.to_string())?;
    *cache.lock().map_err(|e| e.to_string())? = bar;
    Ok(())
}

#[cfg(debug_assertions)]
thread_local! {
    static TEST_BARS: std::cell::RefCell<HashMap<String,Bar>> = std::cell::RefCell::default();
}

#[test]
fn editor_paths() {
    let mut tree:Vec<Entry>=serde_json::from_str(r#"[{"id":"file","key":"file","label":"File","items":[{"id":"file/open","label":"Open"},{"separator":true},{"id":"file/save","label":"Save"}]}]"#).unwrap();
    assert!(valid_entries(&tree, "", &mut HashSet::new()));
    for id in ["settings", "quit", "edit/open", "file/open"] {
        tree[0].items.as_mut().unwrap()[2].id = id.into();
        assert!(!valid_entries(&tree, "", &mut HashSet::new()));
    }
}

#[test]
fn editor_shortcuts() {
    assert_eq!(
        accelerator("Command+Shift+S").as_deref(),
        Some("Cmd+Shift+S")
    );
    assert_eq!(accelerator("Command+Alt+X").as_deref(), Some("Cmd+Alt+X"));
    for key in [
        "D",
        "Ctrl+A",
        "Command+Command+S",
        "Command+Delete",
        "Command+foo+A",
    ] {
        assert_eq!(accelerator(key), None)
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn copy_png(data: String) -> Result<tauri::ipc::Response, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypePNG};
    use objc2_foundation::NSData;

    let bytes = STANDARD.decode(data).map_err(|e| e.to_string())?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("Invalid PNG".into());
    }
    // SAFETY: AppKit exports a non-null, immutable NSString constant.
    let kind = unsafe { NSPasteboardTypePNG };
    let write = |board: &NSPasteboard| {
        board.clearContents();
        board
            .setData_forType(Some(&NSData::with_bytes(&bytes)), kind)
            .then_some(())
            .ok_or("AppKit PNG copy failed")
    };
    #[cfg(all(debug_assertions, target_os = "macos"))]
    if std::env::var("DRAWIO_SMOKE_TEST").as_deref() == Ok("1") {
        let board = NSPasteboard::pasteboardWithUniqueName();
        let result = write(&board).and_then(|_| board.dataForType(kind).ok_or("Missing PNG"));
        // SAFETY: The test retains the data and has finished with this private pasteboard.
        unsafe {
            let _: () = objc2::msg_send![&*board, releaseGlobally];
        }
        return Ok(tauri::ipc::Response::new(result?.to_vec()));
    }
    write(&NSPasteboard::generalPasteboard())?;
    Ok(tauri::ipc::Response::new(Vec::<u8>::new()))
}

#[cfg(all(debug_assertions, target_os = "macos"))]
static TEST_FOCUS: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub fn dispatch(app: &AppHandle, event: MenuEvent) {
    if event.id().as_ref() == "quit" {
        return crate::platform::quit_editors(app.clone());
    }
    let focused = app
        .webview_windows()
        .into_values()
        .find(|w| w.is_focused().unwrap_or(false));
    #[cfg(all(debug_assertions, target_os = "macos"))]
    let focused = focused.or_else(|| {
        TEST_FOCUS
            .lock()
            .unwrap()
            .take()
            .and_then(|id| app.get_webview_window(&id))
    });
    if let Some(window) = focused {
        let bar = app.state::<Mutex<Bar>>();
        if !bar.lock().is_ok_and(|bar| bar.owner == window.label()) {
            return;
        }
        let command = serde_json::json!(event.id().as_ref());
        if let Err(error) = window.eval(format!("window.desktopMenu?.({command})")) {
            eprintln!("Menu dispatch failed: {error}");
        }
    }
}

#[cfg(all(debug_assertions, target_os = "macos"))]
#[tauri::command]
pub fn test_menu_key(window: tauri::WebviewWindow, settings: bool) -> Result<(), String> {
    use objc2_app_kit::{NSApplication, NSEvent, NSEventModifierFlags, NSEventType};
    use objc2_foundation::{NSPoint, NSString};
    if std::env::var("DRAWIO_SMOKE_TEST").as_deref() != Ok("1") {
        return Err("Smoke tests only".into());
    }
    let app =
        NSApplication::sharedApplication(objc2::MainThreadMarker::new().ok_or("Not main thread")?);

    // Opening a second window does not guarantee AppKit transferred focus.
    if app.keyWindow().is_some() && !window.is_focused().map_err(|e| e.to_string())? {
        window.set_focus().map_err(|e| e.to_string())?;
    }
    let number = if let Some(key) = app.keyWindow() {
        if !window.is_focused().map_err(|e| e.to_string())? {
            return Err("Wrong focused window".into());
        }
        key.windowNumber()
    } else {
        // A locked session cannot grant key status. Supply only the missing focus, not the menu action.
        eprintln!("TEST simulated focus {}", window.label());
        if let Some(bar) = TEST_BARS.with(|bars| bars.borrow_mut().remove(window.label())) {
            show(window.app_handle(), bar)?;
        }
        *TEST_FOCUS.lock().unwrap() = Some(window.label().into());
        0
    };
    if !window
        .state::<Mutex<Bar>>()
        .lock()
        .is_ok_and(|bar| bar.owner == window.label())
    {
        return Err("Wrong focused window".into());
    }
    let key = NSString::from_str(if settings { "," } else { "a" });
    let event=NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
        NSEventType::KeyDown,NSPoint::default(),NSEventModifierFlags::Command,0.0,number,None,&key,&key,false,if settings {43} else {0}).ok_or("No key event")?;
    let menu = app.mainMenu().ok_or("Missing menu")?;
    if !menu.performKeyEquivalent(&event) {
        return Err("Missing menu shortcut".into());
    }
    Ok(())
}

// Smoke tests exchange data through a private AppKit pasteboard; never touch the user's clipboard.
#[cfg(all(debug_assertions, target_os = "macos"))]
#[tauri::command]
pub fn test_clipboard(
    window: tauri::WebviewWindow,
    text: Option<String>,
) -> Result<String, String> {
    if std::env::var("DRAWIO_SMOKE_TEST").as_deref() != Ok("1") {
        return Err("Smoke tests only".into());
    }
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
    use objc2_foundation::NSString;
    use std::sync::Mutex;
    static NAME: Mutex<Option<String>> = Mutex::new(None);
    let mut name = NAME.lock().unwrap();
    // SAFETY: AppKit exports a non-null, immutable NSString constant.
    let kind = unsafe { NSPasteboardTypeString };
    if let Some(text) = text {
        if name.is_some() || window.label() != "main" {
            return Err("Expected one source window".into());
        }
        let board = NSPasteboard::pasteboardWithUniqueName();
        board.clearContents();
        if !board.setString_forType(&NSString::from_str(&text), kind) {
            return Err("AppKit copy failed".into());
        }
        *name = Some(board.name().to_string());
        Ok(String::new())
    } else {
        if window.label() == "main" {
            return Err("Expected another window".into());
        }
        let id = name.take().ok_or("Copy before paste")?;
        let board = NSPasteboard::pasteboardWithName(&NSString::from_str(&id));
        let result = board.stringForType(kind).map(|value| value.to_string());
        // SAFETY: This private NSPasteboard is no longer needed by either test window.
        unsafe {
            let _: () = objc2::msg_send![&*board, releaseGlobally];
        }
        result.ok_or_else(|| "AppKit paste failed".into())
    }
}
