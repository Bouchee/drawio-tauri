use tauri::{Manager, WebviewWindow};
use webview2_com::{
    take_pwstr, ContextMenuRequestedEventHandler, Microsoft::Web::WebView2::Win32::*,
};
use windows_core::Interface;

pub fn install(window: &WebviewWindow) -> tauri::Result<()> {
    let Some(asset) = window
        .app_handle()
        .asset_resolver()
        .get("image-menu.json".into())
    else {
        return Ok(());
    };
    let order: Vec<String> = serde_json::from_slice(asset.bytes())?;
    // SAFETY: all WebView2 objects stay on the controller thread, including the callback.
    window.with_webview(move |host| unsafe {
        let Ok(view) = host
            .controller()
            .CoreWebView2()
            .and_then(|v| v.cast::<ICoreWebView2_11>())
        else {
            return;
        };
        let listener = ContextMenuRequestedEventHandler::create(Box::new(move |_, event| {
            if let Some(event) = event {
                let target = event.ContextMenuTarget()?;
                let mut kind = Default::default();
                let mut editable = Default::default();
                let mut selected = Default::default();
                target.Kind(&mut kind)?;
                target.IsEditable(&mut editable)?;
                target.HasSelection(&mut selected)?;
                if kind == COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_IMAGE
                    && editable.as_bool()
                    && !selected.as_bool()
                {
                    arrange(&event.MenuItems()?, &order)?;
                }
            }
            Ok(())
        }));
        if let Err(err) = view.add_ContextMenuRequested(&listener, &mut 0) {
            eprintln!("Image menu: {err}");
        }
    })
}

// Keep WebView2's native commands, enabled states and translations.
unsafe fn arrange(
    items: &ICoreWebView2ContextMenuItemCollection,
    order: &[String],
) -> windows_core::Result<()> {
    let mut count = 0;
    items.Count(&mut count)?;
    let mut native = std::collections::HashMap::new();
    for index in 0..count {
        let item = items.GetValueAtIndex(index)?;
        let mut kind = Default::default();
        item.Kind(&mut kind)?;
        let name = if kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR {
            String::new()
        } else {
            let mut name = Default::default();
            item.Name(&mut name)?;
            take_pwstr(name)
        };
        native.insert(name, item);
    }
    // Older runtimes may omit an editing action. Leave their menu intact.
    if order.is_empty() || !order.iter().all(|name| native.contains_key(name)) {
        return Ok(());
    }
    for index in (0..count).rev() {
        items.RemoveValueAtIndex(index)?;
    }
    for (index, name) in order.iter().enumerate() {
        items.InsertValueAtIndex(index as u32, &native[name])?;
    }
    Ok(())
}
