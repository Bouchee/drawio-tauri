use crate::{drafts, editor, Entry, Store};
use std::{
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    io,
    path::{Path, PathBuf},
};
use tauri::{Manager, State, WebviewWindow};

fn registry(window: &WebviewWindow) -> PathBuf {
    drafts(window.app_handle()).with_file_name("libraries.json")
}

fn read(path: &Path) -> io::Result<Vec<PathBuf>> {
    match fs::File::open(path) {
        Ok(file) => Ok(serde_json::from_reader(file)?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

// Serialize registry changes with the same lock as document registration.
fn update(path: &Path, library: &Path, keep: bool) -> io::Result<()> {
    let mut list = read(path)?;
    if list.iter().any(|p| p == library) == keep {
        return Ok(());
    }
    if keep {
        list.push(library.to_owned());
    } else {
        list.retain(|p| p != library);
    }
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut tmp, &list)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

// Distinguish palettes with the same basename without sending paths to the editor.
fn key(path: &Path) -> String {
    let mut hash = DefaultHasher::new();
    path.hash(&mut hash);
    format!("F{:x}", hash.finish())
}

#[tauri::command]
pub(crate) fn remember_library(
    id: usize,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<String, String> {
    let mut map = store.lock().unwrap();
    let doc = editor(&mut map, &window)?.document(id)?;
    update(&registry(&window), &doc.path, true).map_err(|e| e.to_string())?;
    doc.listed = true;
    Ok(key(&doc.path))
}

#[tauri::command]
pub(crate) fn forget_library(
    id: usize,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<(), String> {
    let mut map = store.lock().unwrap();
    let doc = editor(&mut map, &window)?.document(id)?;
    update(&registry(&window), &doc.path, false).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn restore_libraries(
    window: WebviewWindow,
    store: State<Store>,
) -> Result<Vec<(Entry, String)>, String> {
    let mut map = store.lock().unwrap();
    let files = editor(&mut map, &window)?;
    let mut result = Vec::new();
    for path in read(&registry(&window)).map_err(|e| e.to_string())? {
        // Missing cloud documents may come back. Never create them during restoration.
        if path.is_file() {
            let hash = key(&path);
            if let Ok(entry) = files.register(path) {
                files.document(entry.id).unwrap().listed = true;
                result.push((entry, hash));
            }
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn palettes_are_distinct_and_can_be_forgotten() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("libraries.json");
        let first = dir.path().join("a/图形.xml");
        let second = dir.path().join("b/图形.xml");
        assert_ne!(key(&first), key(&second));
        for p in [&first, &second, &first] {
            update(&path, p, true)?;
        }
        assert_eq!(read(&path)?, [first.clone(), second.clone()]);
        update(&path, &first, false)?;
        assert_eq!(read(&path)?, [second]);
        Ok(())
    }
}
