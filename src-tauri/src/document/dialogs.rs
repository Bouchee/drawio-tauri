use crate::{editor, Store};
use std::{collections::VecDeque, path::Path, sync::Mutex};
use tauri::{Manager, State, WebviewWindow};

// Hold one ordered queue through the picker and its dismissal, including cancellation.
type Open = Box<dyn FnOnce() + Send>;
static PENDING: Mutex<Option<VecDeque<Open>>> = Mutex::new(None);
pub struct Dialog;
impl Dialog {
    pub fn begin() -> Result<Self, String> {
        let mut pending = PENDING.lock().unwrap();
        if pending.is_some() {
            return Err("mx:busy".into());
        }
        *pending = Some(VecDeque::new());
        Ok(Self)
    }
}
impl Drop for Dialog {
    fn drop(&mut self) {
        loop {
            let mut pending = PENDING.lock().unwrap();
            let Some(open) = pending.as_mut().and_then(VecDeque::pop_front) else {
                *pending = None;
                return;
            };
            drop(pending);
            open();
        }
    }
}

pub fn after_picker(open: impl FnOnce() + Send + 'static) {
    let mut pending = PENDING.lock().unwrap();
    if let Some(queue) = pending.as_mut() {
        queue.push_back(Box::new(open));
        return;
    }
    drop(pending);
    // Creating a WebView in the Windows single-instance callback can block its event loop.
    #[cfg(windows)]
    tauri::async_runtime::spawn_blocking(open);
    #[cfg(not(windows))]
    open();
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
    assert!(Dialog::begin().is_err());
    let (send, recv) = std::sync::mpsc::channel();
    for i in [1, 2, 1] {
        let send = send.clone();
        after_picker(move || send.send(i).unwrap());
    }
    assert!(recv.try_recv().is_err());
    drop(guard);
    assert_eq!(recv.try_iter().collect::<Vec<_>>(), [1, 2, 1]);
    assert!(Dialog::begin().is_ok());
}

#[tauri::command]
pub fn writable(window: WebviewWindow, store: State<Store>, id: usize) -> Result<bool, String> {
    let mut map = store.lock().unwrap();
    Ok(editor(&mut map, &window)?.document(id)?.writable())
}
