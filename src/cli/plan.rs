use base64::{engine::general_purpose::STANDARD, Engine};
use clap::Parser;
use serde::Serialize;
use std::{
    collections::{HashSet, VecDeque},
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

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
    /// Keep existing files and number new exports before the extension
    #[arg(short = 'k', long)]
    check: bool,
    /// Destination file (extension takes precedence) or directory
    #[arg(short, long)]
    output: Option<PathBuf>,
    /// Per-file timeout in seconds (0 disables it)
    #[arg(long,default_value_t=0,value_parser=clap::value_parser!(u64).range(0..=86400))]
    pub timeout: u64,
    /// Deprecated. An explicit --theme takes precedence.
    #[arg(long,value_parser=["auto","light","dark"])]
    svg_theme: Option<String>,
    #[command(flatten)]
    pub options: Options,
    pub inputs: Vec<PathBuf>,
}
const FORMATS: [&str; 8] = ["pdf", "png", "jpg", "jpeg", "svg", "xml", "html", "json"];

#[derive(clap::Args, Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    #[arg(short,long,default_value="pdf",value_parser=FORMATS)]
    pub format: String,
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
// Visio 2003 XML (VDX/VSX) cannot be converted by the offline importer.
pub fn diagram_path(path: &Path) -> bool {
    const EXTENSIONS: [&str; 14] = [
        "drawio", "dio", "xml", "png", "svg", "pdf", "vsdx", "vstx", "vssx", "vsd", "vst", "vss",
        "mmd", "mermaid",
    ];
    path.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| EXTENSIONS.iter().any(|name| ext.eq_ignore_ascii_case(name)))
}

pub(super) fn extension(p: &Path) -> String {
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
        if kind.is_file() && (diagram_path(&path) || extension(&path) == "csv") {
            out.push(path)
        }
    }
    Ok(())
}
pub struct Job {
    pub input: PathBuf,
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

    pub fn request(&self, args: &Args) -> Result<serde_json::Value, String> {
        mark("job");
        let mut value = serde_json::to_value(&args.options).map_err(|e| e.to_string())?;
        value["name"] = serde_json::json!(self.input.file_name().unwrap().to_string_lossy());
        let output = self.output_path(args.check).map_err(|e| e.to_string())?;
        value["outputName"] = serde_json::json!(output.file_name().unwrap().to_string_lossy());
        value["data"] = STANDARD
            .encode(fs::read(&self.input).map_err(|e| e.to_string())?)
            .into();
        mark("read");
        Ok(value)
    }

    pub fn write(&self, data: String, args: &Args) -> io::Result<PathBuf> {
        mark("ipc");
        let bytes = if args.options.format == "svg" {
            data.into_bytes()
        } else {
            STANDARD.decode(data).map_err(io::Error::other)?
        };
        self.write_bytes(&bytes, args)
    }

    pub fn write_bytes(&self, bytes: &[u8], args: &Args) -> io::Result<PathBuf> {
        if bytes.is_empty() {
            return Err(invalid("Empty export"));
        }
        // A batch subdirectory can be redirected while the page is rendering.
        let parent = self.output.parent().unwrap();
        if parent.canonicalize()? != parent {
            return Err(invalid("Refusing redirected output directory"));
        }
        let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
        mark("decoded");
        tmp.write_all(bytes)?;
        tmp.as_file().sync_all()?;
        let output = self.output_path(args.check)?;
        if identity(&output)? != self.existing {
            return Err(invalid("Output changed during export"));
        }
        if self.existing.is_none() {
            tmp.persist_noclobber(&output)?;
        } else {
            tmp.persist(&output)?;
        }
        Ok(output)
    }
}
pub struct Batch {
    pub args: Args,
    pub queue: VecDeque<Job>,
}
fn identity(path: &Path) -> io::Result<Option<(u64, u64)>> {
    match fs::symlink_metadata(path) {
        #[cfg(windows)]
        Ok(m) if m.is_file() => super::windows_file::file_id(&fs::File::open(path)?).map(Some),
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
    pub fn plan(mut args: Args) -> io::Result<Self> {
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
                sources.insert(identity(&input)?.ok_or_else(|| invalid("Missing input"))?);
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
        if queue.is_empty() && !args.check {
            return Err(invalid("No matching files"));
        }
        Ok(Self { args, queue })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recursive_import_matches_desktop_formats_and_cli_csv() {
        let dir = tempfile::tempdir().unwrap();
        let formats = [
            "drawio", "DIO", "xml", "png", "svg", "pdf", "vsdx", "VsTx", "vssx", "vsd", "vst",
            "vss", "mmd", "mermaid",
        ];
        for ext in formats {
            let path = dir.path().join(format!("sample.{ext}"));
            assert!(diagram_path(&path));
            fs::write(path, b"").unwrap();
        }
        for ext in ["csv", "vdx", "vsx", "txt"] {
            let path = dir.path().join(format!("sample.{ext}"));
            assert!(!diagram_path(&path));
            fs::write(path, b"").unwrap();
        }
        let mut found = vec![];
        inputs(dir.path(), true, Path::new(""), &mut found).unwrap();
        assert_eq!(found.len(), formats.len() + 1);
        assert!(found
            .iter()
            .all(|p| diagram_path(p) || extension(p) == "csv"));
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
        let plan = Batch::plan(args()).unwrap();
        assert_eq!(plan.queue.len(), 1);
        fs::remove_dir(output.join("nested")).unwrap();
        std::os::unix::fs::symlink(d.path(), output.join("nested")).unwrap();
        assert!(Batch::plan(args()).is_err());
        assert!(plan.queue[0]
            .write(STANDARD.encode(b"data"), &plan.args)
            .is_err());
        assert!(!d.path().join("a.pdf").exists());
    }

    #[test]
    fn export_replaces_only_the_planned_file_and_check_renumbers_at_write_time() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("输入.drawio");
        let output = dir.path().join("out.png");
        fs::write(&input, b"input").unwrap();
        let plan = |mode: &str| {
            let args = Args::try_parse_from([
                "app",
                mode,
                "-o",
                output.to_str().unwrap(),
                input.to_str().unwrap(),
            ])
            .unwrap();
            Batch::plan(args).unwrap()
        };
        let first = plan("-x");
        fs::write(&output, b"old").unwrap();
        let bytes = STANDARD.encode([0, 128, 255]);
        assert!(first.queue[0].write(bytes.clone(), &first.args).is_err());
        let replace = plan("-x");
        let job = &replace.queue[0];
        assert!(job.write("!".into(), &replace.args).is_err());
        assert_eq!(fs::read(&output).unwrap(), b"old");
        job.write(bytes.clone(), &replace.args).unwrap();
        assert_eq!(fs::read(&output).unwrap(), [0, 128, 255]);
        assert!(job.write(bytes, &replace.args).is_err());

        let keep = plan("-xk");
        let job = &keep.queue[0];
        let value = job.request(&keep.args).unwrap();
        assert_eq!(value["name"], "输入.drawio");
        assert_eq!(value["outputName"], "out-1.png");
        assert_eq!(value["format"], "png");
        assert_eq!(value["data"], STANDARD.encode(b"input"));
        fs::write(dir.path().join("out-1.png"), b"other").unwrap();
        job.write(STANDARD.encode(b"new"), &keep.args).unwrap();
        assert_eq!(fs::read(&input).unwrap(), b"input");
        assert_eq!(fs::read(&output).unwrap(), [0, 128, 255]);
        assert_eq!(fs::read(dir.path().join("out-1.png")).unwrap(), b"other");
        assert_eq!(fs::read(dir.path().join("out-2.png")).unwrap(), b"new");
        assert_eq!(dir.path().read_dir().unwrap().count(), 4);
    }

    #[test]
    fn source_alias_is_not_an_export_target() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("original.drawio");
        let alias = dir.path().join("alias.xml");
        fs::write(&input, b"before").unwrap();
        fs::hard_link(&input, &alias).unwrap();
        assert_eq!(identity(&input).unwrap(), identity(&alias).unwrap());
        let args = Args::try_parse_from([
            "app",
            "-x",
            "-o",
            alias.to_str().unwrap(),
            input.to_str().unwrap(),
        ])
        .unwrap();
        assert!(
            Batch::plan(args).is_err_and(|e| e.to_string().contains("Output would replace input"))
        );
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
