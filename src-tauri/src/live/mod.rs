#[path = "../../../src/live/ipc/mod.rs"]
mod ipc;
#[path = "../../../src/live/server.rs"]
mod server;

use std::{io, sync::Mutex};
use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct Focus(pub Mutex<Vec<String>>);

impl Focus {
    pub fn record(&self, label: &str) {
        let mut order = self.0.lock().unwrap();
        order.retain(|old| old != label);
        order.push(label.to_owned());
    }
}

pub fn start(app: AppHandle) -> io::Result<()> {
    app.manage(server::start(app.clone())?);
    Ok(())
}

impl server::Host for AppHandle {
    fn dispatch(&self, script: String, _write: bool, reply: server::Reply) -> Result<(), String> {
        let label = self
            .state::<Focus>()
            .0
            .lock()
            .unwrap()
            .last()
            .cloned()
            .ok_or("Focus an editor window first")?;
        let editor = self.get_webview_window(&label).ok_or("Editor closed")?;
        editor
            .eval_with_callback(script, move |value| {
                let _ = reply.send(Ok(value));
            })
            .map_err(|e| e.to_string())
    }
}
