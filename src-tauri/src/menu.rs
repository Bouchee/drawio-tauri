use tauri::{
    menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, SubmenuBuilder, WINDOW_SUBMENU_ID},
    AppHandle, Manager, Wry,
};

pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let action =
        |id: &str, label: &str, key: &str| MenuItem::with_id(app, id, label, true, Some(key));
    #[cfg(windows)]
    let app_menu = SubmenuBuilder::with_id(app, "application", "draw.io Tauri")
        .about(None)
        .item(&action("settings", "设置…", "Ctrl+Comma")?)
        .text("exit", "退出")
        .build()?;
    #[cfg(target_os = "macos")]
    let app_menu = SubmenuBuilder::with_id(app, "application", "draw.io Tauri")
        .about(None)
        .separator()
        .item(&action("settings", "设置…", "CmdOrCtrl+Comma")?)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let file = SubmenuBuilder::new(app, "文件")
        .item(&action("new", "新建窗口", "CmdOrCtrl+N")?)
        .item(&action("open", "打开…", "CmdOrCtrl+O")?)
        .text("openFromUrl", "从网址打开图纸…")
        .text("importFromUrl", "从网址导入…")
        .text("openLibraryFromUrl", "从网址打开图形库…")
        .text("newLibrary", "新建本地图形库…")
        .text("openLibrary", "打开本地图形库…")
        .text("recentFiles", "最近打开…")
        .text("synchronize", "同步磁盘文件…")
        .text("recoverBackup", "恢复上一版…")
        .text("pdfAutosave", "PDF 自动保存设置…")
        .close_window_with_text("关闭窗口")
        .separator()
        .item(&action("save", "保存", "CmdOrCtrl+S")?)
        .item(&action("saveAs", "另存为…", "CmdOrCtrl+Shift+S")?)
        .text("makeCopy", "创建图纸副本")
        .separator()
        .text("exportPng", "导出 PNG…")
        .text("exportSvg", "导出 SVG…")
        .text("exportPdf", "导出 PDF…")
        .text("preview", "预览…")
        .item(&action("print", "打印…", "CmdOrCtrl+P")?)
        .build()?;
    let edit = SubmenuBuilder::with_id(app, "editing", "编辑")
        .item(&action("undo", "撤销", "CmdOrCtrl+Z")?)
        .item(&action("redo", "重做", "CmdOrCtrl+Shift+Z")?)
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("复制")
        .item(&action(
            "copyAsImage",
            "复制为 PNG 图片",
            "CmdOrCtrl+Alt+X",
        )?)
        .paste_with_text("粘贴")
        .item(&action("duplicate", "创建副本", "CmdOrCtrl+D")?)
        .item(&action("turn", "旋转", "CmdOrCtrl+R")?)
        .item(&action("group", "组合", "CmdOrCtrl+G")?)
        .item(&action("ungroup", "取消组合", "CmdOrCtrl+Shift+U")?)
        .item(&action("selectAll", "全选", "CmdOrCtrl+A")?)
        .build()?;
    let view = SubmenuBuilder::with_id(app, "view", "显示")
        .item(&action("zoomIn", "放大", "CmdOrCtrl+Equal")?)
        .item(&action("zoomOut", "缩小", "CmdOrCtrl+Minus")?)
        .item(&action("resetView", "实际大小", "CmdOrCtrl+0")?)
        .text("fitWindow", "适应窗口")
        .separator()
        .item(&CheckMenuItem::with_id(
            app,
            "grid",
            "网格",
            true,
            false,
            Some("CmdOrCtrl+Shift+G"),
        )?)
        .check("guides", "参考线")
        .text("fontBook", "打开字体册…")
        .separator();
    #[cfg(windows)]
    let view = view.text("fullscreen", "切换全屏").build()?;
    #[cfg(target_os = "macos")]
    let view = view.fullscreen_with_text("切换全屏").build()?;
    let window = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "窗口")
        .minimize_with_text("最小化")
        .maximize_with_text("缩放")
        .build()?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view, &window])
}

#[tauri::command]
pub fn update_menu(
    window: tauri::WebviewWindow,
    enabled: Vec<String>,
    checked: Vec<String>,
) -> Result<(), String> {
    if !window.is_focused().map_err(|e| e.to_string())? {
        return Ok(());
    }
    let menu = window.app_handle().menu().ok_or("Missing menu")?;
    for (group, ids) in [
        ("application", &["settings"][..]),
        (
            "editing",
            &[
                "undo",
                "redo",
                "duplicate",
                "group",
                "ungroup",
                "copyAsImage",
            ][..],
        ),
        ("view", &["grid", "guides"][..]),
    ] {
        let submenu = menu.get(group).ok_or("Missing submenu")?;
        let submenu = submenu.as_submenu().ok_or("Invalid submenu")?;
        for &id in ids {
            let item = submenu.get(id).ok_or("Missing action")?;
            let active = enabled.iter().any(|key| key == id);
            if let Some(toggle) = item.as_check_menuitem() {
                toggle
                    .set_checked(checked.iter().any(|key| key == id))
                    .map_err(|e| e.to_string())?;
                toggle.set_enabled(active).map_err(|e| e.to_string())?;
            } else if let Some(action) = item.as_menuitem() {
                action.set_enabled(active).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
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
    let menu = app.mainMenu().ok_or("Missing menu")?;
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
        *TEST_FOCUS.lock().unwrap() = Some(window.label().into());
        0
    };
    let key = NSString::from_str(if settings { "," } else { "a" });
    let event=NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
        NSEventType::KeyDown,NSPoint::default(),NSEventModifierFlags::Command,0.0,number,None,&key,&key,false,if settings {43} else {0}).ok_or("No key event")?;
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
