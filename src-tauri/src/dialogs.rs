use crate::{editor, Store};
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{State, WebviewWindow};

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

pub fn picker(
    window: &WebviewWindow,
    name: Option<&str>,
    source: Option<usize>,
    store: &Store,
) -> Result<rfd::AsyncFileDialog, String> {
    let mut dialog = rfd::AsyncFileDialog::new().set_parent(window);
    if let Some(id) = source {
        let mut map = store.lock().unwrap();
        if let Some(dir) = editor(&mut map, window)?.document(id)?.path.parent() {
            dialog = dialog.set_directory(dir);
        }
    }
    if let Some(name) = name {
        let path = Path::new(name);
        let file = path
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("Invalid filename")?;
        if let Some(ext) = path
            .extension()
            .and_then(|v| v.to_str())
            .filter(|s| s.chars().all(|c| c.is_ascii_alphanumeric()) && !s.is_empty())
        {
            dialog = dialog.add_filter(format!("{} 文件", ext.to_ascii_uppercase()), &[ext]);
        }
        dialog = dialog.set_file_name(file);
    } else {
        dialog = dialog
            .add_filter(
                "支持的文件",
                &[
                    "drawio", "dio", "xml", "png", "svg", "pdf", "vsdx", "vstx", "vssx", "vsd",
                    "vst", "vss", "mmd", "mermaid", "csv",
                ],
            )
            .add_filter("draw.io", &["drawio", "dio", "xml", "png", "svg", "pdf"])
            .add_filter("Visio", &["vsdx", "vstx", "vssx", "vsd", "vst", "vss"])
            .add_filter("Mermaid / CSV", &["mmd", "mermaid", "csv"]);
    }
    Ok(dialog.add_filter("所有文件", &["*"]))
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
