//! Shared URL policy and system handoff for the desktop hosts.
use super::Url;

pub(super) fn allowed(url: &Url) -> bool {
    matches!(url.scheme(), "https" | "http" | "mailto")
        && url.username().is_empty()
        && url.password().is_none()
}

// The renderer selects a locale, never the wording of a native confirmation.
pub(super) fn prompt_title(
    language: &str,
    key: &str,
    read: impl Fn(String) -> Option<String>,
) -> Result<String, String> {
    let lookup = |path| {
        read(path)?.lines().find_map(|line| {
            let (name, value) = line.split_once('=')?;
            (name == key && !value.is_empty()).then(|| value.to_owned())
        })
    };
    let locale = language.to_ascii_lowercase();
    let valid = !locale.is_empty() && locale.bytes().all(|b| b.is_ascii_lowercase() || b == b'-');
    if valid && locale != "en" {
        if let Some(text) = lookup(format!("resources/dia_{locale}.txt")) {
            return Ok(text);
        }
    }
    lookup("resources/dia.txt".into()).ok_or_else(|| "mx:cannotLoad".into())
}

#[cfg(target_os = "macos")]
pub(super) fn open(url: &Url) -> Result<(), String> {
    std::process::Command::new("/usr/bin/open")
        .arg(url.as_str())
        .status()
        .map_err(|e| e.to_string())?
        .success()
        .then_some(())
        .ok_or_else(|| "mx:cannotOpenFile".into())
}

#[cfg(windows)]
pub(super) fn open(url: &Url) -> Result<(), String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let value: Vec<_> = url.as_str().encode_utf16().chain([0]).collect();
    // SAFETY: value remains NUL-terminated and alive until ShellExecuteW returns.
    let status = unsafe {
        ShellExecuteW(
            null_mut(),
            null(),
            value.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if status as usize <= 32 {
        return Err(format!("ShellExecuteW: {}", status as usize));
    }
    Ok(())
}

#[test]
fn link_policy() {
    for (value, ok) in [
        ("https://example.org", true),
        ("http://example.org", true),
        ("https://:secret@host", false),
        ("mailto:test@example.org", true),
        ("https://user@host", false),
        ("file:///tmp/example", false),
        ("javascript:alert(1)", false),
    ] {
        assert_eq!(allowed(&Url::parse(value).unwrap()), ok);
    }
}

#[test]
fn prompt_uses_only_bundled_translations() {
    let title = |language| {
        prompt_title(language, "openLink", |path| match path.as_str() {
            "resources/dia_zh-cn.txt" => Some("openLink=打开链接".into()),
            "resources/dia.txt" => Some("openLink=Open Link".into()),
            "resources/dia_es.txt" => Some("openLink=".into()),
            _ => panic!("unexpected resource {path}"),
        })
    };
    assert_eq!(title("zh-CN").unwrap(), "打开链接");
    assert_eq!(title("es").unwrap(), "Open Link");
    assert_eq!(title("../zh-cn").unwrap(), "Open Link");
    assert_eq!(
        prompt_title("en", "openLink", |_| None).unwrap_err(),
        "mx:cannotLoad"
    );
}
