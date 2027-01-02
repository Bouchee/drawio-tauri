use rmcp::{model::*, service::RequestContext, ErrorData, RoleServer, ServerHandler, ServiceExt};
use serde_json::Value;
#[path = "../../../shared/rust/codec.rs"]
mod codec;
#[path = "../../../shared/rust/embedded.rs"]
mod embedded;
mod pages;
mod tools;
use std::{env, io::Write, path::PathBuf, process::Stdio};
#[path = "../../../shared/rust/storage.rs"]
mod document;
#[path = "../../../shared/rust/format.rs"]
mod format;
mod live;
#[path = "../../../shared/rust/ipc.rs"]
mod live_ipc;
mod worker;
use tokio::{process::Command, sync::Mutex};
use worker::Worker;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

// The disk tools intentionally support fewer formats than the desktop editor.
fn page_input(path: &std::path::Path, operation: &str) -> Result<Option<embedded::Format>> {
    use format::Format;
    if let Some(image) = embedded::format(path) {
        return match operation {
            "list_pages" | "get_page" => Ok(Some(image)),
            _ => Err("Embedded diagrams are read-only. Save as .drawio to edit.".into()),
        };
    }
    match format::classify(path) {
        Some(Format::Drawio) => Ok(None),
        Some(Format::Xml) if operation != "create_drawio_file" => Ok(None),
        _ => Err("Unsupported diagram extension".into()),
    }
}

#[test]
fn disk_formats_preserve_mcp_permissions() {
    for (name, read, update, create) in [
        ("a.DRAWIO", true, true, true),
        ("a.xml", true, true, false),
        ("a.drawio.PNG", true, false, false),
        ("a.drawio.svg", true, false, false),
        ("a.dio", false, false, false),
        ("a.png", false, false, false),
        ("a.drawio.pdf", false, false, false),
        ("a.vsdx", false, false, false),
    ] {
        for (op, allowed) in [
            ("list_pages", read),
            ("get_page", read),
            ("set_page", update),
            ("create_drawio_file", create),
        ] {
            assert_eq!(
                page_input(name.as_ref(), op).is_ok(),
                allowed,
                "{op} {name}"
            );
        }
    }
}

struct Host {
    bin: PathBuf,
    tools: Vec<Tool>,
    // The page tools read, modify, then replace a file. Serialize jobs per session.
    jobs: Mutex<Session>,
}

struct Session {
    worker: Option<Worker>,
    seen: pages::Reads,
}

impl Host {
    async fn run(&self, request: CallToolRequestParams) -> Result<CallToolResult> {
        if let Some(index) = live_ipc::QUERIES
            .iter()
            .position(|name| *name == request.name)
        {
            if index < 3
                && request
                    .arguments
                    .as_ref()
                    .is_some_and(|args| !args.is_empty())
            {
                return Err("Live reads take no arguments".into());
            }
            return tokio::task::spawn_blocking(move || {
                live::query(index, Value::Object(request.arguments.unwrap_or_default()))
            })
            .await?;
        }
        let name = request.name.to_string();
        let mut args = Value::Object(request.arguments.unwrap_or_default());
        if name == "get_drawio_reference" {
            let reference = tools::reference(args["format"].as_str())?;
            return Ok(CallToolResult::success(vec![ContentBlock::text(reference)]));
        }
        let mut session = self.jobs.lock().await;
        let mermaid = name == "open_drawio_mermaid";
        let create = name == "create_drawio_file";
        let mut file = None;
        if matches!(
            name.as_str(),
            "list_pages" | "get_page" | "set_page" | "create_drawio_file"
        ) {
            let path = args["path"].take();
            let path = std::path::absolute(path.as_str().ok_or("Missing file path")?)?;
            let image = page_input(&path, &name)?;
            let path = path
                .parent()
                .ok_or("Missing parent")?
                .canonicalize()?
                .join(path.file_name().ok_or("Missing filename")?);
            if !create {
                let reply = session.seen.run(&name, path, &args, image)?;
                return Ok(CallToolResult::success(vec![ContentBlock::text(reply)]));
            }
            if document::stamp(&path)?.is_some() {
                return Err("File already exists".into());
            }
            file = Some(path);
        }
        if create || name == "open_drawio_xml" {
            let xml = args["content"].as_str().ok_or("Expected XML content")?;
            let expanded = pages::expand_input(xml)?;
            if expanded.as_ref() != xml {
                args["content"] = Value::String(expanded.into_owned());
            }
        }
        let operation = match name.as_str() {
            "create_drawio_file" | "open_drawio_xml" => "xml",
            "open_drawio_csv" => "csv",
            "open_drawio_mermaid" => "mermaid",
            "search_shapes" => "search",
            _ => return Err("Unknown drawing operation".into()),
        };
        let job = serde_json::json!({"operation":operation,"args":args});
        // Cancellation or a broken pipe drops the worker, so a stale reply cannot
        // be consumed by the next caller. Never replay a failed request.
        if let Some(worker) = &mut session.worker {
            if worker.exited()? {
                session.worker = None;
            }
        }
        let mut worker = match session.worker.take() {
            Some(w) => w,
            None => Worker::start(&self.bin)?,
        };
        let result = worker.call(job).await?;
        session.worker = Some(worker);
        if let Some(error) = result["error"].as_str() {
            return Err(error.to_owned().into());
        }
        if name == "search_shapes" {
            let matches = result["matches"]
                .as_array()
                .ok_or("Missing shape results")?;
            let reply = if matches.is_empty() {
                "No matching shapes found".to_string()
            } else {
                serde_json::to_string_pretty(matches)?
            };
            return Ok(CallToolResult::success(vec![ContentBlock::text(reply)]));
        }
        let raw = result["diagram"].as_str().ok_or("Missing drawing result")?;
        let data = if mermaid {
            raw.to_owned()
        } else {
            pages::wrap(raw)?
        };
        if let Some(path) = file {
            document::commit(&path, None, data.as_bytes(), true)?;
            session.seen.forget(&path);
            let mut text = format!("Created {}", path.display());
            append_notes(&mut text, &result);
            return Ok(CallToolResult::success(vec![ContentBlock::text(text)]));
        }
        let folder = env::home_dir()
            .ok_or("missing home directory")?
            .join("Drawio MCP");
        std::fs::create_dir_all(&folder)?;
        let mut file = tempfile::Builder::new()
            .prefix("diagram-")
            .suffix(if mermaid { ".mmd" } else { ".drawio" })
            .tempfile_in(folder)?;
        file.write_all(data.as_bytes())?;
        let (_, path) = file.keep()?;
        #[cfg(unix)]
        {
            let app = self
                .bin
                .ancestors()
                .nth(2)
                .ok_or("missing application bundle")?;
            let status = Command::new("/usr/bin/open")
                .arg("-a")
                .arg(app)
                .arg(&path)
                .stdout(Stdio::null())
                .status()
                .await?;
            if !status.success() {
                return Err(format!("Could not open Tauri. Saved {}", path.display()).into());
            }
        }
        #[cfg(windows)]
        Command::new(self.bin.join("drawio-tauri.exe"))
            .arg(&path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let mut text = format!("Sent to draw.io Tauri: {}", path.display());
        if mermaid {
            text.push_str("\nSave the imported diagram as .drawio before editing pages.");
        }
        append_notes(&mut text, &result);
        Ok(CallToolResult::success(vec![ContentBlock::text(text)]))
    }
}

fn append_notes(text: &mut String, result: &Value) {
    for note in result["notes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        text.push('\n');
        text.push_str(note);
    }
}

impl ServerHandler for Host {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("drawio-mcp", env!("CARGO_PKG_VERSION")))
    }
    fn get_tool(&self, name: &str) -> Option<Tool> {
        self.tools.iter().find(|t| t.name == name).cloned()
    }
    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> std::result::Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(self.tools.clone()))
    }
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _: RequestContext<RoleServer>,
    ) -> std::result::Result<CallToolResponse, ErrorData> {
        if self.get_tool(&request.name).is_none() {
            return Err(ErrorData::invalid_params("Unknown draw.io tool", None));
        }
        Ok(self
            .run(request)
            .await
            .unwrap_or_else(|err| CallToolResult::error(vec![ContentBlock::text(err.to_string())]))
            .into())
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let bin = env::current_exe()?
        .canonicalize()?
        .parent()
        .ok_or("missing executable directory")?
        .to_owned();
    let tools = tools::catalog()?;
    let host = Host {
        bin,
        tools,
        jobs: Mutex::new(Session {
            worker: None,
            seen: pages::Reads::default(),
        }),
    };
    host.serve(rmcp::transport::stdio())
        .await?
        .waiting()
        .await?;
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn reference_query_bypasses_session_lock() {
    let host = Host {
        bin: PathBuf::new(),
        tools: Vec::new(),
        jobs: Mutex::new(Session {
            worker: None,
            seen: pages::Reads::default(),
        }),
    };
    let _held = host.jobs.lock().await;
    let request = CallToolRequestParams::new("get_drawio_reference")
        .with_arguments(serde_json::json!({"format":"xml"}).as_object().unwrap().clone());
    let result = tokio::time::timeout(std::time::Duration::from_secs(1), host.run(request))
        .await
        .expect("reference query blocked on session lock")
        .unwrap();
    assert!(!result.content.is_empty());
}
