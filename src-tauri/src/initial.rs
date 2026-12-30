use crate::{dialogs, editor, open_editor, Entry, Files, Store};
use std::{mem, path::PathBuf, time::Duration};
use tauri::{AppHandle, Manager, State, WebviewWindow};

// Only the automatic startup window gets one offer. The path never comes from JS.
#[derive(Default)]
pub(crate) enum Initial {
    #[default]
    Off,
    Blank,
    Offered(PathBuf),
    Reading(PathBuf),
}

impl Initial {
    fn take_offer(&mut self) -> Option<PathBuf> {
        if !matches!(self, Self::Offered(_)) {
            return None;
        }
        self.take()
    }

    pub fn take(&mut self) -> Option<PathBuf> {
        match mem::take(self) {
            Self::Offered(path) | Self::Reading(path) => Some(path),
            _ => None,
        }
    }
}

pub fn reopen(app: AppHandle, path: PathBuf) {
    dialogs::after_picker(move || {
        if let Err(e) = open_editor(&app, Some(path), None) {
            eprintln!("{e}");
        }
    });
}

pub fn open(app: &AppHandle, path: PathBuf, single: bool) -> Result<(), String> {
    let supported = path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| {
            ["drawio", "dio", "xml", "png", "svg", "pdf"]
                .iter()
                .any(|s| ext.eq_ignore_ascii_case(s))
        });
    // Finder and Explorer may own keyboard focus when delivering the open event.
    let window = app.get_webview_window("main").filter(|w| {
        single && supported && w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true)
    });
    let candidate = {
        let store = app.state::<Store>();
        let mut map = store.lock().unwrap();
        let sole = map.len() == 1;
        map.get_mut("main").and_then(|files| {
            if !matches!(files.initial, Initial::Blank) {
                return None;
            }
            files.initial = Initial::Off;
            let window = window.filter(|_| sole && files.ready)?;
            files.initial = Initial::Offered(path.clone());
            Some(window)
        })
    };
    let Some(window) = candidate else {
        return open_editor(app, Some(path), None);
    };
    let app = app.clone();
    let expire = move || {
        let path = app
            .state::<Store>()
            .lock()
            .unwrap()
            .get_mut("main")
            .and_then(|files| files.initial.take_offer());
        if let Some(path) = path {
            reopen(app, path);
        }
    };
    if window.eval("window.desktopOpenInitial?.()").is_err() {
        expire();
    } else {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            expire();
        });
    }
    Ok(())
}

fn claim(files: &mut Files) -> Result<Option<Entry>, String> {
    let Some(path) = files.initial.take_offer() else {
        return Ok(None);
    };
    let entry = files.register(path.clone())?;
    files.initial = Initial::Reading(path);
    Ok(Some(entry))
}

#[tauri::command]
pub(crate) fn claim_initial(
    window: WebviewWindow,
    store: State<Store>,
) -> Result<Option<Entry>, String> {
    let mut map = store.lock().unwrap();
    claim(editor(&mut map, &window)?)
}

#[tauri::command]
pub(crate) fn finish_initial(
    window: WebviewWindow,
    store: State<Store>,
    retry: bool,
) -> Result<(), String> {
    let (path, sole) = {
        let mut map = store.lock().unwrap();
        let files = editor(&mut map, &window)?;
        (files.initial.take(), map.len() == 1)
    };
    if let Some(path) = path {
        if retry {
            reopen(window.app_handle().clone(), path);
        } else if sole {
            let _ = window.set_focus();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_expired_offer_cannot_be_claimed() {
        let mut files = Files::default();
        assert!(claim(&mut files).unwrap().is_none());
        files.initial = Initial::Offered("late.drawio".into());
        assert_eq!(files.initial.take_offer(), Some("late.drawio".into()));
        assert!(claim(&mut files).unwrap().is_none());
        assert!(files.docs.is_empty());
    }

    #[test]
    fn only_one_window_can_claim_and_timeout_does_not_interrupt_a_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("first.drawio");
        std::fs::write(&path, "<mxGraphModel/>").unwrap();
        let mut files = Files {
            initial: Initial::Offered(path.clone()),
            ..Default::default()
        };
        assert!(claim(&mut Files::default()).unwrap().is_none());
        let entry = claim(&mut files).unwrap().unwrap();
        assert_eq!(entry.path, path);
        assert!(claim(&mut files).unwrap().is_none());
        assert!(files.initial.take_offer().is_none());
        assert_eq!(files.initial.take(), Some(path));
        assert!(files.initial.take().is_none());
        assert_eq!(files.docs.len(), 1);
    }
}
