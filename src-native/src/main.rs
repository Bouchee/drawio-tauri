//! Single-document SVG export using the prepared draw.io desktop assets on macOS.
mod ipc;

use base64::{engine::general_purpose::STANDARD, Engine};
use clap::Parser;
use ipc::Message;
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

enum Reply {
    Value(Value),
    Reject(&'static str),
    Complete(String),
}

fn dispatch(input: &Path, sent: &mut bool, mut request: Value) -> Result<Reply> {
    let mut args = request["args"].take();
    match request["command"].as_str() {
        Some("report") => {
            let Some(message) = args["message"].as_str() else {
                return Ok(Reply::Reject("Invalid report"));
            };
            if std::env::var_os("DRAWIO_DIAGNOSTICS").is_some() {
                let _ = writeln!(io::stderr(), "{message}");
            }
            Ok(Reply::Value(Value::Null))
        }
        Some("cli_job" | "cli_done") if args["jobId"] != 0 => Err("Expired job".into()),
        Some("cli_job") if !*sent => {
            let job = json!({
                "name": input.file_name().ok_or("Missing input name")?.to_string_lossy(),
                "format": "svg",
                "data": STANDARD.encode(fs::read(input)?)
            });
            *sent = true;
            Ok(Reply::Value(job))
        }
        Some("cli_done") if *sent => {
            if let Some(error) = args.get("error") {
                return Err(error
                    .as_str()
                    .unwrap_or("Invalid export error")
                    .to_owned()
                    .into());
            }
            let Value::String(svg) = args["data"].take() else {
                return Err("Missing SVG data".into());
            };
            Ok(Reply::Complete(svg))
        }
        Some("cli_job" | "cli_done") => Err("Unexpected export command".into()),
        _ => Ok(Reply::Reject("Unknown command")),
    }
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
    let legacy_bridge = root.join("desktop.js").is_file() && !root.join("host.js").is_file();
    let builder = WebViewBuilder::new()
        .with_incognito(true)
        .with_url(ENTRY)
        .with_initialization_script("window.desktopCli=true;window.cliSvg=true;window.cliJobId=0")
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_custom_protocol("tauri".into(), move |_, request| serve(&root, request));
    let mut builder = ipc::attach(builder, ENTRY, proxy.clone());
    if legacy_bridge {
        // P1 assets access core.invoke before any page adapter runs.
        builder = builder
            .with_initialization_script("window.__TAURI__={core:{invoke:window.desktop.invoke}}");
    }
    let webview = builder.build(&window)?;

    let mut sent = false;
    let mut last_id = 0;
    let mut terminal = None;
    let mut receive = |message| -> Result<Option<String>> {
        match message {
            Message::Closed => return Err("Web content process terminated".into()),
            Message::Delivered(accepted) => {
                let outcome: Result<String> =
                    terminal.take().ok_or("Unexpected IPC acknowledgement")?;
                let svg = outcome?;
                if !accepted {
                    return Err("Editor did not accept export reply".into());
                }
                return Ok(Some(svg));
            }
            _ if terminal.is_some() => return Ok(None),
            Message::Ready => {
                ipc::send(
                    &webview,
                    json!({"event":"host-ready","payload":{"jobId":0}}),
                    None,
                )?;
            }
            Message::Request(body) => {
                let Some((id, request)) = ipc::request(&body, &mut last_id)? else {
                    return Ok(None);
                };
                let reply = match dispatch(&args.input, &mut sent, request) {
                    Ok(Reply::Value(value)) => json!({"id": id, "result": value}),
                    Ok(Reply::Reject(error)) => json!({"id": id, "error": error}),
                    Ok(Reply::Complete(svg)) => {
                        terminal = Some(Ok(svg));
                        json!({"id": id, "result": null})
                    }
                    Err(error) => {
                        let reply = json!({"id": id, "error": error.to_string()});
                        terminal = Some(Err(error));
                        reply
                    }
                };
                ipc::send(&webview, reply, terminal.as_ref().map(|_| &proxy))?;
            }
        }
        Ok(None)
    };
    let mut result = None;
    events.run_return(|event, _, flow| {
        if result.is_some() {
            return;
        }
        *flow = deadline.map_or(ControlFlow::Wait, ControlFlow::WaitUntil);
        if deadline.is_some_and(|limit| Instant::now() >= limit) {
            result = Some(Err("Export timed out".into()));
        } else if let Event::UserEvent(message) = event {
            result = receive(message).transpose();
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
    fn invalid_and_repeated_requests_cannot_take_another_job() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let input = dir.path().join("demo.drawio");
        fs::write(&input, b"fixture")?;
        let mut sent = false;
        let mut call = |command: &str, args: Value| {
            dispatch(&input, &mut sent, json!({"command":command,"args":args}))
        };
        assert!(matches!(call("unused", json!({}))?, Reply::Reject(_)));
        assert!(matches!(call("report", json!({}))?, Reply::Reject(_)));
        assert!(matches!(
            call("report", json!({"message":"ok"}))?,
            Reply::Value(Value::Null)
        ));
        assert!(call("cli_done", json!({"jobId":0,"data":"early"})).is_err());
        assert!(call("cli_job", json!({"jobId":1})).is_err());
        let Reply::Value(job) = call("cli_job", json!({"jobId":0}))? else {
            panic!("expected a job");
        };
        assert_eq!(job["data"], STANDARD.encode(b"fixture"));
        assert!(call("cli_job", json!({"jobId":0})).is_err());
        assert!(call("cli_done", json!({"jobId":1,"data":"stale"})).is_err());
        assert!(call("cli_done", json!({"jobId":0,"error":1,"data":"bad"})).is_err());
        assert!(
            matches!(call("cli_done", json!({"jobId":0,"data":"ok"}))?, Reply::Complete(svg) if svg == "ok")
        );
        Ok(())
    }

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
