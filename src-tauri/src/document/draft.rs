use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
pub struct Snapshot {
    pub title: String,
    pub xml: String,
}

// Keep a lock on the current inode so another running instance skips live drafts.
pub struct Draft {
    path: PathBuf,
    file: fs::File,
}
impl Draft {
    pub fn load(current: &mut Option<Self>) -> io::Result<Option<Snapshot>> {
        // A failed recovery must not bind the unread file to a blank editor.
        let Some(mut draft) = current.take() else {
            return Ok(None);
        };
        draft.file.rewind()?;
        let data = serde_json::from_reader(&draft.file)?;
        *current = Some(draft);
        Ok(Some(data))
    }
    pub fn clear(current: &mut Option<Self>) -> io::Result<()> {
        if let Some(draft) = current {
            // Keep the lock and path available for a retry if removal fails.
            match fs::remove_file(&draft.path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => *current = None,
            }
        }
        Ok(())
    }
    pub fn write(dir: &Path, current: &mut Option<Self>, data: Snapshot) -> io::Result<()> {
        fs::create_dir_all(dir)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        serde_json::to_writer(&mut tmp, &data)?;
        tmp.flush()?;
        tmp.as_file().sync_all()?;
        tmp.as_file().try_lock().map_err(io::Error::from)?;
        // Windows cannot replace a locked draft. Publish the new snapshot first.
        let previous = current.as_ref().filter(|_| cfg!(unix));
        let path = previous.map(|d| d.path.clone()).unwrap_or_else(|| {
            dir.join(format!(
                "{}.json",
                tmp.path().file_name().unwrap().to_string_lossy()
            ))
        });
        let file = if previous.is_some() {
            tmp.persist(&path)?
        } else {
            tmp.persist_noclobber(&path)?
        };
        #[cfg(windows)]
        if let Err(error) = Self::clear(current) {
            drop(file);
            fs::remove_file(path)?;
            return Err(error);
        }
        *current = Some(Self { path, file });
        Ok(())
    }
    pub fn write_named(path: &Path, current: &mut Option<Self>, xml: &str) -> io::Result<()> {
        let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        tmp.write_all(xml.as_bytes())?;
        tmp.as_file().sync_all()?;
        tmp.as_file().try_lock().map_err(io::Error::from)?;
        let stem = super::storage::backup_path(path).with_extension("");
        // Publish before releasing the previous lock, including on Windows.
        for n in 0..10000 {
            let mut name = stem.as_os_str().to_owned();
            if n > 0 {
                name.push(format!("_{n}"));
            }
            name.push(".dtmp");
            let dest = PathBuf::from(name);
            match tmp.persist_noclobber(&dest) {
                Ok(file) => {
                    #[cfg(windows)]
                    super::storage::hide_sidecar(&dest);
                    if let Err(error) = Self::clear(current) {
                        drop(file);
                        fs::remove_file(dest)?;
                        return Err(error);
                    }
                    *current = Some(Self { path: dest, file });
                    return Ok(());
                }
                Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => tmp = e.file,
                Err(e) => return Err(e.error),
            }
        }
        Err(io::Error::other("Too many drafts"))
    }
    fn named(path: &Path) -> io::Result<Vec<(Self, serde_json::Value)>> {
        let stem = super::storage::backup_path(path).with_extension("");
        let prefix = stem.file_name().unwrap().to_string_lossy();
        let mut result = vec![];
        for entry in fs::read_dir(path.parent().ok_or(io::ErrorKind::InvalidInput)?)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(suffix) = name
                .to_str()
                .and_then(|s| s.strip_prefix(prefix.as_ref()))
                .and_then(|s| s.strip_suffix(".dtmp"))
            else {
                continue;
            };
            if !(suffix.is_empty()
                || suffix
                    .strip_prefix('_')
                    .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())))
                || !entry.file_type()?.is_file()
            {
                continue;
            }
            let path = entry.path();
            let Ok(mut file) = fs::File::open(&path) else {
                continue;
            };
            if file.try_lock().is_err() {
                continue;
            }
            let mut data = String::new();
            if file.read_to_string(&mut data).is_err() || !data.trim_start().starts_with('<') {
                continue;
            }
            let meta = file.metadata()?;
            let millis = |t: io::Result<std::time::SystemTime>| {
                t.ok()
                    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                    .unwrap_or_default()
                    .as_millis() as u64
            };
            result.push((Self{file,path},serde_json::json!({"data":data,"created":millis(meta.created()),"modified":millis(meta.modified())})));
        }
        result.sort_by_key(|(_, value)| std::cmp::Reverse(value["modified"].as_u64()));
        Ok(result)
    }
    pub fn recover(dir: &Path) -> io::Result<Vec<Self>> {
        if !dir.exists() {
            return Ok(vec![]);
        }
        let mut drafts = Vec::new();
        for item in fs::read_dir(dir)? {
            let item = item?;
            let path = item.path();
            if !item.file_type()?.is_file() || path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let file = match fs::File::open(&path) {
                Ok(file) => file,
                Err(error) => {
                    eprintln!("Cannot open recovery draft {}: {error}", path.display());
                    continue;
                }
            };
            if file.try_lock().is_ok() {
                drafts.push(Self { path, file })
            }
        }
        Ok(drafts)
    }
}
fn store_candidates(
    map: &mut std::collections::HashMap<String, crate::Files>,
    label: &str,
    id: usize,
    handle: &std::sync::Arc<std::sync::Mutex<super::Document>>,
    locks: Vec<Draft>,
) -> Result<(), String> {
    let files = map.get_mut(label).ok_or_else(|| "Unknown editor".to_owned())?;
    let current = files.document(id)?;
    if !std::sync::Arc::ptr_eq(&current, handle) {
        return Err("Unknown document".into());
    }
    files.candidates = locks;
    Ok(())
}

#[tauri::command]
pub fn file_drafts(
    window: tauri::WebviewWindow,
    store: tauri::State<crate::Store>,
    id: usize,
) -> Result<Vec<serde_json::Value>, String> {
    let (handle, path) = {
        let mut map = store.lock().unwrap();
        let files = crate::editor(&mut map, &window)?;
        files.candidates.clear();
        let handle = files.document(id)?;
        let path = handle.lock().unwrap().path.clone();
        (handle, path)
    };
    let found = Draft::named(&path).map_err(|e| e.to_string())?;
    let (locks, values) = found.into_iter().unzip();
    let mut map = store.lock().unwrap();
    store_candidates(&mut map, window.label(), id, &handle, locks)?;
    Ok(values)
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
    let mut list = std::mem::take(&mut files.candidates);
    if let Some(i) = index {
        if i >= list.len() {
            return Err("Unknown draft".into());
        }
        let mut selected = Some(list.swap_remove(i));
        if restore {
            if files.draft.is_some() {
                return Err("Editor already has a draft".into());
            }
            files.draft = selected;
        } else {
            Draft::clear(&mut selected).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[test]
fn sibling_drafts_are_xml_and_isolated() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("图.drawio");
    let mut a = None;
    let mut b = None;
    Draft::write_named(&path, &mut a, "<mxfile/>")?;
    assert!(dir.path().join(".$图.drawio.dtmp").exists());
    Draft::write_named(&path, &mut b, "<mxfile/>")?;
    assert!(Draft::named(&path)?.is_empty());
    Draft::write_named(&path, &mut a, "<mxGraphModel/>")?;
    drop(a);
    let found = Draft::named(&path)?;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].1["data"], "<mxGraphModel/>");
    Draft::clear(&mut b)?;
    Ok(())
}
#[test]
fn recovers_only_closed_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let mut draft = None;
    for xml in ["one", "two"] {
        Draft::write(
            dir.path(),
            &mut draft,
            Snapshot {
                title: "中文".into(),
                xml: xml.into(),
            },
        )
        .unwrap();
        assert!(Draft::recover(dir.path()).unwrap().is_empty());
    }
    drop(draft);
    let mut restored = Draft::recover(dir.path()).unwrap().pop();
    for _ in 0..2 {
        assert_eq!(Draft::load(&mut restored).unwrap().unwrap().xml, "two");
    }
    let path = restored.as_ref().unwrap().path.clone();
    let moved = dir.path().join("moved");
    fs::rename(&path, &moved).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(Draft::clear(&mut restored).is_err());
    assert!(restored.is_some());
    fs::remove_dir(&path).unwrap();
    fs::rename(moved, path).unwrap();
    Draft::clear(&mut restored).unwrap();
    assert!(restored.is_none());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn malformed_draft_is_detached_and_kept() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("broken.json");
    fs::write(&path, b"{").unwrap();
    let mut draft = Draft::recover(dir.path()).unwrap().pop();
    assert!(Draft::load(&mut draft).is_err());
    assert!(draft.is_none());
    assert_eq!(fs::read(path).unwrap(), b"{");
}

#[test]
fn unreadable_draft_does_not_block_recovery() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let broken = dir.path().join("blocked.json");
    fs::write(&broken, b"keep")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&broken, fs::Permissions::from_mode(0o000))?;
        if fs::File::open(&broken).is_ok() {
            return Ok(()); // A privileged test runner can bypass permissions.
        }
    }
    #[cfg(windows)]
    let guard = {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&broken)?
    };
    let good = dir.path().join("good.json");
    fs::write(&good, br#"{"title":"good","xml":"<mxfile/>"}"#)?;
    let found = Draft::recover(dir.path())?;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path, good);
    #[cfg(windows)]
    drop(guard);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&broken, fs::Permissions::from_mode(0o600))?;
    }
    assert_eq!(fs::read(broken)?, b"keep");
    Ok(())
}

#[test]
fn store_candidates_rejects_closed_window_or_replaced_document() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("sample.drawio");
    let insert_doc = |files: &mut crate::Files| {
        files
            .insert(
                super::Prepared {
                    path: path.clone(),
                    stamp: None,
                    baseline: None,
                },
                None,
                false,
                false,
            )
            .unwrap()
            .id
    };
    let make_draft = |name: &str| -> io::Result<Draft> {
        let file_path = dir.path().join(name);
        let file = fs::File::create(&file_path)?;
        Ok(Draft {
            path: file_path,
            file,
        })
    };
    let mut map = std::collections::HashMap::new();
    let mut files = crate::Files::default();
    let id = insert_doc(&mut files);
    let handle = files.document(id).unwrap();
    map.insert("main".into(), files);

    assert!(store_candidates(&mut map, "gone", id, &handle, vec![make_draft("a.json")?]).is_err());

    store_candidates(&mut map, "main", id, &handle, vec![make_draft("b.json")?]).unwrap();
    assert_eq!(map["main"].candidates.len(), 1);

    let files = map.get_mut("main").unwrap();
    let replacement_id = insert_doc(files);
    let replacement = files.document(replacement_id).unwrap();
    files.docs.insert(id, replacement);
    assert!(store_candidates(&mut map, "main", id, &handle, vec![make_draft("c.json")?]).is_err());
    assert_eq!(map["main"].candidates.len(), 1);
    Ok(())
}
