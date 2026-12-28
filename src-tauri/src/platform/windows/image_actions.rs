use webview2_com::{
    take_pwstr, ContextMenuRequestedEventHandler, Microsoft::Web::WebView2::Win32::*,
};
use windows_core::Interface;

// WebView2 delivers menu callbacks on the controller thread.
pub fn install(
    view: ICoreWebView2,
    order: Vec<String>,
    save: impl Fn(&mut ICoreWebView2ContextMenuItem) -> windows_core::Result<()> + 'static,
) {
    let Ok(view) = view.cast::<ICoreWebView2_11>() else {
        return;
    };
    // SAFETY: only the editor UI thread installs and uses these COM objects.
    unsafe {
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
                    arrange(&event.MenuItems()?, &order, &save)?;
                }
            }
            Ok(())
        }));
        if let Err(err) = view.add_ContextMenuRequested(&listener, &mut 0) {
            eprintln!("Image menu: {err}");
        }
    }
}

// Keep WebView2's native commands, enabled states and translations.
unsafe fn arrange(
    items: &ICoreWebView2ContextMenuItemCollection,
    order: &[String],
    save: &impl Fn(&mut ICoreWebView2ContextMenuItem) -> windows_core::Result<()>,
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
    if let Some(item) = native.get_mut("saveImageAs") {
        save(item)?;
    }
    for index in (0..count).rev() {
        items.RemoveValueAtIndex(index)?;
    }
    for (index, name) in order.iter().enumerate() {
        items.InsertValueAtIndex(index as u32, &native[name])?;
    }
    Ok(())
}
