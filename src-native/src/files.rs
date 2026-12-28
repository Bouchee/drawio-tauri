//! Only startup arguments and the system picker can grant document handles.
#[path = "../../src-tauri/src/document/handles.rs"]
mod handles;
#[path = "../../src-tauri/src/document/picker.rs"]
mod picker;
#[path = "../../src-tauri/src/document/snapshots.rs"]
mod snapshots;
#[path = "../../src-tauri/src/document/storage.rs"]
pub(crate) mod storage;

use crate::{ipc, validate_svg};
use handles::{Document, Entry};
use serde::Deserialize;
use serde_json::{json, Value};
use snapshots::Draft;
pub use snapshots::Snapshot;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

#[derive(Default)]
pub struct Files {
    docs: HashMap<usize, Document>,
    next_id: usize,
    pending: Option<Entry>,
    copy: Option<Snapshot>,
    restored: Option<Snapshot>,
    draft: Option<Draft>,
    candidates: Vec<Draft>,
    #[cfg(debug_assertions)]
    picks: Option<std::collections::VecDeque<Option<PathBuf>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Purpose {
    Open,
    Save,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pick {
    purpose: Purpose,
    source: Option<usize>,
    name: Option<String>,
    filters: Vec<picker::Filter>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Write {
    id: usize,
    text: Option<String>,
    data: Option<String>,
    backup: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Checkpoint {
    data: Option<Snapshot>,
    source: Option<usize>,
    preserve: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    index: Option<usize>,
    restore: bool,
}

fn draft_dir() -> Result<PathBuf, String> {
    if let Some(root) = std::env::var_os("DRAWIO_NATIVE_DATA_DIR") {
        let root = PathBuf::from(root);
        if !root.is_absolute() {
            return Err("Expected an absolute data directory".into());
        }
        return Ok(root.join("drafts"));
    }
    #[cfg(windows)]
    let root = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let root = std::env::home_dir().map(|dir| dir.join("Library/Application Support"));
    Ok(root
        .ok_or("Missing application data directory")?
        .join("io.github.bouchee.drawio.native/drafts"))
}

fn is_diagram(xml: &str) -> bool {
    roxmltree::Document::parse(xml).is_ok_and(|doc| {
        matches!(
            doc.root_element().tag_name().name(),
            "mxfile" | "mxGraphModel"
        )
    })
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

impl Files {
    pub fn new(path: Option<PathBuf>) -> crate::Result<Self> {
        let mut files = Self::default();
        if let Some(path) = path {
            files.pending = Some(files.select(path, false)?);
        }
        #[cfg(debug_assertions)]
        if let Some(dir) = std::env::var_os("DRAWIO_TEST_DIR").map(PathBuf::from) {
            let queue = dir.join("picks.json");
            if queue.is_file() {
                let mut picks: std::collections::VecDeque<Option<PathBuf>> =
                    serde_json::from_reader(std::fs::File::open(queue)?)?;
                for name in picks.iter_mut().flatten() {
                    if name.file_name() != Some(name.as_os_str())
                        || name.to_string_lossy().contains([':', '/', '\\'])
                    {
                        return Err("Invalid test filename".into());
                    }
                    *name = dir.join(&*name);
                }
                files.picks = Some(picks);
            }
        }
        Ok(files)
    }

    pub fn copy(snapshot: Option<Snapshot>) -> crate::Result<Self> {
        if snapshot.as_ref().is_some_and(|s| !is_diagram(&s.xml)) {
            return Err("Invalid diagram copy".into());
        }
        let mut files = Self::new(None)?;
        files.copy = snapshot;
        Ok(files)
    }

    pub fn recover() -> crate::Result<Vec<Self>> {
        Self::recover_from(&draft_dir()?)
    }

    fn recover_from(dir: &Path) -> crate::Result<Vec<Self>> {
        let mut windows = Vec::new();
        for draft in Draft::recover(dir)? {
            let mut files = Self::new(None)?;
            files.draft = Some(draft);
            // Leave malformed drafts on disk without attaching them to a blank window.
            match Draft::load(&mut files.draft) {
                Ok(Some(s)) if is_diagram(&s.xml) => {
                    files.restored = Some(s);
                    windows.push(files);
                }
                _ => eprintln!("Could not read a recovery draft. The file was kept."),
            }
        }
        Ok(windows)
    }

    pub fn ready(&mut self) -> Value {
        json!({"entry":self.pending.take(),"copy":self.copy.take(),"draft":self.restored.take()})
    }

    pub fn select(&mut self, path: PathBuf, save: bool) -> Result<Entry, String> {
        if path.to_str().is_none()
            || !matches!(extension(&path).as_str(), "drawio" | "xml" | "png" | "svg")
        {
            return Err("Expected a draw.io, XML, PNG or SVG document".into());
        }
        let entry = self.register(path)?;
        if !save && self.document(entry.id)?.baseline.is_none() {
            self.release(entry.id)?;
            return Err("mx:fileNotFound".into());
        }
        Ok(entry)
    }

    pub fn pick(
        &mut self,
        args: Value,
        window: &tao::window::Window,
        proxy: ipc::Proxy,
        (owner, id): (usize, u64),
        runtime: &tokio::runtime::Runtime,
    ) -> Result<(), String> {
        let Pick {
            purpose,
            source,
            name,
            filters,
        } = serde_json::from_value(args).map_err(|e| e.to_string())?;
        let save = matches!(purpose, Purpose::Save);
        if save != name.is_some()
            || name
                .as_deref()
                .is_some_and(|n| n.chars().any(char::is_control))
        {
            return Err("Invalid picker request".into());
        }
        let mut dialog = rfd::AsyncFileDialog::new().set_parent(window);
        if let Some(id) = source {
            if let Some(dir) = self.document(id)?.path.parent().filter(|d| d.is_dir()) {
                dialog = dialog.set_directory(dir);
            }
        }
        let dialog = picker::configure(dialog, name.as_deref(), filters)?;
        let deliver = move |path| {
            let _ = proxy.send_event((owner, ipc::Message::Picked(id, save, path)));
        };
        #[cfg(debug_assertions)]
        if let Some(picks) = self.picks.as_mut() {
            deliver(picks.pop_front().ok_or("Picker queue exhausted")?);
            return Ok(());
        }
        // AppKit constructs the sheet on the main thread. Only await completion off-thread.
        let finish =
            move |file: Option<rfd::FileHandle>| deliver(file.map(|f| f.path().to_owned()));
        if save {
            let response = dialog.save_file();
            runtime.spawn(async move { finish(response.await) });
        } else {
            let response = dialog.pick_file();
            runtime.spawn(async move { finish(response.await) });
        }
        Ok(())
    }

    pub fn command(&mut self, command: &str, args: Value) -> Result<Value, String> {
        if command == "write_document" {
            let Write {
                id,
                text,
                data,
                backup,
            } = serde_json::from_value(args).map_err(|e| e.to_string())?;
            let doc = self.document(id)?;
            let bytes = handles::payload(data, text)?;
            let valid = match extension(&doc.path).as_str() {
                "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                "svg" => std::str::from_utf8(&bytes).is_ok_and(|text| validate_svg(text).is_ok()),
                "drawio" | "xml" => std::str::from_utf8(&bytes).is_ok_and(is_diagram),
                _ => false,
            };
            if !valid {
                return Err("Document format does not match the filename".into());
            }
            doc.save(&bytes, backup.unwrap_or(true))
                .map_err(|e| e.to_string())?;
            return Ok(json!(doc.modified));
        }
        let id = || -> Result<usize, String> {
            if args.get("path").is_some() {
                return Err("Unexpected path".into());
            }
            args["id"]
                .as_u64()
                .and_then(|id| id.try_into().ok())
                .ok_or_else(|| "Unknown document".into())
        };
        match command {
            "snapshot" => {
                if args.get("data").is_none() {
                    return Err("Missing snapshot data".into());
                }
                let Checkpoint {
                    data,
                    source,
                    preserve,
                } = serde_json::from_value(args).map_err(|e| e.to_string())?;
                if data.as_ref().is_some_and(|s| !is_diagram(&s.xml)) {
                    return Err("Invalid recovery snapshot".into());
                }
                self.snapshot(&draft_dir()?, data, source, preserve)?;
                Ok(Value::Null)
            }
            "file_drafts" => Ok(Value::Array(self.file_drafts(id()?, is_diagram)?)),
            "choose_draft" => {
                let Choice { index, restore } =
                    serde_json::from_value(args).map_err(|e| e.to_string())?;
                self.choose_draft(index, restore)?;
                Ok(Value::Null)
            }
            "read_document" => Ok(self.document(id()?)?.read()),
            "writable" => Ok(json!(self.document(id()?)?.writable())),
            "release_document" => {
                self.release(id()?)?;
                Ok(Value::Null)
            }
            "changed" => self
                .document(id()?)?
                .changed()
                .map(Value::Bool)
                .map_err(|e| e.to_string()),
            "refresh_document" | "backup_document" => {
                Ok(json!(self.reopen(id()?, command == "backup_document")?))
            }
            _ => crate::shared_command(command, &args),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_keeps_damaged_and_active_drafts_separate() -> crate::Result<()> {
        let dir = tempfile::tempdir()?;
        let broken = dir.path().join("broken.json");
        std::fs::write(&broken, r#"{"title":"broken","xml":"<bad"}"#)?;
        let mut current = None;
        Draft::write(
            dir.path(),
            &mut current,
            Snapshot {
                title: "未命名".into(),
                xml: "<mxGraphModel/>".into(),
            },
        )?;
        assert!(Files::recover_from(dir.path())?.is_empty());
        drop(current);
        let mut recovered = Files::recover_from(dir.path())?;
        assert_eq!(recovered.len(), 1);
        let files = &mut recovered[0];
        assert_eq!(files.ready()["draft"]["title"], "未命名");
        assert!(files.ready()["draft"].is_null());
        assert!(files
            .command("snapshot", json!({"path":broken,"data":null}))
            .is_err());
        assert!(Files::recover_from(dir.path())?.is_empty());
        files.command("snapshot", json!({"data":null}))?;
        assert_eq!(std::fs::read_dir(dir.path())?.count(), 1);
        assert!(broken.exists());
        Ok(())
    }

    #[test]
    fn draft_choices_are_locked_to_the_requesting_window() -> crate::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("项目.drawio");
        std::fs::write(&path, b"<mxGraphModel/>")?;
        let mut files = Files::default();
        let mut other = Files::default();
        let id = files.select(path.clone(), false)?.id;
        assert_eq!(id, other.select(path, false)?.id);
        let request = json!({"id":id});
        let choose = json!({"index":0,"restore":true});
        let xml = "<mxGraphModel><root/></mxGraphModel>";
        files.command(
            "snapshot",
            json!({"source":id,"data":{"title":"项目","xml":xml}}),
        )?;
        assert_eq!(other.command("file_drafts", request.clone())?, json!([]));
        drop(files);
        assert_eq!(other.command("file_drafts", request)?[0]["data"], xml);
        assert!(Files::default()
            .command("choose_draft", choose.clone())
            .is_err());
        other.command("choose_draft", choose)?;
        other.command("snapshot", json!({"data":null}))?;
        assert_eq!(std::fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }

    #[test]
    fn only_bound_targets_can_be_written_and_new_files_cannot_be_clobbered() -> crate::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("项目 图纸.drawio");
        let mut files = Files::default();
        assert!(files.select(path.clone(), false).is_err());
        let id = files.select(path.clone(), true)?.id;
        let text = "<mxGraphModel/>";
        for invalid in [
            json!({"id":id,"text":text,"path":path}),
            json!({"id":id,"text":text,"data":"QQ=="}),
            json!({"id":id,"data":"?"}),
            json!({"id":id,"text":"<svg/>"}),
        ] {
            assert!(files.command("write_document", invalid).is_err());
        }
        assert!(!path.exists());
        std::fs::write(&path, b"external")?;
        let write = json!({"id":id,"text":text});
        assert!(files.command("write_document", write.clone()).is_err());
        assert_eq!(std::fs::read(&path)?, b"external");
        files.command("release_document", json!({"id":id}))?;
        std::fs::remove_file(&path)?;
        assert!(files.command("write_document", write).is_err());
        assert!(!path.exists());
        Ok(())
    }
}
