//! A document handle owns the last snapshot observed by this editor.
use super::{
    storage::{backup_path, commit, snapshot, stamp, Version},
    Files,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{fs, io, path::PathBuf, time::UNIX_EPOCH};

#[derive(serde::Serialize)]
pub(crate) struct Entry {
    pub(crate) id: usize,
    pub(crate) path: PathBuf,
    pub(crate) name: String,
}
pub(crate) struct Document {
    pub(crate) path: PathBuf,
    stamp: Option<Version>,
    pub(super) baseline: Option<Vec<u8>>,
    // Keep the File API descriptor stable across metadata-only cloud replacements.
    pub(super) modified: u64,
    pub(super) backup: bool,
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

impl Files {
    pub(crate) fn register(&mut self, path: PathBuf) -> Result<Entry, String> {
        let path = std::path::absolute(path).map_err(|e| e.to_string())?;
        let (stamp, baseline) = snapshot(&path).map_err(|e| e.to_string())?;
        let name = path
            .file_name()
            .ok_or("Missing filename")?
            .to_string_lossy()
            .into_owned();
        let id = self.next_id;
        self.next_id += 1;
        self.docs.insert(
            id,
            Document {
                path: path.clone(),
                modified: modified(&stamp),
                stamp,
                baseline,
                backup: false,
                listed: false,
            },
        );
        Ok(Entry { id, name, path })
    }

    pub(crate) fn document(&mut self, id: usize) -> Result<&mut Document, String> {
        self.docs
            .get_mut(&id)
            .ok_or_else(|| "Unknown document".into())
    }

    pub(super) fn release(&mut self, id: usize) -> Result<(), String> {
        self.docs
            .remove(&id)
            .map(|_| ())
            .ok_or_else(|| "Unknown document".into())
    }

    pub(super) fn reopen(&mut self, id: usize, backup: bool) -> Result<Entry, String> {
        let doc = self.document(id)?;
        if doc.backup {
            return Err("mx:readOnly".into());
        }
        let path = if backup {
            backup_path(&doc.path)
        } else {
            doc.path.clone()
        };
        let name = doc.path.file_name().unwrap().to_string_lossy().into_owned();
        let entry = self.register(path)?;
        let fresh = self.document(entry.id)?;
        if fresh.stamp.is_none() {
            self.docs.remove(&entry.id);
            return Err("mx:fileNotFound".into());
        }
        fresh.backup = backup;
        fresh.listed = true;
        Ok(Entry { name, ..entry })
    }
}

impl Document {
    // Only an explicit refresh adopts external edits. Reads return this handle's snapshot.
    pub(super) fn read(&self) -> serde_json::Value {
        serde_json::json!({"modified":self.modified,"data":STANDARD.encode(self.baseline.as_deref().unwrap_or_default())})
    }

    pub(super) fn changed(&mut self) -> io::Result<bool> {
        if stamp(&self.path)? == self.stamp {
            return Ok(false);
        }
        let (stamp, bytes) = snapshot(&self.path)?;
        if bytes != self.baseline {
            return Ok(true);
        }
        self.stamp = stamp;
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
        self.modified = modified(&self.stamp);
        Ok(())
    }
}

pub(super) fn payload(data: Option<String>, text: Option<String>) -> Result<Vec<u8>, String> {
    let bytes = match (data, text) {
        (None, Some(text)) => text.into_bytes(),
        (Some(data), None) => STANDARD.decode(data).map_err(|e| e.to_string())?,
        _ => return Err("Expected exactly one document payload".into()),
    };
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Write, time::SystemTime};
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
        let doc = files.document(id).unwrap();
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
        let doc = files.document(id).unwrap();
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
        let doc = files.document(id).unwrap();
        let stamp = doc.modified;
        fs::File::options()
            .write(true)
            .open(&path)?
            .set_modified(SystemTime::now())?;
        assert!(!doc.changed()?);
        assert_eq!(doc.modified, stamp);
        replace(b"AAA")?;
        assert!(!doc.changed()?);
        doc.save(b"BBB", true)?;
        let backup = backup_path(&doc.path);
        assert_eq!(fs::read(&backup)?, b"AAA");
        replace(b"CCC")?;
        assert!(doc.changed()?);
        assert!(doc.save(b"DDD", true).is_err());
        assert_eq!(fs::read(&path)?, b"CCC");
        assert_eq!(fs::read(backup)?, b"AAA");
        let fresh = files.reopen(id, false).unwrap();
        assert_eq!(
            files
                .document(fresh.id)
                .unwrap()
                .baseline
                .as_deref()
                .unwrap(),
            b"CCC"
        );
        replace(b"DDD")?;
        assert!(files.document(fresh.id).unwrap().changed()?);
        assert!(files
            .document(fresh.id)
            .unwrap()
            .save(b"EEE", true)
            .is_err());
        let previous = files.reopen(id, true).unwrap();
        assert_eq!(previous.name, "云端.drawio");
        assert_eq!(
            files
                .document(previous.id)
                .unwrap()
                .baseline
                .as_deref()
                .unwrap(),
            b"AAA"
        );
        assert!(files
            .document(previous.id)
            .unwrap()
            .save(b"BBB", true)
            .is_err());
        assert!(files.reopen(previous.id, false).is_err());
        fs::remove_file(&path)?;
        assert!(files.document(id).unwrap().changed()?);
        assert!(files.document(id).unwrap().save(b"BBB", true).is_err());
        assert!(files.reopen(id, false).is_err());
        Ok(())
    }
}
