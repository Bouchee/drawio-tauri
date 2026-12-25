use objc2::{define_class, msg_send, rc::Retained, sel, DefinedClass, MainThreadOnly};
use objc2_app_kit::{
    NSMenu, NSMenuDidBeginTrackingNotification, NSMenuItem, NSUserInterfaceItemIdentification,
};
use objc2_foundation::{
    NSNotification, NSNotificationCenter, NSObject, NSObjectProtocol, NSString,
};
use std::{
    cell::RefCell,
    ptr::NonNull,
    time::{Duration, Instant},
};
use tauri::WebviewWindow;

struct Source {
    window: WebviewWindow,
    token: u32,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = Source]
    struct ImageTarget;

    unsafe impl NSObjectProtocol for ImageTarget {}

    impl ImageTarget {
        #[unsafe(method(performImageAction:))]
        fn perform(&self, item: &NSMenuItem) {
            let source = self.ivars();
            let _ = source.window.eval(format!("window.desktopImageMenu?.({},{})",source.token,item.tag()));
        }
    }
);

thread_local! {
    static PENDING: RefCell<Option<(Source, Vec<String>, Instant)>> = const { RefCell::new(None) };
}

#[tauri::command]
pub fn image_menu(window: WebviewWindow, labels: Vec<String>, token: u32) {
    let valid = token != 0
        && labels.len() == 2
        && labels
            .iter()
            .all(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control));
    PENDING.set(valid.then(|| (Source { window, token }, labels, Instant::now())));
}

// WebKit owns the text editing and system actions. Only supplement its image menu.
pub fn install() {
    let begin = block2::RcBlock::new(|notification: NonNull<NSNotification>| {
        // AppKit posts synchronously on the main thread with the tracking menu as object.
        let Some(object) = (unsafe { notification.as_ref() }).object() else {
            return;
        };
        let Some(menu) = object.downcast_ref::<NSMenu>() else {
            return;
        };
        let Some((source, labels, time)) = PENDING.take() else {
            return;
        };
        // Ignore delayed requests and unrelated AppKit menus.
        if time.elapsed() > Duration::from_secs(1)
            || !source.window.is_focused().unwrap_or(false)
            || !menu.itemArray().iter().any(|item| {
                item.identifier()
                    .is_some_and(|id| id.to_string().starts_with("WKMenuItemIdentifier"))
            })
        {
            return;
        }
        let mtm = menu.mtm();
        let target = mtm.alloc::<ImageTarget>().set_ivars(source);
        // The item retains its target via representedObject for the lifetime of this menu.
        unsafe {
            let target: Retained<ImageTarget> = msg_send![super(target), init];
            menu.addItem(&NSMenuItem::separatorItem(mtm));
            for (index, label) in labels.iter().enumerate() {
                let item = menu.addItemWithTitle_action_keyEquivalent(
                    &NSString::from_str(label),
                    Some(sel!(performImageAction:)),
                    &NSString::new(),
                );
                item.setTag(index as isize);
                item.setTarget(Some(&target));
                item.setRepresentedObject(Some(&target));
            }
        }
    });
    // The notification center retains the block for the application's lifetime.
    unsafe {
        let _ = NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(NSMenuDidBeginTrackingNotification),
            None,
            None,
            &begin,
        );
    }
}
