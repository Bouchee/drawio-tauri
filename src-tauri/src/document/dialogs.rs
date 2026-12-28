pub use super::picker::Filter;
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
        if let Err(e) = crate::save_json(&self.file(window), &path.parent(), false) {
            eprintln!("Remember directory: {e}");
        }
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
    super::picker::configure(dialog, name, filters)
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
