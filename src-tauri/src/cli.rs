use base64::{engine::general_purpose::STANDARD, Engine};
use clap::Parser;
use serde::Serialize;
use std::{
    collections::{HashSet, VecDeque},
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{Manager, WebviewWindow};

#[derive(Parser, Debug)]
#[command(
    version,
    about = "Open local diagrams or export them in a separate WebKit session"
)]
pub struct Args {
    /// Convert files and directories without opening the editor
    #[arg(short = 'x', long, requires = "inputs")]
    pub export: bool,
    /// Open a blank document when no input is given
    #[arg(short = 'c', long, conflicts_with = "export")]
    pub create: bool,
    /// Desktop interface scale (0.5 to 3)
    #[arg(short='z', long, value_parser=parse_zoom, conflicts_with="export")]
    pub zoom: Option<f64>,
    #[arg(short = 'r', long)]
    recursive: bool,
    /// Skip existing output files
    #[arg(short = 'k', long)]
    check: bool,
    /// Destination file (extension takes precedence) or directory
    #[arg(short, long)]
    output: Option<PathBuf>,
    /// Per-file timeout in seconds (0 disables it)
    #[arg(long,default_value_t=0,value_parser=clap::value_parser!(u64).range(0..=86400))]
    timeout: u64,
    /// Deprecated. An explicit --theme takes precedence.
    #[arg(long,value_parser=["auto","light","dark"])]
    svg_theme: Option<String>,
    #[command(flatten)]
    pub options: Options,
    pub inputs: Vec<PathBuf>,
}
#[derive(clap::Args, Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    #[arg(short,long,default_value="pdf",value_parser=["pdf","png","jpg","jpeg","svg","xml","html","json"])]
    format: String,
    #[arg(short='a',long,conflicts_with_all=["from","range"])]
    all_pages: bool,
    #[arg(short='p',long="page-index",value_parser=clap::value_parser!(u32).range(1..))]
    from: Option<u32>,
    #[arg(skip)]
    to: Option<u32>,
    /// Inclusive, 1-based, e.g. 2..4
    #[serde(skip)]
    #[arg(short = 'g', long = "page-range", conflicts_with = "from")]
    range: Option<String>,
    /// Comma-separated zero-based layer indices
    #[arg(short, long)]
    layers: Option<String>,
    /// Align exports from separate layers
    #[arg(long)]
    all_layers_bounds: bool,
    /// Repair the graph before rendering
    #[arg(long)]
    pub normalize: bool,
    /// Layout preset or JSON layout sequence
    #[arg(long)]
    pub layout: Option<String>,
    #[arg(short, long)]
    scale: Option<f64>,
    #[arg(long,value_parser=clap::value_parser!(u32).range(1..))]
    width: Option<u32>,
    #[arg(long,value_parser=clap::value_parser!(u32).range(1..))]
    height: Option<u32>,
    #[arg(short,long,default_value_t=90,value_parser=clap::value_parser!(u8).range(0..=100))]
    quality: u8,
    #[arg(short, long, default_value_t = 0)]
    border: u32,
    #[arg(short, long)]
    transparent: bool,
    #[arg(long)]
    crop: bool,
    #[arg(short = 'e', long = "embed-diagram")]
    embed: bool,
    #[arg(long)]
    embed_svg_images: bool,
    #[arg(long,default_value_t=true,action=clap::ArgAction::Set)]
    embed_svg_fonts: bool,
    #[arg(long)]
    embed_svg_metadata: bool,
    #[arg(long)]
    optimize_svg: bool,
    #[arg(long,default_value="auto",value_parser=["auto","new-win","same-win"])]
    svg_links_target: String,
    #[arg(short, long)]
    uncompressed: bool,
    #[arg(long,default_value="diagram",value_parser=["page","diagram"])]
    size: String,
    /// Theme of the exported image (default auto)
    #[arg(long,value_parser=["auto","light","dark"])]
    theme: Option<String>,
    #[arg(long,default_value="auto",value_parser=["auto","light","dark"])]
    html_theme: String,
    #[arg(long,default_value="auto",value_parser=["auto","blank","self"])]
    html_link_target: String,
    #[arg(long)]
    html_link_color: Option<String>,
    #[arg(long)]
    html_edit_link: Option<String>,
    #[arg(long,default_value_t=true,action=clap::ArgAction::Set)]
    html_zoom: bool,
    #[arg(long,default_value_t=true,action=clap::ArgAction::Set)]
    html_layers: bool,
    #[arg(long,default_value_t=true,action=clap::ArgAction::Set)]
    html_tags: bool,
    #[arg(long,default_value_t=true,action=clap::ArgAction::Set)]
    html_lightbox: bool,
    #[arg(long,default_value_t=true,action=clap::ArgAction::Set)]
    html_fit: bool,
    #[arg(long,default_value_t=false,action=clap::ArgAction::Set,value_parser=clap::builder::BoolishValueParser::new())]
    pub mermaid_image: bool,
}
pub fn mark(stage: &str) {
    if std::env::var_os("DRAWIO_PROFILE").is_some() {
        eprintln!(
            "@{} {}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_micros(),
            stage
        );
    }
}
fn parse_zoom(raw: &str) -> Result<f64, String> {
    raw.parse::<f64>()
        .ok()
        .filter(|v| (0.5..=3.).contains(v))
        .ok_or_else(|| "Expected a zoom factor between 0.5 and 3".into())
}
fn invalid(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}
fn extension(p: &Path) -> String {
    p.extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
}
fn inputs(dir: &Path, recursive: bool, skip: &Path, out: &mut Vec<PathBuf>) -> io::Result<()> {
    for item in fs::read_dir(dir)? {
        let item = item?;
        if item.file_name().as_encoded_bytes().starts_with(b".") {
            continue;
        }
        let path = item.path();
        let kind = item.file_type()?;
        if kind.is_dir() && recursive && path != skip {
            inputs(&path, true, skip, out)?
        }
        if kind.is_file() && (crate::diagram_path(&path) || extension(&path) == "csv") {
            out.push(path)
        }
    }
    Ok(())
}
struct Job {
    input: PathBuf,
    output: PathBuf,
    existing: Option<(u64, u64)>,
}
impl Job {
    fn native_diagram(&self) -> bool {
        matches!(extension(&self.input).as_str(), "drawio" | "dio" | "xml")
    }
}
struct Batch {
    args: Args,
    queue: VecDeque<Job>,
    index: usize,
    window_index: usize,
    failed: bool,
}
fn identity(path: &Path) -> io::Result<Option<(u64, u64)>> {
    match fs::symlink_metadata(path) {
        #[cfg(windows)]
        Ok(m) if m.is_file() => crate::document::file_id(&fs::File::open(path)?).map(Some),
        #[cfg(unix)]
        Ok(m) if m.is_file() => {
            use std::os::unix::fs::MetadataExt;
            Ok(Some((m.dev(), m.ino())))
        }
        Ok(_) => Err(invalid("Expected a regular file")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}
impl Batch {
    fn plan(mut args: Args) -> io::Result<Self> {
        let opt = &mut args.options;
        if opt.theme.is_none() {
            opt.theme = args.svg_theme.take();
        }
        if let Some(range) = &opt.range {
            let err = || invalid("Expected --page-range 1..3");
            let (a, b) = range.split_once("..").ok_or_else(err)?;
            let a = a.parse::<u32>().map_err(|_| err())?;
            let b = b.parse::<u32>().map_err(|_| err())?;
            if a == 0 || b < a {
                return Err(err());
            }
            opt.from = Some(a);
            opt.to = Some(b);
        } else {
            opt.to = opt.from
        }
        if opt.scale.is_some_and(|v| !v.is_finite() || v <= 0.) {
            return Err(invalid("Expected positive finite scale"));
        }
        if opt
            .layers
            .as_ref()
            .is_some_and(|v| v.split(',').any(|n| n.parse::<u32>().is_err()))
        {
            return Err(invalid("Invalid layer indices"));
        }
        let many = args.inputs.len() > 1 || args.inputs.iter().any(|p| p.is_dir());
        let single = args
            .output
            .as_ref()
            .filter(|p| !many && !p.is_dir() && p.extension().is_some());
        if let Some(dest) = single {
            opt.format = extension(dest);
            if !matches!(
                opt.format.as_str(),
                "pdf" | "png" | "jpg" | "jpeg" | "svg" | "xml" | "html" | "json"
            ) {
                return Err(invalid("Unsupported output extension"));
            }
        }
        let mut queue = VecDeque::new();
        let mut outputs = HashSet::new();
        let mut sources = HashSet::new();
        let mut existing_outputs = HashSet::new();
        for root in &args.inputs {
            let root = fs::canonicalize(root)?;
            let mut files = Vec::new();
            let folder = root.is_dir();
            let base = if folder {
                root.as_path()
            } else {
                root.parent().unwrap()
            };
            let dest = args.output.as_deref().unwrap_or(base);
            if folder {
                inputs(
                    &root,
                    args.recursive,
                    &dest.canonicalize().unwrap_or_default(),
                    &mut files,
                )?;
                files.sort();
            } else {
                files.push(root.clone())
            }
            for input in files {
                let output = single.cloned().unwrap_or_else(|| {
                    dest.join(input.strip_prefix(base).unwrap())
                        .with_extension(&opt.format)
                });
                if folder {
                    let mut nested = dest.to_path_buf();
                    for component in input
                        .strip_prefix(base)
                        .unwrap()
                        .parent()
                        .unwrap()
                        .components()
                    {
                        nested.push(component);
                        if nested.is_symlink() {
                            return Err(invalid("Refusing redirected output directory"));
                        }
                    }
                }
                let existing = identity(&output)?;
                sources.insert(identity(&input)?.ok_or_else(|| invalid("Missing input"))?);
                if args.check && output.exists() {
                    println!("SKIP {}", output.display());
                    continue;
                }
                let parent = output
                    .parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .unwrap_or(Path::new("."));
                fs::create_dir_all(parent)?;
                let output = parent.canonicalize()?.join(
                    output
                        .file_name()
                        .ok_or_else(|| invalid("Missing output name"))?,
                );
                if !outputs.insert(output.to_string_lossy().to_lowercase())
                    || existing.is_some_and(|id| !existing_outputs.insert(id))
                {
                    return Err(invalid(
                        "Duplicate destination; use separate output directories",
                    ));
                }
                queue.push_back(Job {
                    input,
                    output,
                    existing,
                })
            }
        }
        if !existing_outputs.is_disjoint(&sources) {
            return Err(invalid("Output would replace input; specify another -o"));
        }
        if queue.is_empty() && !args.check {
            return Err(invalid("No matching files"));
        }
        Ok(Self {
            args,
            queue,
            index: 0,
            window_index: 0,
            failed: false,
        })
    }
}
type Work = Mutex<Batch>;
#[tauri::command]
fn cli_job(
    window: WebviewWindow,
    job_id: usize,
    state: tauri::State<Work>,
) -> Result<serde_json::Value, String> {
    let batch = state.lock().unwrap();
    if !batch.current(window.label(), job_id) {
        return Err("Expired job".into());
    }
    mark("job");
    let job = batch.queue.front().ok_or("No job")?;
    let mut value = serde_json::to_value(&batch.args.options).map_err(|e| e.to_string())?;
    value["name"] = job
        .input
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_string()
        .into();
    value["outputName"] = serde_json::json!(job.output.file_name().unwrap().to_string_lossy());
    value["data"] = STANDARD
        .encode(fs::read(&job.input).map_err(|e| e.to_string())?)
        .into();
    mark("read");
    Ok(value)
}
fn write(job: &Job, data: String, check: bool) -> io::Result<()> {
    mark("ipc");
    let bytes = if extension(&job.output) == "svg" {
        data.into_bytes()
    } else {
        STANDARD.decode(data).map_err(io::Error::other)?
    };
    if bytes.is_empty() {
        return Err(invalid("Empty export"));
    }
    let mut tmp = tempfile::NamedTempFile::new_in(job.output.parent().unwrap())?;
    mark("decoded");
    tmp.write_all(&bytes)?;
    tmp.as_file().sync_all()?;
    if identity(&job.output)? != job.existing {
        return Err(invalid("Output changed during export"));
    }
    if check || job.existing.is_none() {
        tmp.persist_noclobber(&job.output)?;
    } else {
        tmp.persist(&job.output)?;
    }
    Ok(())
}
#[tauri::command]
async fn cli_done(
    window: WebviewWindow,
    job_id: usize,
    data: Option<String>,
    error: Option<String>,
    profile: Option<serde_json::Value>,
) -> Option<usize> {
    if let Some(p) = profile {
        if std::env::var_os("DRAWIO_PROFILE").is_some() {
            eprintln!("SVG_TIMING {p}");
        }
    }
    finish(
        window.app_handle(),
        window.label(),
        job_id,
        data.ok_or_else(|| error.unwrap_or_else(|| "No output".into())),
    )
}
#[derive(Debug, PartialEq)]
enum Advance {
    Ignore,
    Reuse(usize),
    Restart,
}

impl Batch {
    fn current(&self, label: &str, id: usize) -> bool {
        id == self.index && label == format!("cli-{}", self.window_index) && !self.queue.is_empty()
    }

    fn complete(&mut self, label: &str, id: usize, result: Result<String, String>) -> Advance {
        // Both delayed IPC and timers can outlive a job in a reused window.
        if !self.current(label, id) {
            return Advance::Ignore;
        }
        let job = self.queue.pop_front().unwrap();
        self.index += 1;
        let reuse =
            match result.and_then(|s| write(&job, s, self.args.check).map_err(|e| e.to_string())) {
                Ok(()) => {
                    println!("{} -> {}", job.input.display(), job.output.display());
                    self.args.options.format == "svg"
                        && job.native_diagram()
                        && self.queue.front().is_some_and(Job::native_diagram)
                }
                Err(e) => {
                    eprintln!("{}: {e}", job.input.display());
                    self.failed = true;
                    false
                }
            };
        mark("written");
        if reuse {
            Advance::Reuse(self.index)
        } else {
            self.window_index = self.index;
            Advance::Restart
        }
    }
}

fn finish(
    app: &tauri::AppHandle,
    label: &str,
    job_id: usize,
    result: Result<String, String>,
) -> Option<usize> {
    let state = app.state::<Work>();
    let mut batch = state.lock().unwrap();
    match batch.complete(label, job_id, result) {
        Advance::Ignore => return None,
        Advance::Reuse(next) => {
            arm_timeout(app, label, next, batch.args.timeout);
            return Some(next);
        }
        Advance::Restart => {}
    }
    drop(batch);
    start(app);
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.destroy();
    }
    None
}
fn start(app: &tauri::AppHandle) {
    let state = app.state::<Work>();
    let batch = state.lock().unwrap();
    let timeout = batch.args.timeout;
    let index = batch.index;
    let label = format!("cli-{index}");
    let code = batch.failed as i32;
    let done = batch.queue.is_empty();
    let svg = batch.args.options.format == "svg";
    drop(batch);
    if done {
        app.exit(code);
        return;
    }
    let mut config = app.config().app.windows[0].clone();
    config.visible = false;
    config.focus = false;
    config.label = label.clone();
    mark("building");
    let init = if std::env::var_os("DRAWIO_PROFILE").is_some() {
        "window.desktopCli=true;window.cliProfile={init:Date.now()}"
    } else {
        "window.desktopCli=true"
    };
    let init = format!("{init};window.cliSvg={svg};window.cliJobId={index}");
    let built = tauri::WebviewWindowBuilder::from_config(app, &config)
        .and_then(|b| b.initialization_script(init).build());
    mark("built");
    if let Err(e) = built {
        eprintln!("{e}");
        app.exit(1);
        return;
    }
    arm_timeout(app, &label, index, timeout);
}
fn arm_timeout(app: &tauri::AppHandle, label: &str, index: usize, timeout: u64) {
    if timeout > 0 {
        let label = label.to_owned();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(timeout)).await;
            finish(&app, &label, index, Err("Export timed out".into()));
        });
    }
}
pub fn run(
    args: Args,
    context: tauri::Context<tauri::Wry>,
) -> Result<(), Box<dyn std::error::Error>> {
    mark("context");
    let batch = Batch::plan(args)?;
    if batch.queue.is_empty() {
        return Ok(());
    }
    tauri::Builder::default()
        .manage(Mutex::new(batch))
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            start(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cli_job,
            cli_done,
            super::export::local_fonts,
            super::export::capture_pdf,
            super::report
        ])
        .run(context)?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn callbacks_cannot_complete_another_job_in_a_reused_window() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("input");
        fs::create_dir(&input).unwrap();
        for name in ["a.drawio", "b.drawio", "c.drawio"] {
            fs::write(input.join(name), name).unwrap();
        }
        let output = dir.path().join("out");
        let args = Args::try_parse_from([
            "app",
            "-x",
            "-f",
            "svg",
            "-o",
            output.to_str().unwrap(),
            input.to_str().unwrap(),
        ])
        .unwrap();
        let mut batch = Batch::plan(args).unwrap();
        assert_eq!(
            batch.complete("cli-0", 0, Ok("first".into())),
            Advance::Reuse(1)
        );
        assert_eq!(
            batch.complete("cli-0", 0, Ok("duplicate".into())),
            Advance::Ignore
        );
        assert_eq!(
            batch.complete("cli-0", 0, Err("late timeout".into())),
            Advance::Ignore
        );
        assert!(!batch.failed);
        assert_eq!(batch.queue.len(), 2);
        assert_eq!(
            batch.complete("cli-0", 1, Err("timeout".into())),
            Advance::Restart
        );
        assert!(batch.failed);
        assert_eq!(
            batch.complete("cli-0", 2, Ok("old window".into())),
            Advance::Ignore
        );
        assert_eq!(
            batch.complete("cli-2", 2, Ok("third".into())),
            Advance::Restart
        );
        assert_eq!(
            batch.complete("cli-3", 3, Ok("after exit".into())),
            Advance::Ignore
        );
        assert_eq!(fs::read(output.join("a.svg")).unwrap(), b"first");
        assert!(!output.join("b.svg").exists());
        assert_eq!(fs::read(output.join("c.svg")).unwrap(), b"third");
    }

    #[test]
    fn recursive_import_matches_desktop_formats_and_cli_csv() {
        let dir = tempfile::tempdir().unwrap();
        let formats = [
            "drawio", "DIO", "xml", "png", "svg", "pdf", "vsdx", "VsTx", "vssx", "vsd", "vst",
            "vss", "mmd", "mermaid",
        ];
        for ext in formats {
            let path = dir.path().join(format!("sample.{ext}"));
            assert!(crate::diagram_path(&path));
            fs::write(path, b"").unwrap();
        }
        for ext in ["csv", "vdx", "vsx", "txt"] {
            let path = dir.path().join(format!("sample.{ext}"));
            assert!(!crate::diagram_path(&path));
            fs::write(path, b"").unwrap();
        }
        let mut found = vec![];
        inputs(dir.path(), true, Path::new(""), &mut found).unwrap();
        assert_eq!(found.len(), formats.len() + 1);
        assert!(found
            .iter()
            .all(|p| crate::diagram_path(p) || extension(p) == "csv"));
    }
    #[test]
    #[cfg(unix)]
    fn recursive_plan_skips_hidden_files_and_refuses_redirected_subfolders() {
        let d = tempfile::tempdir().unwrap();
        let input = d.path().join("input");
        let output = d.path().join("out");
        fs::create_dir_all(input.join("nested")).unwrap();
        fs::write(input.join(".hidden.drawio"), b"hidden").unwrap();
        fs::write(input.join("nested/a.drawio"), b"a").unwrap();
        let args = || {
            Args::try_parse_from([
                "app",
                "-xr",
                "-o",
                output.to_str().unwrap(),
                input.to_str().unwrap(),
            ])
            .unwrap()
        };
        assert_eq!(Batch::plan(args()).unwrap().queue.len(), 1);
        fs::remove_dir(output.join("nested")).unwrap();
        std::os::unix::fs::symlink(d.path(), output.join("nested")).unwrap();
        assert!(Batch::plan(args()).is_err());
    }
    #[test]
    fn source_alias_is_not_an_export_target() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("original.drawio");
        let alias = dir.path().join("alias.xml");
        fs::write(&input, b"before").unwrap();
        fs::hard_link(&input, &alias).unwrap();
        let args = Args::try_parse_from([
            "app",
            "-x",
            "-o",
            alias.to_str().unwrap(),
            input.to_str().unwrap(),
        ])
        .unwrap();
        assert!(Batch::plan(args).is_err());
        assert_eq!(fs::read(&input).unwrap(), b"before");
    }
    #[test]
    fn ranges_and_output_safety() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("input.xml");
        fs::write(&path, "test").unwrap();
        let parse = |range: &str, out: &str| {
            Args::try_parse_from(["app", "-x", "-g", range, "-o", out, path.to_str().unwrap()])
                .unwrap()
        };
        assert!(Batch::plan(parse("0..1", "bad.pdf")).is_err());
        assert!(Batch::plan(parse("1..3", path.to_str().unwrap())).is_err());
        let b = Batch::plan(parse("1..3", "ok.png")).unwrap();
        assert_eq!(b.args.options.format, "png");
        assert_eq!(b.args.options.to, Some(3));
    }
}
