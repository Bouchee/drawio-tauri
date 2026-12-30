use super::{mark, write_bytes, Batch};
use serde::Serialize;
use serde_json::Value;
use std::{
    fs,
    io::{self, Write},
    path::Path,
    sync::mpsc,
    time::Duration,
};

// Process only the leading native documents. On any unsupported input the
// existing importer handles that file and the rest of the batch in order.
pub(super) fn write_ready(batch: &mut Batch) -> Result<bool, serde_json::Error> {
    let args = &batch.args;
    if args.options.format != "html" {
        return Ok(false);
    }
    let options = serde_json::to_value(&args.options)?;
    let mut failed = false;
    while let Some(job) = batch.queue.front().filter(|job| job.native_diagram()) {
        let Some(result) = prepare(&job.input, &options, args.timeout) else {
            break;
        };
        mark("html");
        match result.and_then(|bytes| write_bytes(job, &bytes, args)) {
            Ok(output) => println!("{} -> {}", job.input.display(), output.display()),
            Err(error) => {
                eprintln!("{}: {error}", job.input.display());
                failed = true;
            }
        }
        batch.queue.pop_front();
    }
    Ok(failed)
}

fn prepare(input: &Path, options: &Value, timeout: u64) -> Option<io::Result<Vec<u8>>> {
    if timeout == 0 {
        return render(input, options).map(Ok);
    }
    // The worker cannot write a file after its deadline. Only the receiver commits.
    let (tx, rx) = mpsc::channel();
    let input = input.to_owned();
    let options = options.clone();
    std::thread::Builder::new()
        .spawn(move || {
            let _ = tx.send(render(&input, &options));
        })
        .ok()?;
    match rx.recv_timeout(Duration::from_secs(timeout)) {
        Ok(page) => page.map(Ok),
        Err(mpsc::RecvTimeoutError::Timeout) => Some(Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Export timed out",
        ))),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Some(Err(io::Error::other("HTML export stopped")))
        }
    }
}

// Field order is observable in the viewer's data-mxgraph attribute.
#[derive(Serialize)]
struct Viewer<'a> {
    highlight: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    lightbox: Option<bool>,
    nav: bool,
    resize: bool,
    xml: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    page: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    toolbar: Option<String>,
    #[serde(rename = "dark-mode", skip_serializing_if = "Option::is_none")]
    theme: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    edit: Option<&'a str>,
}

// Escape JSON as it is written, without allocating another copy of a large diagram.
struct Html(Vec<u8>);

impl Write for Html {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        for &byte in bytes {
            match byte {
                b'&' => self.0.extend_from_slice(b"&amp;"),
                b'<' => self.0.extend_from_slice(b"&lt;"),
                b'>' => self.0.extend_from_slice(b"&gt;"),
                b'"' => self.0.extend_from_slice(b"&quot;"),
                _ => self.0.push(byte),
            }
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn page_count(xml: &str) -> Option<u64> {
    if xml.contains("<!DOCTYPE") {
        return None;
    }
    let doc = roxmltree::Document::parse(xml).ok()?;
    let root = doc.root_element();
    let prefix = xml[..root.range().start].trim();
    if !prefix.is_empty() {
        let declaration = prefix.strip_prefix("<?xml")?.strip_suffix("?>")?;
        if !declaration.starts_with(char::is_whitespace) || declaration.contains('<') {
            return None;
        }
    }
    // The editor can extract another model from an embedded HTML viewer.
    if root.descendants().any(|n| {
        n.tag_name().namespace().is_some()
            || n.has_tag_name("parsererror")
            || n.has_tag_name("div") && n.attribute("class") == Some("mxgraph")
            || n.has_tag_name("diagram") && n.parent() != Some(root)
    }) {
        return None;
    }
    match root.tag_name().name() {
        "mxGraphModel" if root.children().any(|n| n.has_tag_name("root")) => Some(1),
        "mxfile" => {
            let mut count = 0;
            for page in root.children().filter(|n| n.is_element()) {
                if !page.has_tag_name("diagram") {
                    return None;
                }
                count += 1;
            }
            Some(count)
        }
        _ => None,
    }
}

fn render(input: &Path, options: &Value) -> Option<Vec<u8>> {
    if options["normalize"] == true || !options["layout"].is_null() || !options["layers"].is_null()
    {
        return None;
    }
    let title = input.file_stem()?.to_str()?;
    // The editor recognizes Visio extensions before a query string.
    if title.contains('?') {
        return None;
    }
    let source = fs::read_to_string(input).ok()?;
    let xml = source.strip_prefix('\u{feff}').unwrap_or(&source);
    let pages = page_count(xml)?;
    let all = options["allPages"] == true;
    // The CLI has already validated the order. The viewer keeps the whole document.
    let from = options["from"].as_u64();
    if options["to"].as_u64().or(from).unwrap_or(1) > pages {
        return None;
    }

    let text = |key: &str| options[key].as_str().filter(|s| !s.is_empty());
    let lightbox = options["htmlLightbox"] != false;
    let mut tools = Vec::new();
    if all {
        tools.push("pages");
    }
    for (key, tool) in [
        ("htmlZoom", "zoom"),
        ("htmlLayers", "layers"),
        ("htmlTags", "tags"),
    ] {
        if options[key] != false {
            tools.push(tool);
        }
    }
    if lightbox && !tools.is_empty() {
        tools.push("lightbox");
    }
    let viewer = Viewer {
        highlight: text("htmlLinkColor")
            .filter(|s| *s != "none")
            .unwrap_or("#0000ff"),
        target: match text("htmlLinkTarget") {
            None | Some("auto") => None,
            Some("blank") => Some("_blank"),
            Some("self") => Some("_self"),
            _ => return None,
        },
        lightbox: (!lightbox).then_some(false),
        nav: true,
        resize: true,
        xml,
        page: from.map(|n| n - 1),
        toolbar: (!tools.is_empty()).then(|| tools.join(" ")),
        theme: text("htmlTheme").filter(|s| *s != "auto"),
        edit: text("htmlEditLink"),
    };
    let mut html = Html(Vec::with_capacity(xml.len()));
    html.0.extend_from_slice(
        br#"<!--[if IE]><meta http-equiv="X-UA-Compatible" content="IE=5,IE=9" ><![endif]-->
<!DOCTYPE html>
<html>
<head>
<title>"#,
    );
    html.write_all(title.as_bytes()).ok()?;
    html.0.extend_from_slice(
        br#"</title>
<meta charset="utf-8"/>
</head>
<body>
<div class="mxgraph" style=""#,
    );
    if options["htmlFit"] != false {
        html.0.extend_from_slice(b"max-width:100%;");
    }
    if viewer.toolbar.is_some() {
        html.0.extend_from_slice(b"border:1px solid transparent;");
    }
    html.0.extend_from_slice(br#"" data-mxgraph=""#);
    serde_json::to_writer(&mut html, &viewer).ok()?;
    html.0.extend_from_slice(
        br#""></div>
<script type="text/javascript" src="https://viewer.diagrams.net/js/viewer-static.min.js"></script>
</body>
</html>"#,
    );
    Some(html.0)
}
