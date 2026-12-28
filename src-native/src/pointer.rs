//! AppKit dispatches events on the main thread, before Tao drains its event queue.
use objc2::{
    rc::{Retained, Weak},
    runtime::AnyObject,
};
use objc2_app_kit::{NSEvent, NSEventMask, NSEventPhase};
use objc2_foundation::NSString;
use serde_json::Value;
use std::{cell::Cell, ptr::NonNull};
use wry::{WebView, WebViewExtMacOS, WryWebView};

#[path = "../../src-tauri/src/platform/macos/image_actions.rs"]
mod actions;
pub use actions::install;

impl actions::Target for Weak<WryWebView> {
    fn focused(&self) -> bool {
        self.load()
            .and_then(|view| view.window())
            .is_some_and(|window| window.isKeyWindow())
    }

    fn run(&self, script: &str) {
        if let Some(view) = self.load() {
            // SAFETY: AppKit invokes this callback on the WebView's main thread.
            unsafe { view.evaluateJavaScript_completionHandler(&NSString::from_str(script), None) };
        }
    }
}

pub fn image_menu(view: &WebView, args: Value) -> Result<Value, String> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Request {
        labels: Vec<String>,
        token: u32,
    }
    let Request { labels, token } =
        serde_json::from_value(args).map_err(|_| "Invalid image menu")?;
    if !actions::request(Weak::from_retained(&view.webview()), labels, token) {
        return Err("Invalid image menu".into());
    }
    Ok(Value::Null)
}

pub struct Wheel(Retained<AnyObject>);

impl Wheel {
    pub fn new(view: &WebView) -> crate::Result<Self> {
        let view = Weak::from_retained(&view.webview());
        let last = Cell::new(None);
        let monitor = block2::RcBlock::new(move |event: NonNull<NSEvent>| {
            // SAFETY: NSEvent is valid throughout the local monitor callback.
            let wheel = unsafe { event.as_ref() };
            let precise = wheel.hasPreciseScrollingDeltas();
            if (last.get() != Some(precise) || wheel.phase().contains(NSEventPhase::Began))
                && view
                    .load()
                    .and_then(|v| v.window())
                    .is_some_and(|w| w.windowNumber() == wheel.windowNumber())
            {
                // Update WebKit before returning this same event to AppKit.
                actions::Target::run(&view, &format!("window.desktopPrecise={precise}"));
                last.set(Some(precise));
            }
            event.as_ptr()
        });
        // SAFETY: the retained monitor is removed when this editor closes.
        let token = unsafe {
            NSEvent::addLocalMonitorForEventsMatchingMask_handler(
                NSEventMask::ScrollWheel,
                &monitor,
            )
        };
        Ok(Self(token.ok_or("Cannot install wheel monitor")?))
    }
}

impl Drop for Wheel {
    fn drop(&mut self) {
        // SAFETY: this is the token AppKit returned for this editor's monitor.
        unsafe { NSEvent::removeMonitor(&self.0) };
    }
}
