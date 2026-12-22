use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Seek, Write},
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
            let file = fs::File::open(&path)?;
            if file.try_lock().is_ok() {
                drafts.push(Self { path, file })
            }
        }
        Ok(drafts)
    }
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
