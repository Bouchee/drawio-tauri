use tauri::WebviewWindow;

#[path = "../../../../src/platform/macos/pointer/actions.rs"]
mod actions;
pub use actions::install;

impl actions::Target for WebviewWindow {
    fn focused(&self) -> bool {
        self.is_focused().unwrap_or(false)
    }

    fn run(&self, script: &str) {
        let _ = self.eval(script);
    }
}

#[tauri::command]
pub fn image_menu(window: WebviewWindow, labels: Vec<String>, token: u32) {
    actions::request(window, labels, token);
}
