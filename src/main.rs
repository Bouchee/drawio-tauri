//! Multi-window editor and command-line export using the prepared desktop assets.
mod cli {
    #[cfg(windows)]
    use drawio_native::document::storage::windows_file;
    pub mod plan;

    impl plan::Job {
        pub fn native_diagram(&self) -> bool {
            matches!(
                plan::extension(&self.input).as_str(),
                "drawio" | "dio" | "xml"
            )
        }
    }
}
mod document;
mod editor;
mod export;
#[path = "cli/html.rs"]
mod html;
mod live {
    use drawio_native::live::ipc;
    mod server;
    pub use server::{start, Host, Reply};
}
mod platform {
    #[cfg(target_os = "macos")]
    pub mod macos {
        pub mod menu;
        pub mod pointer;
    }
    #[cfg(windows)]
    pub mod windows;
}

use cli::plan;
use document as files;
use editor::ipc;
#[cfg(target_os = "macos")]
use export::macos;
#[cfg(target_os = "macos")]
use platform::macos::{menu, pointer};
#[cfg(windows)]
use platform::windows;
#[cfg(windows)]
use windows::instance;

#[cfg(target_os = "macos")]
use macos::local_fonts;
#[cfg(target_os = "macos")]
use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
#[cfg(windows)]
use windows::local_fonts;

#[cfg(any(test, target_os = "macos"))]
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
    platform::run_return::EventLoopExtRunReturn,
    window::{Window, WindowBuilder},
};
use wry::{
    http::{Request, Response},
    NewWindowResponse, WebView, WebViewBuilder,
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const ENTRY: &str = "tauri://localhost/index.html?offline=1&splash=0&local=1&noSaveBtn=0&plugins=0&gh=0&db=0&od=0&gapi=0&tr=0&openInSameWin=1&sync=none";

#[derive(Parser)]
#[command(version, about = "Open or export local diagrams",
    mut_arg("zoom", |a| a.hide(true)),
    mut_args(|a| match a.get_id().as_str() {
        "dist" | "create" | "export" => a,
        "inputs" => a.conflicts_with("create"),
        _ => a.requires("export").conflicts_with("create"),
    }))]
struct NativeArgs {
    #[command(flatten)]
    cli: plan::Args,
    /// Trusted local editor assets prepared with npm run prepare:web.
    #[arg(long)]
    dist: Option<PathBuf>,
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

fn validate_svg(svg: &str) -> Result<()> {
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
    Ok(())
}

#[derive(serde::Deserialize)]
struct Capture {
    svg: String,
    #[serde(default)]
    following: Vec<String>,
    #[cfg(target_os = "macos")]
    tiles: Option<[u32; 2]>,
    width: u32,
    height: u32,
    transparent: bool,
    #[cfg(target_os = "macos")]
    #[serde(skip)]
    session: Option<std::sync::Arc<macos::PdfSession>>,
    #[cfg(windows)]
    #[serde(skip)]
    session: Option<windows::PdfSession>,
}

enum Reply {
    Value(Value),
    Reject(String),
    Capture(Capture),
    Complete(String, bool),
}

fn diagnostic(message: impl std::fmt::Display) {
    if std::env::var_os("DRAWIO_DIAGNOSTICS").is_some() {
        let _ = writeln!(io::stderr(), "{message}");
    }
}

fn shared_command(command: &str, args: &Value) -> std::result::Result<Value, String> {
    match command {
        "report" => {
            diagnostic(args["message"].as_str().ok_or("Invalid report")?);
            Ok(Value::Null)
        }
        "local_fonts" => local_fonts().map(|fonts| json!(fonts)),
        _ => Err("Unknown command".into()),
    }
}

#[cfg(windows)]
fn with_pdf_batch(mut data: Value) -> Value {
    data["pdfBatch"] = json!({
        "sheets":export::win_pdf::MAX_SHEETS,
        "bytes":export::win_pdf::MAX_SVG_BYTES
    });
    data
}

fn dispatch(
    job: &plan::Job,
    cli: &plan::Args,
    index: usize,
    page_id: usize,
    sent: &mut bool,
    mut request: Value,
) -> Result<Reply> {
    let mut args = request["args"].take();
    match request["command"].as_str() {
        Some("capture_pdf") if *sent && cli.options.format == "pdf" => {
            if args.get("jobId").map_or(page_id != index, |id| id != index) {
                return Ok(Reply::Reject("Expired job".into()));
            }
            #[cfg(target_os = "macos")]
            if args.get("following").is_some() || args.get("tiles").is_some() {
                return Ok(Reply::Reject("Desktop PDF request".into()));
            }
            Ok(match serde_json::from_value(args) {
                Ok(capture) => Reply::Capture(capture),
                Err(error) => Reply::Reject(error.to_string()),
            })
        }
        Some("cli_job" | "cli_done")
            if args["jobId"].as_u64().is_some_and(|n| n < index as u64) =>
        {
            // A delayed duplicate must not abort a later job on the same page.
            Ok(Reply::Reject("Expired job".into()))
        }
        Some("cli_job" | "cli_done") if args["jobId"] != index => Err("Expired job".into()),
        Some("cli_job") if !*sent => {
            let data = job.request(cli)?;
            #[cfg(windows)]
            let data = if cli.options.format == "pdf" {
                with_pdf_batch(data)
            } else {
                data
            };
            *sent = true;
            Ok(Reply::Value(data))
        }
        Some("cli_done") if *sent => {
            if let Some(error) = args.get("error") {
                return Err(error
                    .as_str()
                    .unwrap_or("Invalid export error")
                    .to_owned()
                    .into());
            }
            let Value::String(data) = args["data"].take() else {
                return Err("Missing export data".into());
            };
            if std::env::var_os("DRAWIO_PROFILE").is_some() && !args["profile"].is_null() {
                eprintln!("SVG_TIMING {}", args["profile"]);
            }
            let reuse = args["reuse"]
                .as_bool()
                .unwrap_or(cli.options.format == "svg");
            Ok(Reply::Complete(data, reuse))
        }
        Some("cli_job" | "cli_done") => Err("Unexpected export command".into()),
        other => Ok(match shared_command(other.unwrap_or_default(), &args) {
            Ok(value) => Reply::Value(value),
            Err(error) => Reply::Reject(error),
        }),
    }
}

fn open_view(
    window: &Window,
    root: &Path,
    cli_init: Option<String>,
    initial_file: bool,
    index: usize,
    proxy: &ipc::Proxy,
) -> Result<WebView> {
    let root = root.to_owned();
    let legacy_bridge =
        cli_init.is_some() && root.join("desktop.js").is_file() && !root.join("host.js").is_file();
    let export = cli_init.is_some();
    let (entry, init) = match cli_init {
        Some(init) => (ENTRY.to_owned(), init),
        None => (
            ENTRY.replace("noSaveBtn=0", "noSaveBtn=0&drafts=0"),
            format!("window.nativePreview=true;window.nativeOpenPending={initial_file}"),
        ),
    };
    // Keep Fusion preferences across editor launches. Export jobs use private sessions.
    #[cfg(target_os = "macos")]
    let builder = WebViewBuilder::new();
    #[cfg(windows)]
    let mut context = wry::WebContext::new(Some(files::data_dir()?.join("WebView2")));
    #[cfg(windows)]
    let builder = WebViewBuilder::new_with_web_context(&mut context);
    let builder = builder
        .with_incognito(export)
        .with_url(&entry)
        .with_initialization_script(init)
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_custom_protocol("tauri".into(), move |_, request| serve(&root, request));
    let mut builder = ipc::attach(builder, &entry, proxy.clone(), index);
    if legacy_bridge {
        // P1 assets access core.invoke before any page adapter runs.
        builder = builder
            .with_initialization_script("window.__TAURI__={core:{invoke:window.desktop.invoke}}");
    }

    let view = builder.build(window)?;
    #[cfg(windows)]
    ipc::watch_process(&view, proxy.clone(), index)?;
    Ok(view)
}

// Dropping a page or editor must cancel its outstanding capture before the WebView.
struct PendingCapture {
    id: u64,
    #[cfg(windows)]
    _job: windows::Capture,
    #[cfg(target_os = "macos")]
    task: tokio::task::JoinHandle<()>,
}

#[cfg(target_os = "macos")]
impl Drop for PendingCapture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Capture {
    fn start(
        self,
        _view: &WebView,
        index: usize,
        id: u64,
        proxy: ipc::Proxy,
    ) -> std::result::Result<PendingCapture, String> {
        #[cfg(windows)]
        let _job = windows::capture_pdf(_view, self, index, id, proxy)?;
        #[cfg(target_os = "macos")]
        let task = tokio::spawn(async move {
            let result = match self.session {
                None if self.following.is_empty() && self.tiles.is_none() => {
                    macos::capture_pdf(self.svg, self.width, self.height, self.transparent).await
                }
                session => {
                    macos::capture_sheet(
                        &session.unwrap_or_default(),
                        self.svg,
                        self.width,
                        self.height,
                        self.transparent,
                        self.following,
                        self.tiles,
                    )
                    .await
                }
            }
            .map(|bytes| STANDARD.encode(bytes));
            let _ = proxy.send_event((index, Message::Pdf(id, result)));
        });
        Ok(PendingCapture {
            id,
            #[cfg(windows)]
            _job,
            #[cfg(target_os = "macos")]
            task,
        })
    }
}

fn deadline(cli: &plan::Args) -> Option<Instant> {
    (cli.timeout > 0).then(|| Instant::now() + Duration::from_secs(cli.timeout))
}

struct Page {
    #[cfg(target_os = "macos")]
    pdf: Option<std::sync::Arc<macos::PdfSession>>,
    #[cfg(windows)]
    pdf: Option<windows::PdfSession>,
    capture: Option<PendingCapture>,
    view: WebView,
    page_id: usize,
    deadline: Option<Instant>,
    sent: bool,
    last_id: u64,
    terminal: Option<Result<String>>,
}

impl Page {
    fn open(
        window: &Window,
        root: &Path,
        cli: &plan::Args,
        index: usize,
        proxy: &ipc::Proxy,
    ) -> Result<Self> {
        let deadline = deadline(cli);
        let svg = cli.options.format == "svg";
        let mut init =
            format!("window.desktopCli=true;window.cliSvg={svg};window.cliJobId={index}");
        if std::env::var_os("DRAWIO_PROFILE").is_some() {
            init.push_str(";window.cliProfile={init:Date.now()}")
        }
        let view = open_view(window, root, Some(init), false, index, proxy)?;
        Ok(Self {
            view,
            page_id: index,
            deadline,
            sent: false,
            last_id: 0,
            terminal: None,
            capture: None,
            pdf: None,
        })
    }

    fn receive(
        &mut self,
        message: Message,
        index: usize,
        batch: &plan::Batch,
        proxy: &ipc::Proxy,
    ) -> Result<Option<(String, Option<u64>)>> {
        let cli = &batch.args;
        let job = &batch.queue[0];
        match message {
            #[cfg(windows)]
            Message::SaveImage => return Err("Unexpected editor request".into()),
            #[cfg(target_os = "macos")]
            Message::Quit | Message::Menu(_) => return Err("Unexpected quit request".into()),
            Message::Open(_)
            | Message::Live(..)
            | Message::Picked(..)
            | Message::ConfirmedLink(..)
            | Message::LinkFinished(..) => return Err("Unexpected editor dialog".into()),
            Message::HandoffFailed(_) => return Ok(None),
            Message::Closed => return Err("Web content process terminated".into()),
            Message::Delivered(accepted) => {
                let data = self
                    .terminal
                    .take()
                    .ok_or("Unexpected IPC acknowledgement")??;
                if !accepted {
                    return Err("Editor did not accept export reply".into());
                }
                return Ok(Some((data, None)));
            }
            _ if self.terminal.is_some() => return Ok(None),
            Message::Ready => ipc::send(
                &self.view,
                json!({"event":"host-ready","payload":{"jobId":index}}),
                None,
            )?,
            Message::Pdf(id, _) if self.capture.as_ref().map(|job| job.id) != Some(id) => {
                return Ok(None);
            }
            Message::Pdf(id, result) => {
                #[cfg(windows)]
                if result.is_ok() {
                    self.pdf = self
                        .capture
                        .as_ref()
                        .and_then(|capture| capture._job.finish());
                }
                self.capture = None;
                if result.is_err() {
                    self.pdf = None;
                }
                let reply = match result {
                    Ok(data) => json!({"id":id,"result":data}),
                    Err(error) => json!({"id":id,"error":error}),
                };
                ipc::send(&self.view, reply, None)?;
            }
            Message::Request(body) => {
                let Some((id, request)) = ipc::request(&body, &mut self.last_id)? else {
                    return Ok(None);
                };
                let reply = match dispatch(job, cli, index, self.page_id, &mut self.sent, request) {
                    Ok(Reply::Value(value)) => json!({"id": id, "result": value}),
                    Ok(Reply::Reject(error)) => json!({"id": id, "error": error}),
                    Ok(Reply::Capture(_)) if self.capture.is_some() => {
                        json!({"id":id,"error":"PDF capture in progress"})
                    }
                    Ok(Reply::Capture(page)) => {
                        let page = Capture {
                            #[cfg(windows)]
                            session: self.pdf.take(),
                            #[cfg(target_os = "macos")]
                            session: Some(self.pdf.get_or_insert_default().clone()),
                            ..page
                        };
                        match page.start(&self.view, self.page_id, id, proxy.clone()) {
                            Ok(capture) => {
                                self.capture = Some(capture);
                                return Ok(None);
                            }
                            Err(error) => json!({"id":id,"error":error}),
                        }
                    }
                    Ok(Reply::Complete(data, reuse)) => {
                        if self.capture.is_some() {
                            return Err("PDF capture in progress".into());
                        }
                        // Only the last reply closes the page. Commit before releasing the next job.
                        if reuse
                            && job.native_diagram()
                            && batch.queue.get(1).is_some_and(plan::Job::native_diagram)
                        {
                            return Ok(Some((data, Some(id))));
                        }
                        self.terminal = Some(Ok(data));
                        json!({"id": id, "result": null})
                    }
                    Err(error) => {
                        let reply = json!({"id": id, "error": error.to_string()});
                        self.terminal = Some(Err(error));
                        reply
                    }
                };
                ipc::send(
                    &self.view,
                    reply,
                    self.terminal.as_ref().map(|_| (proxy, self.page_id)),
                )?;
            }
        }
        Ok(None)
    }
}

fn render(root: &Path, mut batch: plan::Batch) -> Result<ExitCode> {
    let mut failed = html::write_ready(&mut batch)?;
    if batch.queue.is_empty() {
        return Ok(ExitCode::from(u8::from(failed)));
    }
    let mut events = EventLoopBuilder::with_user_event().build();
    #[cfg(target_os = "macos")]
    events.set_activation_policy(ActivationPolicy::Accessory);
    let proxy = events.create_proxy();
    // Match the editor viewport used by the Tauri CLI for text layout.
    let window = WindowBuilder::new()
        .with_inner_size(tao::dpi::LogicalSize::new(1200, 800))
        .with_visible(false)
        .with_focused(false)
        .build(&events)?;
    let mut index = 0;
    let open = |id, cli: &plan::Args| Page::open(&window, root, cli, id, &proxy);
    // Tao on Windows can wait for a first message forever when WebView2 startup fails.
    let mut active = Some(open(index, &batch.args)?);
    let mut finished = false;
    events.run_return(|event, _, flow| {
        if finished {
            return;
        }
        let Some(job) = batch.queue.front() else {
            finished = true;
            *flow = ControlFlow::Exit;
            return;
        };
        let cli = &batch.args;
        if active.is_none() {
            match open(index, cli) {
                Ok(page) => active = Some(page),
                Err(error) => {
                    eprintln!("{}: {error}", job.input.display());
                    failed = true;
                    batch.queue.pop_front();
                    index += 1;
                    *flow = ControlFlow::Poll;
                    return;
                }
            }
        }
        let page = active.as_mut().unwrap();
        *flow = page
            .deadline
            .map_or(ControlFlow::Wait, ControlFlow::WaitUntil);
        let result = if page.deadline.is_some_and(|limit| Instant::now() >= limit) {
            Err("Export timed out".into())
        } else if let Event::UserEvent((page_id, message)) = event {
            // A previous page can still deliver WebKit or PDF callbacks after a timeout.
            if page_id != page.page_id {
                return;
            }
            if matches!(message, Message::HandoffFailed(id) if id == index && !page.sent) {
                active = None;
                *flow = ControlFlow::Poll;
                return;
            }
            page.receive(message, index, &batch, &proxy)
        } else {
            return;
        };
        let Some(result) = result.transpose() else {
            return;
        };
        let job = batch.queue.pop_front().unwrap();
        index += 1;
        match result.and_then(|(data, resume)| {
            if cli.options.format == "svg" {
                validate_svg(&data)?
            }
            Ok((job.write(data, cli)?, resume))
        }) {
            Ok((output, resume)) => {
                println!("{} -> {}", job.input.display(), output.display());
                if let Some(id) = resume {
                    // The renderer and its delegates belong to one file, not the reusable WebView.
                    page.pdf = None;
                    page.sent = false;
                    page.deadline = deadline(cli);
                    if ipc::resume(&page.view, &proxy, page.page_id, id, index).is_ok() {
                        *flow = ControlFlow::Poll;
                        return;
                    }
                }
            }
            Err(error) => {
                eprintln!("{}: {error}", job.input.display());
                failed = true;
            }
        }
        active = None;
        *flow = ControlFlow::Poll;
    });
    if !finished {
        return Err("Editor closed before export".into());
    }
    Ok(if failed {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    })
}

fn default_dist(exe: &Path) -> PathBuf {
    let bundled = exe.with_file_name("dist");
    if bundled.is_dir() {
        bundled
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("dist")
    }
}

fn run(mut args: NativeArgs) -> Result<ExitCode> {
    let paths = if args.cli.export {
        Vec::new()
    } else {
        args.cli
            .inputs
            .drain(..)
            .map(std::path::absolute)
            .collect::<io::Result<Vec<_>>>()?
    };
    let batch = args
        .cli
        .export
        .then(|| plan::Batch::plan(args.cli))
        .transpose()?;
    if batch.as_ref().is_some_and(|batch| batch.queue.is_empty()) {
        return Ok(ExitCode::SUCCESS);
    }
    let dist = match args.dist {
        Some(path) => path,
        None => default_dist(&std::env::current_exe()?),
    };
    let root = dist.canonicalize()?;
    if asset(&root, &Request::get(ENTRY).body(Vec::new())?).is_none() {
        return Err("Missing editor index.html in --dist".into());
    }
    let Some(batch) = batch else {
        return editor::run(&root, paths);
    };
    if batch.args.options.format != "pdf" {
        return render(&root, batch);
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_time()
        .build()?;
    let guard = runtime.enter();
    let status = render(&root, batch);
    drop(guard);
    // Cancelled captures can require the main thread to release their AppKit objects.
    runtime.shutdown_background();
    status
}

fn main() -> ExitCode {
    match run(NativeArgs::parse()) {
        Ok(status) => status,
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
    fn prefer_bundled_assets_then_the_root_manifest_directory() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("drawio-native");
        assert_eq!(
            default_dist(&exe),
            Path::new(env!("CARGO_MANIFEST_DIR")).join("dist")
        );
        let bundled = dir.path().join("dist");
        fs::create_dir(&bundled).unwrap();
        assert_eq!(default_dist(&exe), bundled);
    }

    #[test]
    fn editor_accepts_paths_but_not_export_options() {
        for args in [
            &["app"][..],
            &["app", "-c"],
            &["app", "--dist", "web"],
            &["app", "test.drawio"],
            &["app", "甲.drawio", "项目 乙.drawio"],
        ] {
            assert!(!NativeArgs::try_parse_from(args).unwrap().cli.export);
        }
        for args in [
            &["app", "-c", "test.drawio"][..],
            &["app", "-f", "png"],
            &["app", "-c", "--timeout", "1"],
            &["app", "-z", "2"],
            &["app", "-c", "-z", "2"],
            &["app", "-x"],
            &["app", "-xc", "test.drawio"],
        ] {
            assert!(NativeArgs::try_parse_from(args).is_err(), "{args:?}");
        }
        assert!(
            NativeArgs::try_parse_from(["app", "-xr", "-f", "png", "dir"])
                .unwrap()
                .cli
                .export
        );
    }

    #[test]
    fn invalid_and_repeated_requests_cannot_take_another_job() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let input = dir.path().join("demo.drawio");
        fs::write(&input, b"fixture")?;
        let batch = plan::Batch::plan(plan::Args::try_parse_from([
            "app",
            "-x",
            "-f",
            "svg",
            input.to_str().unwrap(),
        ])?)?;
        let mut sent = false;
        let mut call = |command: &str, args: Value| {
            dispatch(
                &batch.queue[0],
                &batch.args,
                0,
                0,
                &mut sent,
                json!({"command":command,"args":args}),
            )
        };
        assert!(matches!(call("unused", json!({}))?, Reply::Reject(_)));
        assert!(matches!(
            call(
                "open_external",
                json!({"url":"https://example.invalid/", "language":"en"})
            )?,
            Reply::Reject(_)
        ));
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
            matches!(call("cli_done", json!({"jobId":0,"data":"ok"}))?, Reply::Complete(svg, true) if svg == "ok")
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
        #[cfg(unix)]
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
    fn export_only_creates_complete_svg_files() {
        assert!(validate_svg("<svg>").is_err());
        assert!(validate_svg("<html/>").is_err());
        assert!(validate_svg(r#"<svg xmlns="http://www.w3.org/2000/svg"/>"#).is_ok());
    }
}
