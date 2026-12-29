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
    // A picker export grants one write and never becomes a readable diagram.
    output: Option<OutputTarget>,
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
pub(crate) enum Purpose {
    Open,
    Save,
    Export,
    Image,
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
    Ok(data_dir()?.join("drafts"))
}

pub(crate) fn data_dir() -> Result<PathBuf, String> {
    if let Some(root) = std::env::var_os("DRAWIO_NATIVE_DATA_DIR") {
        let root = PathBuf::from(root);
        if !root.is_absolute() {
            return Err("Expected an absolute data directory".into());
        }
        return Ok(root);
    }
    #[cfg(windows)]
    let root = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let root = std::env::home_dir().map(|dir| dir.join("Library/Application Support"));
    Ok(root
        .ok_or("Missing application data directory")?
        .join("io.github.bouchee.drawio.native"))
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

struct OutputTarget {
    id: usize,
    directory: (u64, u64),
    doc: Option<Document>,
}

fn output_directory(path: &Path) -> Result<(u64, u64), String> {
    let parent = path.parent().ok_or("Missing output directory")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let dir = parent.metadata().map_err(|e| e.to_string())?;
        Ok((dir.dev(), dir.ino()))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
        std::fs::File::options()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(parent)
            .and_then(|dir| storage::windows_file::file_id(&dir))
            .map_err(|e| e.to_string())
    }
}

fn valid_pdf(bytes: &[u8]) -> bool {
    bytes.starts_with(b"%PDF-") && bytes.trim_ascii_end().ends_with(b"%%EOF")
}

fn image_extensions(ext: &str) -> Result<&[&str], String> {
    match ext {
        "jpg" | "jpeg" => Ok(&["jpg", "jpeg"]),
        "png" => Ok(&["png"]),
        "webp" => Ok(&["webp"]),
        "gif" => Ok(&["gif"]),
        "svg" => Ok(&["svg"]),
        _ => Err("Invalid image extension".into()),
    }
}

#[cfg(target_os = "macos")]
fn valid_bitmap(bytes: &[u8]) -> bool {
    use objc2::AnyThread;
    use objc2_app_kit::NSImage;
    use objc2_foundation::NSData;

    NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(bytes))
        .is_some_and(|image| image.isValid())
}

#[cfg(windows)]
fn valid_bitmap(bytes: &[u8]) -> bool {
    use windows::Win32::{Graphics::Imaging::*, System::Com::*};

    fn frame(bytes: &[u8]) -> windows_core::Result<()> {
        // SAFETY: WebView2 initializes COM on this thread. No stream escapes its backing slice.
        unsafe {
            let factory: IWICImagingFactory =
                CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
            let stream = factory.CreateStream()?;
            stream.InitializeFromMemory(bytes)?;
            factory
                .CreateDecoderFromStream(&stream, std::ptr::null(), WICDecodeMetadataCacheOnLoad)?
                .GetFrame(0)?;
        }
        Ok(())
    }
    // The optional Windows WebP codec may be absent.
    if bytes.starts_with(b"RIFF") {
        return image_webp::WebPDecoder::new(std::io::Cursor::new(bytes)).is_ok();
    }
    frame(bytes).is_ok()
}

fn valid_image(path: &Path, bytes: &[u8]) -> bool {
    let matches = match extension(path).as_str() {
        "svg" => return std::str::from_utf8(bytes).is_ok_and(|s| validate_svg(s).is_ok()),
        "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    };
    matches && valid_bitmap(bytes)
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
        let ext = extension(&path);
        if path.to_str().is_none()
            || !(matches!(ext.as_str(), "drawio" | "xml" | "png" | "svg")
                || (!save && ext == "pdf"))
        {
            return Err("Unsupported diagram format".into());
        }
        let entry = self.register(path)?;
        if !save && self.document(entry.id)?.baseline.is_none() {
            self.release(entry.id)?;
            return Err("mx:fileNotFound".into());
        }
        Ok(entry)
    }

    fn check_output_target(&self, path: &Path) -> Result<(), String> {
        let stamp = storage::stamp(path).map_err(|e| e.to_string())?;
        for doc in self.docs.values() {
            // Hard links and case aliases share the same inode and metadata.
            if doc.path == path
                || (stamp.is_some()
                    && stamp == storage::stamp(&doc.path).map_err(|e| e.to_string())?)
            {
                return Err("Cannot overwrite an open diagram".into());
            }
        }
        Ok(())
    }

    pub fn finish_pick(
        &mut self,
        path: Option<PathBuf>,
        purpose: Purpose,
    ) -> Result<Value, String> {
        let Some(path) = path else {
            return Ok(Value::Null);
        };
        if matches!(purpose, Purpose::Image | Purpose::Export) {
            let ext = extension(&path);
            if matches!(purpose, Purpose::Image) {
                image_extensions(&ext)?;
            } else if ext != "pdf" {
                return Err("mx:unsupportedFormat".into());
            }
            self.check_output_target(&path)?;
            let directory = output_directory(&path)?;
            let entry = self.register(path)?;
            let id = entry.id;
            let doc = self.docs.remove(&id);
            self.output = Some(OutputTarget { id, directory, doc });
            return Ok(json!(entry));
        }
        Ok(json!(self.select(path, matches!(purpose, Purpose::Save))?))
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
        let save = !matches!(purpose, Purpose::Open);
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
        self.output = None;
        if matches!(purpose, Purpose::Export)
            && extension(Path::new(name.as_deref().unwrap_or_default())) != "pdf"
        {
            return Err("mx:unsupportedFormat".into());
        }
        if matches!(purpose, Purpose::Image) {
            let ext = extension(Path::new(name.as_deref().ok_or("Missing image name")?));
            if !filters.is_empty() {
                return Err("Unexpected image filter".into());
            }
            dialog = dialog.add_filter("Image", image_extensions(&ext)?);
            // Check after asynchronous image extraction, before the sheet takes focus.
            #[cfg(debug_assertions)]
            let isolated = self.picks.is_some();
            #[cfg(not(debug_assertions))]
            let isolated = false;
            if !isolated && !crate::editor::window_focused(window) {
                return Err("mx:busy".into());
            }
        }
        let dialog = picker::configure(dialog, name.as_deref(), filters)?;
        let deliver = move |path| {
            let _ = proxy.send_event((owner, ipc::Message::Picked(id, purpose, path)));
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
        if matches!(command, "write_image" | "write_document") {
            let Write {
                id,
                text,
                data,
                backup,
            } = serde_json::from_value(args).map_err(|e| e.to_string())?;
            let image = command == "write_image";
            if let Some(target) = self.output.as_mut().filter(|t| t.id == id) {
                let doc = target.doc.as_ref().ok_or("Expired output target")?;
                let pdf = extension(&doc.path) == "pdf";
                if image == pdf {
                    return Err("Wrong output command".into());
                }
                let mut doc = target.doc.take().ok_or("Expired output target")?;
                if text.is_some() || (image && backup.is_some()) {
                    return Err("Invalid output request".into());
                }
                let bytes = handles::payload(data, None)?;
                let valid = if pdf {
                    valid_pdf(&bytes)
                } else {
                    valid_image(&doc.path, &bytes)
                };
                if !valid {
                    return Err("Document format does not match the filename".into());
                }
                if output_directory(&doc.path)? != target.directory {
                    return Err("Output directory changed".into());
                }
                self.check_output_target(&doc.path)?;
                doc.save(&bytes, pdf && backup.unwrap_or(true))
                    .map_err(|e| e.to_string())?;
                return Ok(if pdf {
                    json!(doc.modified)
                } else {
                    Value::Null
                });
            }
            if image {
                return Err("Missing image target".into());
            }
            let doc = self.document(id)?;
            let binary = data.is_some();
            let bytes = handles::payload(data, text)?;
            let valid = match extension(&doc.path).as_str() {
                "pdf" => binary && valid_pdf(&bytes),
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
                let id = id()?;
                if self.output.as_ref().is_some_and(|target| target.id == id) {
                    self.output = None;
                    return Ok(Value::Null);
                }
                self.release(id)?;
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
    fn embedded_images_use_single_write_targets_separate_from_diagrams() -> crate::Result<()> {
        use std::fs;
        #[cfg(unix)]
        use std::os::unix::fs::symlink;
        #[cfg(windows)]
        // SAFETY: Rust unit tests run on threads without a WebView2 apartment.
        unsafe {
            windows::Win32::System::Com::CoInitializeEx(
                None,
                windows::Win32::System::Com::COINIT_APARTMENTTHREADED,
            )
            .ok()?;
        }

        let dir = tempfile::tempdir()?;
        let source = dir.path().join("图纸.png");
        let alias = dir.path().join("alias.png");
        let output = dir.path().join("out.png");
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let bytes = handles::payload(Some(png.into()), None)?;
        fs::write(&source, &bytes)?;
        let mut files = Files::new(Some(source.clone()))?;
        let pick =
            |files: &mut Files, path: &Path| files.finish_pick(Some(path.into()), Purpose::Image);
        assert!(pick(&mut files, &source).is_err());
        fs::hard_link(&source, &alias)?;
        assert!(pick(&mut files, &alias).is_err());
        fs::remove_file(&alias)?;
        #[cfg(unix)]
        {
            symlink(&source, &alias)?;
            assert!(pick(&mut files, &alias).is_err());
        }
        assert!(pick(&mut files, &dir.path().join("out.drawio")).is_err());

        let image = pick(&mut files, &output)?;
        let write = json!({"id":image["id"],"data":png});
        assert!(files.command("read_document", image).is_err());
        assert!(files.command("write_document", write.clone()).is_err());
        files.command("write_image", write.clone())?;
        assert_eq!(fs::read(&output)?, bytes);
        assert!(files.command("write_image", write).is_err());

        let next = pick(&mut files, &output)?;
        fs::write(&output, b"external")?;
        assert!(files
            .command("write_image", json!({"id":next["id"],"data":png}))
            .is_err());
        assert_eq!(fs::read(&output)?, b"external");
        let invalid = pick(&mut files, &output)?;
        assert!(files
            .command(
                "write_image",
                json!({"id":invalid["id"],"data":"iVBORw0KGgo="})
            )
            .is_err());
        assert_eq!(fs::read(&output)?, b"external");
        let folder = dir.path().join("selected");
        fs::create_dir(&folder)?;
        let redirected = pick(&mut files, &folder.join("new.png"))?;
        fs::rename(&folder, dir.path().join("moved"))?;
        #[cfg(unix)]
        symlink(dir.path(), &folder)?;
        #[cfg(windows)]
        fs::create_dir(&folder)?;
        assert!(files
            .command("write_image", json!({"id":redirected["id"],"data":png}))
            .is_err());
        assert!(!dir.path().join("new.png").exists());
        assert_eq!(fs::read(&source)?, bytes);
        #[cfg(windows)]
        // SAFETY: Matches this test's CoInitializeEx.
        unsafe {
            windows::Win32::System::Com::CoUninitialize();
        }
        Ok(())
    }

    #[test]
    fn pdf_exports_are_separate_one_time_targets() -> crate::Result<()> {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use std::fs;
        let dir = tempfile::tempdir()?;
        let source = dir.path().join("图.drawio.pdf");
        let alias = dir.path().join("alias.pdf");
        let output = dir.path().join("copy.PDF");
        fs::write(&source, b"source")?;
        fs::hard_link(&source, &alias)?;
        let mut files = Files::new(Some(source.clone()))?;
        let pick = |f: &mut Files, path: &Path| f.finish_pick(Some(path.into()), Purpose::Export);
        assert!(pick(&mut files, &source).is_err());
        assert!(pick(&mut files, &alias).is_err());
        assert!(pick(&mut files, &dir.path().join("wrong.png")).is_err());
        let pdf = b"%PDF-1.7\n%%EOF\n";
        let write = |id: Value| json!({"id":id,"data":STANDARD.encode(pdf)});
        let entry = pick(&mut files, &output)?;
        let id = entry["id"].clone();
        assert!(files.command("read_document", json!({"id":id})).is_err());
        assert!(files
            .command("write_document", json!({"id":id,"data":"JVBERi0="}))
            .is_err());
        assert!(files.command("write_document", write(id)).is_err());
        assert!(!output.exists());
        let id = pick(&mut files, &output)?["id"].clone();
        files.command("write_document", write(id.clone()))?;
        assert_eq!(fs::read(&output)?, pdf);
        assert!(files.command("write_document", write(id.clone())).is_err());
        files.command("release_document", json!({"id":id}))?;
        let id = pick(&mut files, &output)?["id"].clone();
        fs::write(&output, b"external")?;
        assert!(files.command("write_document", write(id)).is_err());
        assert_eq!(fs::read(&output)?, b"external");
        let source_id = files.ready()["entry"]["id"].clone();
        assert!(files
            .command(
                "write_document",
                json!({"id":source_id,"text":"<mxGraphModel/>"})
            )
            .is_err());
        assert_eq!(fs::read(&source)?, b"source");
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
