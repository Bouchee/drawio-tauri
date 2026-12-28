use std::path::Path;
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

pub(super) fn configure(
    mut dialog: rfd::AsyncFileDialog,
    name: Option<&str>,
    filters: Vec<Filter>,
) -> Result<rfd::AsyncFileDialog, String> {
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
