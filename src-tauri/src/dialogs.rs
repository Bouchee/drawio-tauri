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
            .map_err(|_| "请先关闭当前文件对话框".into())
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
fn formats(ext: &str) -> Vec<&'static str> {
    let mut list = vec!["drawio", "png", "svg", "html", "xml", "pdf"];
    if let Some(i) = list.iter().position(|s| s.eq_ignore_ascii_case(ext)) {
        list[..=i].rotate_right(1);
    }
    list
}
pub fn picker(
    window: &WebviewWindow,
    name: Option<&str>,
    source: Option<usize>,
    store: &Store,
    purpose: Purpose,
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
    let ext = name
        .and_then(|s| Path::new(s).extension()?.to_str())
        .unwrap_or("");
    match purpose {
        Purpose::OpenLibrary | Purpose::SaveLibrary => {
            dialog = dialog.add_filter("图形库", &["drawiolib", "xml"])
        }
        Purpose::Save => {
            for ext in formats(ext) {
                dialog =
                    dialog.add_filter(format!("{} (.{ext})", ext.to_ascii_uppercase()), &[ext]);
            }
        }
        Purpose::Export => {
            if !ext.is_empty() && ext.chars().all(|c| c.is_ascii_alphanumeric()) {
                dialog = dialog.add_filter(format!("{} 文件", ext.to_ascii_uppercase()), &[ext]);
            }
        }
        Purpose::Open => {
            dialog = dialog
                .add_filter(
                    "支持的文件",
                    &[
                        "drawio",
                        "dio",
                        "xml",
                        "png",
                        "svg",
                        "html",
                        "pdf",
                        "vsdx",
                        "vstx",
                        "vssx",
                        "vsd",
                        "vst",
                        "vss",
                        "mmd",
                        "mermaid",
                        "csv",
                        "drawiolib",
                    ],
                )
                .add_filter(
                    "draw.io",
                    &["drawio", "dio", "xml", "png", "svg", "html", "pdf"],
                )
                .add_filter("Visio", &["vsdx", "vstx", "vssx", "vsd", "vst", "vss"])
                .add_filter("Mermaid / CSV", &["mmd", "mermaid", "csv"])
        }
        Purpose::Import => {}
    }
    Ok(dialog.add_filter("所有文件", &["*"]))
}

#[test]
fn formats_put_current_extension_first() {
    assert_eq!(
        formats("SVG"),
        ["svg", "drawio", "png", "html", "xml", "pdf"]
    );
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
