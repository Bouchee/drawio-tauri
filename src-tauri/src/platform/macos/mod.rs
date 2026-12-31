pub(crate) mod assets;
pub(crate) mod image_menu;
pub(crate) mod menu;

use objc2_app_kit::NSWindow;
use tauri::Manager;

// WebKit reports pixel deltas for both devices. Forward AppKit's precision
// flag on device/window changes and at gesture start after a page reload.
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
