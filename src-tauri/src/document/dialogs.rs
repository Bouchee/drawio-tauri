use crate::{editor, Store};
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{Manager, State, WebviewWindow};

static ACTIVE: AtomicBool = AtomicBool::new(false);
pub struct Dialog;
impl Dialog {
    pub fn begin() -> Result<Self, String> {
        ACTIVE
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self)
            .map_err(|_| "mx:busy".into())
    }
}
impl Drop for Dialog {
    fn drop(&mut self) {
        ACTIVE.store(false, Ordering::Release);
    }
}
pub fn active() -> bool {
    ACTIVE.load(Ordering::Acquire)
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Purpose {
    Open,
    Import,
    Save,
    Export,
    OpenLibrary,
    SaveLibrary,
}
impl Purpose {
    fn file(self, window: &WebviewWindow) -> std::path::PathBuf {
        let name = match self {
            Self::Open | Self::OpenLibrary => "last-open.json",
            Self::Import => "last-import.json",
            Self::Save | Self::SaveLibrary => "last-save.json",
            Self::Export => "last-export.json",
        };
        crate::drafts(window.app_handle()).with_file_name(name)
    }
    pub fn remember(self, window: &WebviewWindow, path: &Path) {
        let file = self.file(window);
        let save = || -> std::io::Result<()> {
            let dir = file.parent().unwrap();
            std::fs::create_dir_all(dir)?;
            let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
            serde_json::to_writer(&mut tmp, &path.parent())?;
            tmp.persist(&file)?;
            Ok(())
        };
        if let Err(e) = save() {
            eprintln!("Remember directory: {e}");
        }
    }
}

#[derive(serde::Deserialize)]
pub struct Filter {
    name: String,
    extensions: Vec<String>,
}

impl Filter {
    fn valid(&self) -> bool {
        !self.name.is_empty()
            && !self.name.chars().any(char::is_control)
            && !self.extensions.is_empty()
            && self.extensions.iter().all(|ext| {
                ext == "*" || (!ext.is_empty() && ext.bytes().all(|b| b.is_ascii_alphanumeric()))
            })
    }
}

pub fn picker(
    window: &WebviewWindow,
    name: Option<&str>,
    source: Option<usize>,
    store: &Store,
    purpose: Purpose,
    filters: Vec<Filter>,
) -> Result<rfd::AsyncFileDialog, String> {
    let mut dialog = rfd::AsyncFileDialog::new().set_parent(window);
    let mut dir = None;
    if let Some(id) = source.filter(|_| matches!(purpose, Purpose::Save | Purpose::Export)) {
        let mut map = store.lock().unwrap();
        dir = editor(&mut map, window)?
            .document(id)?
            .path
            .parent()
            .map(Path::to_owned);
    }
    if let Some(dir) = dir
        .filter(|d| d.is_dir())
        .or_else(|| {
            std::fs::File::open(purpose.file(window))
                .ok()
                .and_then(|f| serde_json::from_reader::<_, std::path::PathBuf>(f).ok())
                .filter(|p| p.is_dir())
        })
        .or_else(|| window.path().document_dir().ok())
    {
        dialog = dialog.set_directory(dir);
    }
    if let Some(name) = name {
        let file = Path::new(name)
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("Invalid filename")?;
        dialog = dialog.set_file_name(file);
    }
    // AppKit combines all filters in one list. Its wildcard is an unrestricted panel.
    if filters.iter().any(|filter| !filter.valid()) {
        return Err("Invalid file filter".into());
    }
    if cfg!(target_os = "macos")
        && filters
            .iter()
            .any(|f| f.extensions.iter().any(|ext| ext == "*"))
    {
        return Ok(dialog);
    }
    for filter in filters {
        dialog = dialog.add_filter(filter.name, &filter.extensions);
    }
    Ok(dialog)
}

#[test]
fn accepts_desktop_extensions_and_rejects_native_filter_injection() {
    let filter = |ext: &str| Filter {
        name: "Diagram".into(),
        extensions: vec![ext.into()],
    };
    assert!(filter("drawio").valid() && filter("*").valid());
    for ext in ["", "png;*.exe", "../xml", "txt\0jpg"] {
        assert!(!filter(ext).valid());
    }
}
#[test]
fn releases_dialog_on_cancel() {
    let guard = Dialog::begin().unwrap();
    assert!(active() && Dialog::begin().is_err());
    drop(guard);
    assert!(Dialog::begin().is_ok());
}

#[tauri::command]
pub fn writable(window: WebviewWindow, store: State<Store>, id: usize) -> Result<bool, String> {
    let mut map = store.lock().unwrap();
    Ok(editor(&mut map, &window)?.document(id)?.writable())
}
