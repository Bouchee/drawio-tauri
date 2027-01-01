// Classify the input once per entry point. A recognized suffix alone never grants write access.
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Drawio,
    Dio,
    Xml,
    Embedded,
    Import,
}

pub fn classify(path: &Path) -> Option<Format> {
    Some(
        match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "drawio" => Format::Drawio,
            "dio" => Format::Dio,
            "xml" => Format::Xml,
            "png" | "svg" | "pdf" => Format::Embedded,
            "vsdx" | "vstx" | "vssx" | "vsd" | "vst" | "vss" | "mmd" | "mermaid" => Format::Import,
            _ => return None,
        },
    )
}
