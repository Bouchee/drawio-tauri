mod embedded;
mod html;
use crate::format::{classify, Format};
use base64::{engine::general_purpose::STANDARD, Engine};
use clap::Parser;
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{Manager, WebviewWindow};

#[derive(Parser, Debug, Clone)]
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
    /// Desktop interface scale (0.25 to 5)
    #[arg(short='z', long, value_parser=parse_zoom, conflicts_with="export")]
    pub zoom: Option<f64>,
    #[arg(short = 'r', long)]
    recursive: bool,
    /// Keep existing files and number new exports before the extension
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
include!("../../gen/cli-rules.rs");
#[cfg(test)]
mod upstream_tests;

#[derive(clap::Args, Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    #[arg(short,long,default_value="pdf",value_parser=FORMATS)]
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
        .filter(|v| crate::platform::INTERFACE_ZOOM.contains(v))
        .ok_or_else(|| "Expected a zoom factor between 0.25 and 5".into())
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
include!("../../gen/scan-extensions.rs");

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
        if kind.is_file() && SCAN_EXTENSIONS.contains(&extension(&path).as_str()) {
            out.push(path)
        }
    }
    Ok(())
}
#[derive(Clone)]
struct Job {
    input: PathBuf,
    output: PathBuf,
    existing: Option<(u64, u64)>,
}
impl Job {
    // Match Desktop getUnusedFileName for the exported title and again at write time.
    fn output_path(&self, check: bool) -> io::Result<PathBuf> {
        let mut path = self.output.clone();
        if check {
            for counter in 1u64.. {
                match fs::symlink_metadata(&path) {
                    Err(e) if e.kind() == io::ErrorKind::NotFound => break,
                    Err(e) => return Err(e),
                    Ok(_) => {}
                }
                let mut name = self.output.file_stem().unwrap().to_os_string();
                name.push(format!("-{counter}"));
                if let Some(ext) = self.output.extension() {
                    name.push(".");
                    name.push(ext);
                }
                path.set_file_name(name);
            }
        }
        Ok(path)
    }

    fn native_diagram(&self) -> bool {
        matches!(
            classify(&self.input),
            Some(Format::Drawio | Format::Dio | Format::Xml)
        )
    }
}
struct Active {
    id: usize,
    job: Job,
    #[cfg(target_os = "macos")]
    viewer_input: std::sync::Arc<std::sync::OnceLock<Result<Vec<u8>, String>>>,
    #[cfg(target_os = "macos")]
    pdf: Option<super::export::PdfSession>,
}

struct Batch {
    args: Args,
    queue: VecDeque<Job>,
    active: HashMap<String, Active>,
    in_flight: usize,
    next_id: usize,
    failed: bool,
}
fn identity(path: &Path) -> io::Result<Option<(u64, u64)>> {
    match fs::symlink_metadata(path) {
        #[cfg(windows)]
        Ok(m) if m.is_file() => crate::document::storage::file_id(&fs::File::open(path)?).map(Some),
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
impl Options {
    // Resolve the destination extension before applying any format-specific rules.
    fn normalize_export(&mut self) -> io::Result<()> {
        let format = self.format.as_str();
        if format == "html" {
            if self.layout.is_some() {
                return Err(invalid("Layout is not supported for HTML export"));
            }
            if self.normalize {
                return Err(invalid("Normalize is not supported for HTML export"));
            }
            if self.layers.is_some() || self.all_layers_bounds {
                return Err(invalid("Layer selection is not supported for HTML export"));
            }
        }
        if self.optimize_svg && format != "svg" {
            eprintln!("Warning: ignored for {format} export (SVG format only): --optimize-svg");
            self.optimize_svg = false;
        }
        self.all_pages &= ALL_PAGE_FORMATS.contains(&format);
        self.crop &= format == "pdf";
        Ok(())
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
        let single = args.output.as_ref().filter(|p| {
            (!many || args.check)
                && !p.is_dir()
                && (p.extension().is_some() || (args.check && p.is_file()))
        });
        if let Some(dest) = single.filter(|p| p.extension().is_some()) {
            opt.format = extension(dest);
            if !FORMATS.contains(&opt.format.as_str()) {
                return Err(invalid("Unsupported output extension"));
            }
        }
        opt.normalize_export()?;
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
                // A skipped preview is still an input. Never overwrite it with another job.
                sources.insert(identity(&input)?.ok_or_else(|| invalid("Missing input"))?);
                if folder
                    && classify(&input) == Some(Format::Embedded)
                    && !embedded::contains_diagram(&extension(&input), &fs::read(&input)?)
                {
                    println!("Skipping {} (no diagram data)", input.display());
                    continue;
                }
                let relative = input.strip_prefix(base).unwrap();
                let output = single
                    .cloned()
                    .unwrap_or_else(|| dest.join(relative).with_extension(&opt.format));
                if folder && single.is_none() {
                    let mut nested = dest.to_path_buf();
                    for component in relative.parent().unwrap().components() {
                        nested.push(component);
                        if nested.is_symlink() {
                            return Err(invalid("Refusing redirected output directory"));
                        }
                    }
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
                let existing = if args.check { None } else { identity(&output)? };
                if !args.check
                    && (!outputs.insert(output.to_string_lossy().to_lowercase())
                        || existing.is_some_and(|id| !existing_outputs.insert(id)))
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
        if sources.is_empty() && !args.check {
            return Err(invalid("No matching files"));
        }
        Ok(Self {
            args,
            queue,
            active: HashMap::new(),
            in_flight: 0,
            next_id: 0,
            failed: false,
        })
    }
}
type Work = Mutex<Batch>;

#[cfg(target_os = "macos")]
pub(super) fn with_pdf_session<T>(
    window: &WebviewWindow,
    job_id: Option<usize>,
    update: impl FnOnce(&mut super::export::PdfSession) -> Result<T, String>,
) -> Result<Option<T>, String> {
    let Some(state) = window.try_state::<Work>() else {
        // An editor always captures with a new view.
        return job_id
            .is_none()
            .then_some(None)
            .ok_or_else(|| "Expired job".into());
    };
    let mut batch = state.lock().unwrap();
    if !batch.current_pdf(window.label(), job_id) {
        return Err("Expired job".into());
    }
    let active = batch.active.get_mut(window.label()).unwrap();
    update(active.pdf.as_mut().ok_or("No active PDF job")?).map(Some)
}

#[cfg(windows)]
pub(super) fn allows_pdf_capture(window: &WebviewWindow, job_id: Option<usize>) -> bool {
    let Some(state) = window.try_state::<Work>() else {
        return job_id.is_none()
            && window
                .try_state::<super::Store>()
                .is_some_and(|store| super::editor_ready(&store, window.label()));
    };
    let batch = state.lock().unwrap();
    batch.current_pdf(window.label(), job_id)
}

struct PreparedJob {
    job: Job,
    value: serde_json::Value,
    check: bool,
    #[cfg(target_os = "macos")]
    viewer_input: Option<std::sync::Arc<std::sync::OnceLock<Result<Vec<u8>, String>>>>,
}

impl PreparedJob {
    fn into_payload(mut self) -> Result<serde_json::Value, String> {
        let output = self.job.output_path(self.check).map_err(|e| e.to_string())?;
        self.value["outputName"] =
            serde_json::json!(output.file_name().unwrap().to_string_lossy());
        let read = || fs::read(&self.job.input).map_err(|e| e.to_string());
        // A viewer can request the same job again after navigating to the full editor.
        #[cfg(target_os = "macos")]
        let bytes = if let Some(cache) = &self.viewer_input {
            cache.get_or_init(read).clone()
        } else {
            read()
        };
        #[cfg(not(target_os = "macos"))]
        let bytes = read();
        self.value["data"] = STANDARD.encode(bytes?).into();
        mark("read");
        Ok(self.value)
    }
}

#[tauri::command]
fn cli_job(
    window: WebviewWindow,
    job_id: usize,
    state: tauri::State<Work>,
) -> Result<serde_json::Value, String> {
    let prepared = prepare_job(&mut state.lock().unwrap(), window.label(), job_id)?;
    prepared.into_payload()
}

fn prepare_job(batch: &mut Batch, label: &str, job_id: usize) -> Result<PreparedJob, String> {
    #[cfg(target_os = "macos")]
    let viewer = batch.use_viewer(label);
    let active = batch
        .active
        .get_mut(label)
        .filter(|active| active.id == job_id)
        .ok_or("Expired job")?;
    mark("job");
    let job = active.job.clone();
    let mut value = serde_json::to_value(&batch.args.options).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    if batch.args.options.format == "pdf" {
        value["pdfBatch"] = super::export::pdf_batch();
    }
    value["nativeDiagram"] = job.native_diagram().into();
    value["name"] = job
        .input
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_string()
        .into();
    #[cfg(target_os = "macos")]
    let viewer_input = viewer.then(|| active.viewer_input.clone());
    #[cfg(target_os = "macos")]
    if batch.args.options.format == "pdf" {
        active.pdf.get_or_insert_default();
    }
    Ok(PreparedJob {
        job,
        value,
        check: batch.args.check,
        #[cfg(target_os = "macos")]
        viewer_input,
    })
}

#[cfg(test)]
fn job_payload(batch: &mut Batch, label: &str, job_id: usize) -> Result<serde_json::Value, String> {
    prepare_job(batch, label, job_id)?.into_payload()
}
fn write(job: &Job, data: String, args: &Args) -> io::Result<PathBuf> {
    mark("ipc");
    let bytes = if args.options.format == "svg" {
        data.into_bytes()
    } else {
        STANDARD.decode(data).map_err(io::Error::other)?
    };
    write_bytes(job, &bytes, args)
}

fn write_bytes(job: &Job, bytes: &[u8], args: &Args) -> io::Result<PathBuf> {
    if bytes.is_empty() {
        return Err(invalid("Empty export"));
    }
    // A batch subdirectory can be redirected while the page is rendering.
    let parent = job.output.parent().unwrap();
    if parent.canonicalize()? != parent {
        return Err(invalid("Refusing redirected output directory"));
    }
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    mark("decoded");
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    let output = job.output_path(args.check)?;
    if identity(&output)? != job.existing {
        return Err(invalid("Output changed during export"));
    }
    if job.existing.is_none() {
        tmp.persist_noclobber(&output)?;
    } else {
        tmp.persist(&output)?;
    }
    Ok(output)
}
#[tauri::command]
async fn cli_done(
    window: WebviewWindow,
    job_id: usize,
    data: Option<String>,
    error: Option<String>,
    profile: Option<serde_json::Value>,
    reuse: Option<bool>,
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
        reuse,
    )
}
#[derive(Debug, PartialEq)]
enum Advance {
    Reuse(usize),
    Restart(usize),
    Retire,
    Exit(i32),
}

impl Batch {
    #[cfg(any(test, target_os = "macos"))]
    fn use_viewer(&self, label: &str) -> bool {
        let opt = &self.args.options;
        let supported = match opt.format.as_str() {
            "pdf" => true,
            // The viewer cannot reuse its page. Keep both full editors warm for longer batches.
            "svg" if self.next_id + self.queue.len() <= 2 => {
                !opt.embed_svg_images
                    && opt.embed_svg_fonts
                    && !opt.embed_svg_metadata
                    && !opt.optimize_svg
                    && opt.svg_links_target == "auto"
            }
            _ => false,
        };
        supported
            && !self.args.check
            && !opt.embed
            && !opt.normalize
            && opt.layout.is_none()
            && opt.layers.is_none()
            && !opt.all_layers_bounds
            && !opt.crop
            && !opt.transparent
            && opt.border == 0
            && opt.width.is_none()
            && opt.height.is_none()
            && opt.scale.is_none()
            && opt.theme.is_none()
            && opt.from.is_none()
            && !opt.all_pages
            && opt.size == "diagram"
            && self.active.get(label).is_some_and(|task| {
                label == format!("cli-{}", task.id) && task.job.native_diagram()
            })
    }

    fn begin(&mut self) -> std::ops::Range<usize> {
        // -k must assign numbered destinations in input order, even when a file fails.
        let limit = match (self.args.options.format.as_str(), self.args.check) {
            ("pdf", false) => 3,
            ("svg", false) => 2,
            _ => 1,
        };
        let count = limit.min(self.queue.len());
        for _ in 0..count {
            self.assign(None);
        }
        0..count
    }

    fn assign(&mut self, window: Option<&str>) -> usize {
        let id = self.next_id;
        self.next_id += 1;
        let label = window
            .map(str::to_owned)
            .unwrap_or_else(|| format!("cli-{id}"));
        self.active.insert(
            label,
            Active {
                id,
                job: self.queue.pop_front().unwrap(),
                #[cfg(target_os = "macos")]
                viewer_input: Default::default(),
                #[cfg(target_os = "macos")]
                pdf: None,
            },
        );
        id
    }

    fn current(&self, label: &str, id: usize) -> bool {
        self.active.get(label).is_some_and(|job| job.id == id)
    }

    fn current_pdf(&self, label: &str, job_id: Option<usize>) -> bool {
        self.args.options.format == "pdf" && job_id.is_some_and(|id| self.current(label, id))
    }

    fn take_job(
        &mut self,
        label: &str,
        id: usize,
        result: Result<String, String>,
    ) -> Option<(Job, Result<String, String>, Active)> {
        // Both delayed IPC and timers can outlive a job in a reused window.
        if !self.current(label, id) {
            return None;
        }
        let retired = self.active.remove(label).unwrap();
        self.in_flight += 1;
        #[cfg(target_os = "macos")]
        let result = if retired
            .pdf
            .as_ref()
            .is_some_and(super::export::PdfSession::cancel)
        {
            result.and(Err("PDF capture in progress".into()))
        } else {
            result
        };
        let job = retired.job.clone();
        Some((job, result, retired))
    }

    fn finalize(
        &mut self,
        label: &str,
        job: &Job,
        result: Result<PathBuf, String>,
        reuse: Option<bool>,
    ) -> (Advance, u64) {
        self.in_flight -= 1;
        let reuse = match result {
            Ok(output) => {
                println!("{} -> {}", job.input.display(), output.display());
                reuse.unwrap_or(self.args.options.format == "svg")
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
        let advance = if reuse {
            Advance::Reuse(self.assign(Some(label)))
        } else if !self.queue.is_empty() {
            Advance::Restart(self.assign(None))
        } else if self.active.is_empty() && self.in_flight == 0 {
            Advance::Exit(self.failed as i32)
        } else {
            Advance::Retire
        };
        (advance, self.args.timeout)
    }

    #[cfg(test)]
    fn complete(
        &mut self,
        label: &str,
        id: usize,
        result: Result<String, String>,
        reuse: Option<bool>,
    ) -> Option<(Advance, Active)> {
        let (job, result, retired) = self.take_job(label, id, result)?;
        let written = result.and_then(|s| write(&job, s, &self.args).map_err(|e| e.to_string()));
        let (advance, _) = self.finalize(label, &job, written, reuse);
        Some((advance, retired))
    }
}

fn finish(
    app: &tauri::AppHandle,
    label: &str,
    job_id: usize,
    result: Result<String, String>,
    reuse: Option<bool>,
) -> Option<usize> {
    let state = app.state::<Work>();
    let (job, result, retired, args) = {
        let mut batch = state.lock().unwrap();
        let (job, result, retired) = batch.take_job(label, job_id, result)?;
        (job, result, retired, batch.args.clone())
    };
    // Releasing a cached WKWebView can synchronously wait for the main thread.
    drop(retired);
    let written = result.and_then(|s| write(&job, s, &args).map_err(|e| e.to_string()));
    let (advance, timeout) = state.lock().unwrap().finalize(label, &job, written, reuse);
    match advance {
        Advance::Reuse(next) => {
            arm_timeout(app, label, next, timeout);
            return Some(next);
        }
        Advance::Restart(next) => start(app, next),
        Advance::Retire => {}
        Advance::Exit(code) => app.exit(code),
    }
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.destroy();
    }
    None
}
fn start(app: &tauri::AppHandle, index: usize) {
    let state = app.state::<Work>();
    let batch = state.lock().unwrap();
    let timeout = batch.args.timeout;
    let label = format!("cli-{index}");
    let svg = batch.args.options.format == "svg";
    #[cfg(target_os = "macos")]
    let viewer = batch.use_viewer(&label);
    drop(batch);
    let mut config = app.config().app.windows[0].clone();
    // Keep the configured offline and startup flags on the headless page.
    config.url = tauri::WebviewUrl::App(
        config
            .url
            .to_string()
            .replacen("index.html", "cli.html", 1)
            .into(),
    );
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
    #[cfg(target_os = "macos")]
    let init = format!("{init};window.cliViewer={viewer}");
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
            finish(&app, &label, index, Err("Export timed out".into()), None);
        });
    }
}
pub fn run(
    args: Args,
    context: tauri::Context<tauri::Wry>,
) -> Result<(), Box<dyn std::error::Error>> {
    mark("context");
    let mut batch = Batch::plan(args)?;
    batch.failed = html::write_ready(&mut batch)?;
    if batch.queue.is_empty() {
        if batch.failed {
            return Err("HTML export failed".into());
        }
        return Ok(());
    }
    let windows = batch.begin();
    tauri::Builder::default()
        .manage(Mutex::new(batch))
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            for index in windows {
                start(app.handle(), index);
            }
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
mod tests;
