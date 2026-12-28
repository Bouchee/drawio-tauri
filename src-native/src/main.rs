//! Single-document SVG export using the prepared draw.io desktop assets on macOS.
use base64::{engine::general_purpose::STANDARD, Engine};
use clap::Parser;
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    error::Error,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::ExitCode,
    time::{Duration, Instant},
};
use tao::{
    event::Event,
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::{
        macos::{ActivationPolicy, EventLoopExtMacOS},
        run_return::EventLoopExtRunReturn,
    },
    window::WindowBuilder,
};
use wry::{
    http::{Request, Response},
    NewWindowResponse, WebViewBuilder,
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const ENTRY: &str = "tauri://localhost/index.html?offline=1&splash=0&local=1&noSaveBtn=0&plugins=0&gh=0&db=0&od=0&gapi=0&tr=0&openInSameWin=1&sync=none";

// Only the main frame receives the two commands used by bridge/desktop.js in SVG mode.
const INIT: &str = r#"
window.desktopCli = true
window.cliSvg = true
window.cliJobId = 0
window.__TAURI__ = {core: {invoke: async (command, args) => {
    if (command === 'cli_job') {
        return new Promise(resolve => {
            window.receiveJob = resolve
            window.ipc.postMessage(JSON.stringify({command, ...args}))
        })
    }
    if (command !== 'cli_done') throw Error('Unknown command')
    window.ipc.postMessage(JSON.stringify({command, ...args}))
    return null
}}}
"#;

#[derive(Parser)]
#[command(about = "Export one local .drawio diagram to a new SVG file")]
struct Args {
    #[arg(short = 'x', long, required = true)]
    export: bool,
    #[arg(short, long)]
    output: PathBuf,
    /// Deadline in seconds. Zero disables the timeout.
    #[arg(long, default_value_t = 8, value_parser = clap::value_parser!(u64).range(0..=86400))]
    timeout: u64,
    /// Trusted local editor assets prepared with npm run prepare:web.
    #[arg(long, default_value = concat!(env!("CARGO_MANIFEST_DIR"), "/../dist"))]
    dist: PathBuf,
    input: PathBuf,
}

fn asset(root: &Path, request: &Request<Vec<u8>>) -> Option<PathBuf> {
    let uri = request.uri();
    if request.method() != "GET"
        || uri.scheme_str() != Some("tauri")
        || uri.authority()?.as_str() != "localhost"
    {
        return None;
    }
    let name = percent_encoding::percent_decode_str(uri.path().strip_prefix('/')?)
        .decode_utf8()
        .ok()?;
    let path = root.join(name.as_ref()).canonicalize().ok()?;
    (path.starts_with(root) && path.is_file()).then_some(path)
}

fn serve(root: &Path, request: Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let Some((path, bytes)) =
        asset(root, &request).and_then(|p| fs::read(&p).ok().map(|data| (p, data)))
    else {
        return Response::builder()
            .status(404)
            .body(Cow::Owned(Vec::new()))
            .unwrap();
    };
    let mime = match path.extension().and_then(|ext| ext.to_str()) {
        Some("js" | "mjs") => "text/javascript",
        Some("html") => "text/html",
        Some("css") => "text/css",
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        Some("xml") => "application/xml",
        Some("json") => "application/json",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    };
    Response::builder()
        .header("Content-Type", mime)
        .body(Cow::Owned(bytes))
        .unwrap()
}

fn save(output: &Path, svg: &str) -> Result<()> {
    // draw.io emits an SVG 1.1 doctype. Keep external entity resolution disabled.
    let document = roxmltree::Document::parse_with_options(
        svg,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            ..Default::default()
        },
    )?;
    if !document
        .root_element()
        .has_tag_name(("http://www.w3.org/2000/svg", "svg"))
    {
        return Err("Expected an SVG document".into());
    }
    let mut file = tempfile::NamedTempFile::new_in(output.parent().ok_or("Invalid output path")?)?;
    file.write_all(svg.as_bytes())?;
    file.as_file().sync_all()?;
    file.persist_noclobber(output)?;
    Ok(())
}

fn render(args: &Args) -> Result<String> {
    let root = args.dist.canonicalize()?;
    if asset(&root, &Request::get(ENTRY).body(Vec::new())?).is_none() {
        return Err("Missing editor index.html in --dist".into());
    }
    let deadline = (args.timeout > 0).then(|| Instant::now() + Duration::from_secs(args.timeout));
    let mut events = EventLoopBuilder::with_user_event().build();
    events.set_activation_policy(ActivationPolicy::Accessory);
    let proxy = events.create_proxy();
    let window = WindowBuilder::new()
        .with_visible(false)
        .with_focused(false)
        .build(&events)?;
    let webview = WebViewBuilder::new()
        .with_incognito(true)
        .with_url(ENTRY)
        .with_initialization_script(INIT)
        .with_navigation_handler(|url| url == ENTRY)
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_custom_protocol("tauri".into(), move |_, request| serve(&root, request))
        .with_ipc_handler(move |request| {
            if request.uri() == ENTRY {
                let _ = proxy.send_event(request.into_body());
            }
        })
        .build(&window)?;

    let mut sent = false;
    let mut result = None;
    let mut receive = |body: &str| -> Result<Option<String>> {
        let mut message: Value = serde_json::from_str(body)?;
        if message["jobId"] != 0 {
            return Err("Expired job".into());
        }
        match message["command"].as_str() {
            Some("cli_job") if !sent => {
                let job = json!({
                    "name": args.input.file_name().ok_or("Missing input name")?.to_string_lossy(),
                    "format": "svg",
                    "data": STANDARD.encode(fs::read(&args.input)?)
                });
                sent = true;
                webview.evaluate_script(&format!("window.receiveJob({job})"))?;
                Ok(None)
            }
            Some("cli_done") if sent => {
                if let Some(error) = message["error"].as_str() {
                    return Err(error.to_owned().into());
                }
                let Value::String(svg) = message["data"].take() else {
                    return Err("Missing SVG data".into());
                };
                Ok(Some(svg))
            }
            _ => Err("Unexpected export command".into()),
        }
    };
    events.run_return(|event, _, flow| {
        if result.is_some() {
            return;
        }
        *flow = deadline.map_or(ControlFlow::Wait, ControlFlow::WaitUntil);
        if deadline.is_some_and(|limit| Instant::now() >= limit) {
            result = Some(Err("Export timed out".into()));
        } else if let Event::UserEvent(body) = event {
            result = receive(&body).transpose();
        }
        if result.is_some() {
            *flow = ControlFlow::Exit;
        }
    });
    result.ok_or("Editor closed before export")?
}

fn run(args: Args) -> Result<()> {
    if !args
        .input
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("drawio"))
        || !args.input.is_file()
    {
        return Err("Expected a local .drawio file".into());
    }
    if !args
        .output
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("svg"))
    {
        return Err("Expected a .svg output path".into());
    }
    match args.output.symlink_metadata() {
        Ok(_) => return Err("Output already exists".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let svg = render(&args)?;
    save(&args.output, &svg)
}

fn main() -> ExitCode {
    match run(Args::parse()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resources_stay_in_the_trusted_editor_directory() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?.join("dist");
        fs::create_dir(&root)?;
        fs::write(root.join("index.html"), "editor")?;
        fs::write(dir.path().join("private"), "private")?;
        std::os::unix::fs::symlink(dir.path().join("private"), root.join("link"))?;
        let request = |uri: &str| Request::get(uri).body(Vec::new()).unwrap();
        assert_eq!(asset(&root, &request(ENTRY)), Some(root.join("index.html")));
        for uri in [
            "https://localhost/index.html",
            "tauri://remote/index.html",
            "tauri://localhost/%2e%2e/private",
            "tauri://localhost/link",
        ] {
            assert_eq!(asset(&root, &request(uri)), None);
        }
        Ok(())
    }

    #[test]
    fn export_only_creates_complete_svg_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let output = dir.path().join("新 图.svg");
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg"/>"#;
        assert!(save(&output, "<svg>").is_err());
        assert!(save(&output, "<html/>").is_err());
        assert!(!output.exists());
        fs::write(&output, b"existing")?;
        assert!(save(&output, svg).is_err());
        assert_eq!(fs::read(&output)?, b"existing");
        assert_eq!(dir.path().read_dir()?.count(), 1);
        Ok(())
    }
}
