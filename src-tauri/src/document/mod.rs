pub(crate) mod dialogs;
pub(crate) mod draft;
pub(crate) mod library;
#[path = "../../../src/document/storage/mod.rs"]
pub(crate) mod storage;

#[path = "../../../src/document/handles.rs"]
mod handles;
#[path = "../../../src/document/picker.rs"]
mod picker;
use super::{drafts, editor, Files, Store};
pub(crate) use handles::{Document, Entry};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
};
use storage::stamp;
use tauri::{AppHandle, Manager, State, WebviewWindow};
fn recent_path(app: &AppHandle) -> PathBuf {
    drafts(app).with_file_name("recent.json")
}
fn load_recent(path: &Path) -> io::Result<Vec<PathBuf>> {
    if stamp(path)?.is_none() {
        return Ok(vec![]);
    }
    Ok(serde_json::from_reader(fs::File::open(path)?)?)
}
fn update_recent(path: &Path, entry: Option<&Path>) -> io::Result<()> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap();
    let Some(entry) = entry else {
        if stamp(path)?.is_some() {
            fs::remove_file(path)?;
        }
        return Ok(());
    };
    let mut list = load_recent(path)?;
    list.retain(|p| p != entry);
    list.insert(0, entry.to_path_buf());
    list.truncate(12);
    crate::save_json(path, &list, true)
}
fn remember(window: &WebviewWindow, doc: &mut Document) {
    if doc.backup || doc.listed || doc.baseline.is_none() || window.label() == "cli" {
        return;
    }
    let path = &doc.path;
    if !crate::diagram_path(path) {
        return;
    }
    if let Err(error) = update_recent(&recent_path(window.app_handle()), Some(path)) {
        eprintln!("Recent files: {error}");
    } else {
        doc.listed = true;
    }
}

#[tauri::command]
pub(crate) fn recent_files(app: AppHandle) -> Result<Vec<PathBuf>, String> {
    load_recent(&recent_path(&app)).map_err(|e| e.to_string())
}
#[tauri::command]
pub(crate) fn clear_recent(app: AppHandle) -> Result<(), String> {
    update_recent(&recent_path(&app), None).map_err(|e| e.to_string())
}
#[tauri::command]
pub(crate) fn open_recent(
    app: AppHandle,
    window: WebviewWindow,
    store: State<Store>,
    path: PathBuf,
) -> Result<Entry, String> {
    if !load_recent(&recent_path(&app))
        .map_err(|e| e.to_string())?
        .contains(&path)
        || stamp(&path).map_err(|e| e.to_string())?.is_none()
    {
        return Err("mx:fileNotFoundOrDenied".into());
    }
    editor(&mut store.lock().unwrap(), &window)?.register(path)
}

#[tauri::command]
pub(crate) fn read_document(
    library: Option<bool>,
    id: usize,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<serde_json::Value, String> {
    let mut map = store.lock().unwrap();
    let doc = editor(&mut map, &window)?.document(id)?;
    if library != Some(true) {
        remember(&window, doc);
    }
    Ok(doc.read())
}
#[tauri::command]
pub(crate) fn write_document(
    id: usize,
    data: Option<String>,
    text: Option<String>,
    backup: Option<bool>,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<u64, String> {
    let bytes = handles::payload(data, text)?;
    let mut map = store.lock().unwrap();
    let doc = editor(&mut map, &window)?.document(id)?;
    let launch = window.state::<crate::platform::Launch>();
    if launch.settings.protects(&doc.path) {
        return Err("mx:readOnly".into());
    }
    let policy = &launch.settings.desktop["desktop.backup"];
    let backup = if policy["locked"] == true {
        policy["value"].as_bool()
    } else {
        backup
    };
    doc.save(&bytes, backup.unwrap_or(true))
        .map_err(|e| e.to_string())?;
    Ok(doc.modified)
}
#[tauri::command]
pub(crate) fn changed(
    id: usize,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<bool, String> {
    editor(&mut store.lock().unwrap(), &window)?
        .document(id)?
        .changed()
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub(crate) fn refresh_document(
    id: usize,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<Entry, String> {
    editor(&mut store.lock().unwrap(), &window)?.reopen(id, false)
}
#[tauri::command]
pub(crate) fn backup_document(
    id: usize,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<Entry, String> {
    editor(&mut store.lock().unwrap(), &window)?.reopen(id, true)
}
#[tauri::command]
pub(crate) fn release_document(
    id: usize,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<(), String> {
    let mut map = store.lock().unwrap();
    editor(&mut map, &window)?.release(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recent_files_are_ordered_deduplicated_and_clearable() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("recent.json");
        for i in 0..14 {
            update_recent(&path, Some(Path::new(&format!("图纸{i}.drawio"))))?;
        }
        update_recent(&path, Some(Path::new("图纸5.drawio")))?;
        let list = load_recent(&path)?;
        assert_eq!(list.len(), 12);
        assert_eq!(list[0], Path::new("图纸5.drawio"));
        assert_eq!(list[1], Path::new("图纸13.drawio"));
        assert!(!list[1..].contains(&list[0]));
        update_recent(&path, None)?;
        assert!(load_recent(&path)?.is_empty());
        Ok(())
    }
}
