// Only desktop booleans cross the webview boundary. Never expose raw configuration.
use serde_json::{json, Value};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use std::{io::Read, path::Path};

fn read(path: &Path) -> Option<Value> {
    const MAX: u64 = 10 * 1024 * 1024;
    if !path.is_absolute() || !path.is_file() {
        return None;
    }
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    #[cfg(windows)]
    options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    let file = options.read(true).open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn settings(sources: impl Iterator<Item = Value>) -> Value {
    let mut result = json!({});
    for source in sources {
        let defaults = if source.get("enforced").is_some() || source.get("defaults").is_some() {
            &source["defaults"]
        } else {
            &source
        };
        for (name, key) in [
            ("enableStoreBkp", "desktop.backup"),
            ("enableSpellCheck", "desktop.spellCheck"),
            ("isGoogleFontsEnabled", "desktop.googleFonts"),
        ] {
            let enforced = source["enforced"][name].as_bool();
            if let Some(value) = enforced.or_else(|| defaults[name].as_bool()) {
                result[key] = json!({"value":value, "locked":enforced.is_some()});
            }
        }
    }
    result
}

pub fn load() -> Value {
    let file = std::env::var_os("DRAWIO_CONFIG_FILE").and_then(|p| read(Path::new(&p)));
    let inline = std::env::var("DRAWIO_CONFIG")
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    settings([file, inline].into_iter().flatten())
}

#[test]
fn desktop_settings_only() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("policy.json");
    assert!(read(Path::new("Cargo.toml")).is_none());
    assert!(read(dir.path()).is_none());
    std::fs::write(&path, "{").unwrap();
    assert!(read(&path).is_none());
    std::fs::write(
        &path,
        r#"{"enforced":{"enableStoreBkp":true,"enableSpellCheck":false}}"#,
    )
    .unwrap();
    let higher = json!({"enableStoreBkp":false,"isGoogleFontsEnabled":"yes","plugins":["x"]});
    assert_eq!(
        settings([read(&path).unwrap(), higher].into_iter()),
        json!({
            "desktop.backup":{"value":false,"locked":false},
            "desktop.spellCheck":{"value":false,"locked":true}
        })
    );
}
