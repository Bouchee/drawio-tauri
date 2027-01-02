pub(crate) mod dialogs;
pub(crate) mod draft;
pub(crate) mod library;
#[path = "../../../shared/rust/storage.rs"]
pub(crate) mod storage;

use super::{drafts, editor, Entry, Files, Store};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::time::UNIX_EPOCH;
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
#[cfg(test)]
use std::{io::Write, time::SystemTime};
use storage::{backup_path, commit, snapshot, stamp, Version};
use tauri::{AppHandle, Manager, State, WebviewWindow};

pub(crate) struct Prepared {
    path: PathBuf,
    stamp: Option<Version>,
    baseline: Option<Vec<u8>>,
}

pub(crate) struct Document {
    pub(crate) path: PathBuf,
    stamp: Option<Version>,
    baseline: Option<Vec<u8>>,
    pending: Option<(Option<Version>, Option<Vec<u8>>)>,
    // Keep the File API descriptor stable across metadata-only cloud replacements.
    modified: u64,
    backup: bool,
    pub(crate) listed: bool,
}

fn modified(version: &Option<Version>) -> u64 {
    version
        .as_ref()
        .map(|v| v.modified)
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(crate) fn prepare(path: PathBuf) -> Result<Prepared, String> {
    let path = std::path::absolute(path).map_err(|e| e.to_string())?;
    let (stamp, baseline) = snapshot(&path).map_err(|e| e.to_string())?;
    Ok(Prepared {
        path,
        stamp,
        baseline,
    })
}

pub(crate) fn doc_handle(
    store: &Store,
    window: &WebviewWindow,
    id: usize,
) -> Result<Arc<Mutex<Document>>, String> {
    let mut map = store.lock().unwrap();
    editor(&mut map, window)?.document(id)
}

impl Files {
    pub(crate) fn insert(
        &mut self,
        prepared: Prepared,
        name: Option<String>,
        backup: bool,
        listed: bool,
    ) -> Result<Entry, String> {
        let name = match name {
            Some(name) => name,
            None => prepared
                .path
                .file_name()
                .ok_or("Missing filename")?
                .to_string_lossy()
                .into_owned(),
        };
        let id = self.next_id;
        self.next_id += 1;
        let path = prepared.path;
        self.docs.insert(
            id,
            Arc::new(Mutex::new(Document {
                path: path.clone(),
                modified: modified(&prepared.stamp),
                stamp: prepared.stamp,
                baseline: prepared.baseline,
                pending: None,
                backup,
                listed,
            })),
        );
        Ok(Entry { id, name, path })
    }

    pub(crate) fn register(&mut self, path: PathBuf) -> Result<Entry, String> {
        self.insert(prepare(path)?, None, false, false)
    }

    pub(crate) fn document(&self, id: usize) -> Result<Arc<Mutex<Document>>, String> {
        self.docs
            .get(&id)
            .cloned()
            .ok_or_else(|| "Unknown document".into())
    }

    fn release(&mut self, id: usize) -> Result<(), String> {
        self.docs
            .remove(&id)
            .map(|_| ())
            .ok_or_else(|| "Unknown document".into())
    }

    #[cfg(test)]
    fn reopen(&mut self, id: usize, backup: bool) -> Result<Entry, String> {
        let handle = self.document(id)?;
        let (prepared, name) = reopen_prepared(&handle, backup)?;
        self.insert(prepared, Some(name), backup, true)
    }
}

fn reopen_prepared(doc: &Arc<Mutex<Document>>, backup: bool) -> Result<(Prepared, String), String> {
    let mut doc = doc.lock().unwrap();
    if doc.backup {
        return Err("mx:readOnly".into());
    }
    let name = doc.path.file_name().unwrap().to_string_lossy().into_owned();
    let prepared = if backup {
        prepare(backup_path(&doc.path))?
    } else if let Some((pending_stamp, pending_bytes)) = doc.pending.take() {
        if stamp(&doc.path).map_err(|e| e.to_string())? == pending_stamp {
            Prepared {
                path: doc.path.clone(),
                stamp: pending_stamp,
                baseline: pending_bytes,
            }
        } else {
            prepare(doc.path.clone())?
        }
    } else {
        prepare(doc.path.clone())?
    };
    if prepared.stamp.is_none() {
        return Err("mx:fileNotFound".into());
    }
    Ok((prepared, name))
}

impl Document {
    fn changed(&mut self) -> io::Result<bool> {
        if stamp(&self.path)? == self.stamp {
            self.pending = None;
            return Ok(false);
        }
        let (stamp, bytes) = snapshot(&self.path)?;
        if bytes != self.baseline {
            self.pending = Some((stamp, bytes));
            return Ok(true);
        }
        self.stamp = stamp;
        self.pending = None;
        Ok(false)
    }

    pub(crate) fn writable(&self) -> bool {
        if self.backup {
            return false;
        }
        match fs::metadata(&self.path) {
            Ok(meta) => {
                meta.is_file()
                    && !meta.permissions().readonly()
                    && fs::OpenOptions::new().write(true).open(&self.path).is_ok()
            }
            Err(err) => err.kind() == io::ErrorKind::NotFound && self.baseline.is_none(),
        }
    }

    pub(crate) fn save(&mut self, bytes: &[u8], keep_backup: bool) -> io::Result<()> {
        if self.backup {
            return Err(io::Error::other("mx:readOnly"));
        }
        if self.path.is_file() && !self.writable() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "mx:errorSavingFileForbidden",
            ));
        }
        let written = commit(&self.path, self.baseline.as_deref(), bytes, keep_backup)?;
        self.baseline = Some(bytes.to_owned());
        self.stamp = Some(written);
        self.pending = None;
        self.modified = modified(&self.stamp);
        Ok(())
    }
}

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
    if doc.backup || doc.listed || doc.baseline.is_none() {
        return;
    }
    let path = &doc.path;
    if crate::format::classify(path).is_none() {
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
    let prepared = prepare(path)?;
    editor(&mut store.lock().unwrap(), &window)?.insert(prepared, None, false, false)
}

#[tauri::command]
pub(crate) fn read_document(
    skip_recent: Option<bool>,
    id: usize,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<serde_json::Value, String> {
    let handle = doc_handle(&store, &window, id)?;
    let mut doc = handle.lock().unwrap();
    if skip_recent != Some(true) {
        remember(&window, &mut doc);
    }
    // Each handle reads its own snapshot. Only explicit refresh can adopt external edits.
    Ok(
        serde_json::json!({"modified":doc.modified,"data":STANDARD.encode(doc.baseline.as_deref().unwrap_or_default())}),
    )
}
#[tauri::command]
pub(crate) fn write_document(
    id: usize,
    data: Option<String>,
    text: Option<String>,
    backup: Option<bool>,
    save_as: Option<bool>,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<u64, String> {
    let bytes = match (data, text) {
        (None, Some(text)) => text.into_bytes(),
        (Some(data), None) => STANDARD.decode(data).map_err(|e| e.to_string())?,
        _ => return Err("Expected exactly one document payload".into()),
    };
    let handle = doc_handle(&store, &window, id)?;
    let launch = window.state::<crate::platform::Launch>();
    let policy = &launch.settings.desktop["desktop.backup"];
    let backup = if policy["locked"] == true {
        policy["value"].as_bool()
    } else {
        backup
    };
    let mut doc = handle.lock().unwrap();
    if launch.settings.protects(&doc.path) {
        return Err("mx:readOnly".into());
    }
    doc.save(&bytes, backup.unwrap_or(true))
        .map_err(|e| e.to_string())?;
    if save_as == Some(true) {
        remember(&window, &mut doc);
    }
    Ok(doc.modified)
}
#[tauri::command]
pub(crate) fn changed(
    id: usize,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<bool, String> {
    let handle = doc_handle(&store, &window, id)?;
    let result = handle.lock().unwrap().changed().map_err(|e| e.to_string());
    result
}
#[tauri::command]
pub(crate) fn refresh_document(
    id: usize,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<Entry, String> {
    let handle = doc_handle(&store, &window, id)?;
    let (prepared, name) = reopen_prepared(&handle, false)?;
    editor(&mut store.lock().unwrap(), &window)?.insert(prepared, Some(name), false, true)
}
#[tauri::command]
pub(crate) fn backup_document(
    id: usize,
    window: WebviewWindow,
    store: State<Store>,
) -> Result<Entry, String> {
    let handle = doc_handle(&store, &window, id)?;
    let (prepared, name) = reopen_prepared(&handle, true)?;
    editor(&mut store.lock().unwrap(), &window)?.insert(prepared, Some(name), true, true)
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
    fn released_documents_leave_no_slots_or_reusable_ids() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.pdf");
        fs::write(&path, vec![0; 1024 * 1024]).unwrap();
        let mut files = Files::default();
        let active = files.register(path.clone()).unwrap();
        for _ in 0..16 {
            let entry = files.register(path.clone()).unwrap();
            assert!(files.reopen(entry.id, true).is_err());
            files.release(entry.id).unwrap();
            assert_eq!(files.docs.len(), 1);
            assert!(files.document(entry.id).is_err());
            assert!(files.release(entry.id).is_err());
        }
        let next = files.register(path).unwrap();
        assert!(next.id > 16);
        assert!(files.document(1).is_err());
        assert!(files.document(active.id).is_ok());
    }

    #[test]
    fn committed_version_tracks_the_written_file() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("saved.drawio");
        let mut files = Files::default();
        let id = files.register(path.clone()).unwrap().id;
        let handle = files.document(id).unwrap();
        let mut doc = handle.lock().unwrap();
        doc.save(b"first", false)?;
        assert_eq!(doc.modified, modified(&stamp(&path)?));
        assert!(!doc.changed()?);
        doc.save(b"second", true)?;
        fs::remove_file(&path)?;
        assert!(doc.changed()?);
        fs::write(&path, b"external")?;
        assert!(doc.changed()?);
        assert!(doc.save(b"stale", false).is_err());
        assert_eq!(fs::read(path)?, b"external");
        Ok(())
    }

    #[test]
    fn readonly_document_cannot_be_replaced() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("locked.drawio");
        fs::write(&path, b"original")?;
        let mut files = Files::default();
        let id = files.register(path.clone()).unwrap().id;
        let handle = files.document(id).unwrap();
        let mut doc = handle.lock().unwrap();
        assert!(doc.writable());
        let original = fs::metadata(&path)?.permissions();
        let mut locked = original.clone();
        locked.set_readonly(true);
        fs::set_permissions(&path, locked)?;
        assert!(!doc.writable());
        assert!(doc.save(b"changed", false).is_err());
        fs::set_permissions(&path, original)?;
        assert_eq!(fs::read(path)?, b"original");
        Ok(())
    }

    #[test]
    fn cloud_replacement_checks_content_and_preserves_backup() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("云端.drawio");
        let replace = |bytes: &[u8]| -> io::Result<()> {
            let mut tmp = tempfile::NamedTempFile::new_in(dir.path())?;
            tmp.write_all(bytes)?;
            tmp.as_file().set_modified(UNIX_EPOCH)?;
            tmp.persist(&path)?;
            Ok(())
        };
        replace(b"AAA")?;
        let mut files = Files::default();
        let id = files.register(path.clone()).unwrap().id;
        let handle = files.document(id).unwrap();
        let (stamp_val, backup) = {
            let mut doc = handle.lock().unwrap();
            let stamp_val = doc.modified;
            fs::File::options()
                .write(true)
                .open(&path)?
                .set_modified(SystemTime::now())?;
            assert!(!doc.changed()?);
            assert_eq!(doc.modified, stamp_val);
            replace(b"AAA")?;
            assert!(!doc.changed()?);
            doc.save(b"BBB", true)?;
            let backup = backup_path(&doc.path);
            assert_eq!(fs::read(&backup)?, b"AAA");
            replace(b"CCC")?;
            assert!(doc.changed()?);
            assert!(doc.pending.is_some());
            assert!(doc.save(b"DDD", true).is_err());
            assert_eq!(fs::read(&path)?, b"CCC");
            assert_eq!(fs::read(&backup)?, b"AAA");
            (stamp_val, backup)
        };
        let _ = (stamp_val, backup);
        let fresh = files.reopen(id, false).unwrap();
        assert!(handle.lock().unwrap().pending.is_none());
        let fresh_handle = files.document(fresh.id).unwrap();
        assert_eq!(
            fresh_handle.lock().unwrap().baseline.as_deref().unwrap(),
            b"CCC"
        );
        replace(b"DDD")?;
        assert!(fresh_handle.lock().unwrap().changed()?);
        assert!(fresh_handle.lock().unwrap().save(b"EEE", true).is_err());
        let previous = files.reopen(id, true).unwrap();
        assert_eq!(previous.name, "云端.drawio");
        let prev_handle = files.document(previous.id).unwrap();
        assert_eq!(
            prev_handle.lock().unwrap().baseline.as_deref().unwrap(),
            b"AAA"
        );
        assert!(prev_handle.lock().unwrap().save(b"BBB", true).is_err());
        assert!(files.reopen(previous.id, false).is_err());
        fs::remove_file(&path)?;
        assert!(handle.lock().unwrap().changed()?);
        assert!(handle.lock().unwrap().save(b"BBB", true).is_err());
        assert!(files.reopen(id, false).is_err());
        Ok(())
    }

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
