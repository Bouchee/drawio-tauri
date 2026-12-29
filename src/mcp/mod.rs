use crate::{document::storage as document, live::ipc as live_ipc};
use rmcp::{model::*, service::RequestContext, ErrorData, RoleServer, ServerHandler, ServiceExt};
use serde_json::Value;
use std::{env, io::Write, path::PathBuf, process::Stdio};
mod codec;
mod embedded;
mod live;
mod pages;
mod tools;
mod worker;
use tokio::{process::Command, sync::Mutex};
use worker::Worker;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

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
        let mut session = self.jobs.lock().await;
        let name = request.name.to_string();
        let mermaid = name == "open_drawio_mermaid";
        let mut args = Value::Object(request.arguments.unwrap_or_default());
        let create = name == "create_drawio_file";
        let mut file = None;
        if matches!(
            name.as_str(),
            "list_pages" | "get_page" | "set_page" | "create_drawio_file"
        ) {
            let path = args["path"].take();
            let path = std::path::absolute(path.as_str().ok_or("Missing file path")?)?;
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let image = embedded::format(&path);
            if image.is_some() {
                if !matches!(name.as_str(), "list_pages" | "get_page") {
                    return Err("Embedded diagrams are read-only. Save as .drawio to edit.".into());
                }
            } else if ext != "drawio" && (create || ext != "xml") {
                return Err("Unsupported diagram extension".into());
            }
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
        if name == "get_drawio_reference" {
            let reference = tools::reference(args["format"].as_str())?;
            return Ok(CallToolResult::success(vec![ContentBlock::text(reference)]));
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
            .tempfile_in(&folder)?;
        file.write_all(data.as_bytes())?;
        let (_, path) = file.keep()?;
        #[cfg(all(unix, feature = "tauri-editor"))]
        {
            let app = self
                .bin
                .ancestors()
                .nth(2)
                .filter(|app| {
                    app.extension().is_some_and(|ext| ext == "app")
                        && app.join("Contents/MacOS") == self.bin
                        && self.bin.join(live::EDITOR).is_file()
                })
                .ok_or("missing Tauri application bundle")?;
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
        #[cfg(all(target_os = "macos", not(feature = "tauri-editor")))]
        let _opening = {
            // Serialize cold starts across clients until the editor owns its socket.
            let guard = std::fs::File::open(&folder)?;
            guard
                .try_lock()
                .map_err(|e| format!("Editor launch busy ({e}). Saved {}", path.display()))?;
            guard
        };
        #[cfg(all(target_os = "macos", not(feature = "tauri-editor")))]
        let launch = {
            let file = path.clone();
            !tokio::task::spawn_blocking(move || live::forward(&file))
                .await?
                .map_err(|e| format!("{e}. Saved {}", path.display()))?
        };
        #[cfg(windows)]
        let launch = true;
        #[cfg(any(windows, not(feature = "tauri-editor")))]
        if launch {
            let mut child = Command::new(self.bin.join(format!(
                "{}{}",
                live::EDITOR,
                env::consts::EXE_SUFFIX
            )))
            .arg(&path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                format!(
                    "Could not open {} ({e}). Saved {}",
                    live::EDITOR,
                    path.display()
                )
            })?;
            tokio::spawn(async move {
                let _ = child.wait().await;
            });
            #[cfg(target_os = "macos")]
            live::wait_for_editor()
                .await
                .map_err(|e| format!("{e}. Saved {}", path.display()))?;
        }
        let editor = if cfg!(feature = "tauri-editor") {
            "draw.io Tauri"
        } else {
            "draw.io"
        };
        let mut text = format!("Sent to {editor}: {}", path.display());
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

pub async fn serve() -> Result<()> {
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
