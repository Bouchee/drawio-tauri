use super::storage;
use crate::Files;
#[path = "../../../src/document/snapshots.rs"]
mod snapshots;
pub use snapshots::{Draft, Snapshot};

#[tauri::command]
pub fn file_drafts(
    window: tauri::WebviewWindow,
    store: tauri::State<crate::Store>,
    id: usize,
) -> Result<Vec<serde_json::Value>, String> {
    let mut map = store.lock().unwrap();
    let files = crate::editor(&mut map, &window)?;
    files.file_drafts(id, |_| true)
}

#[tauri::command]
pub fn choose_draft(
    window: tauri::WebviewWindow,
    store: tauri::State<crate::Store>,
    index: Option<usize>,
    restore: bool,
) -> Result<(), String> {
    let mut map = store.lock().unwrap();
    let files = crate::editor(&mut map, &window)?;
    files.choose_draft(index, restore)
}
