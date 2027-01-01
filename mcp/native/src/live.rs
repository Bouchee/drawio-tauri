use crate::{
    live_ipc::{address, check, MAX_ARGS, QUERIES},
    Result,
};
use rmcp::model::{CallToolResult, ContentBlock, Tool};
use serde_json::{json, Value};
#[cfg(unix)]
use std::{
    io::{Read, Write},
    os::unix::net::UnixStream,
};

pub fn tools() -> Result<Vec<Tool>> {
    let descriptions=[
        "Read the last focused Tauri document title, local path, current page and unsavedChanges flag.",
        "Read the current page as live mxGraphModel XML, including unsaved model changes.",
        "Read selected live cells, including IDs, labels, parent IDs and connector endpoints.",
    ];
    let mut tools:Vec<Tool>=QUERIES.iter().zip(descriptions).map(|(name,description)|{
        Ok(serde_json::from_value(json!({
            "name":name,
            "description":format!("{description} Uses the last focused editor in this app. When editing is true, uncommitted typing may be absent. Never reads a disk fallback."),
            "inputSchema":{"type":"object","properties":{},"additionalProperties":false},
            "annotations":{"readOnlyHint":true,"destructiveHint":false,"openWorldHint":false}
        }))?)
    }).collect::<Result<_>>()?;
    let edits: Value =
        serde_json::from_str(include_str!("../../../src-tauri/src/live/edits.json"))?;
    let fields = &edits["fields"];
    let properties = |mapping: &Value| -> Result<serde_json::Map<String, Value>> {
        let mut props = serde_json::Map::new();
        for (key, rule) in mapping.as_object().ok_or("Missing live fields")? {
            let field = fields
                .get(rule.as_str().ok_or("Invalid field name")?)
                .ok_or("Unknown live field")?;
            props.insert(key.clone(), field.clone());
        }
        Ok(props)
    };
    for &name in &QUERIES[3..] {
        let op = &edits["operations"][name];
        let description = op["description"].as_str().ok_or("Missing live operation")?;
        let mut props = properties(&op["args"])?;
        if let Some(batch) = props.get_mut("cells") {
            let mut cell = properties(&edits["cell"])?;
            if let Some(extra) = op.get("cellExtra") {
                cell.extend(properties(extra)?);
            }
            batch["items"] = json!({"type":"object","properties":cell,"required":op["cellRequired"],"additionalProperties":false});
            if let Some(min) = op.get("minProperties") {
                batch["items"]["minProperties"] = min.clone();
            }
        }
        let schema = json!({"type":"object","properties":props,"required":op["required"],"additionalProperties":false});
        tools.push(serde_json::from_value(json!({
            "name":name,"description":format!("{description} Modifies the live Tauri canvas. Normal autosave applies. Arguments are limited to {MAX_ARGS} JSON bytes. Supply revision from a fresh live read or previous edit. On conflict or timeout read again before deciding."),
            "inputSchema":schema,"annotations":{"readOnlyHint":false,"destructiveHint":true,"openWorldHint":false}
        }))?);
    }
    Ok(tools)
}

pub fn query(index: usize, args: Value) -> Result<CallToolResult> {
    let bytes = serde_json::to_vec(&args)?;
    if bytes.len() > MAX_ARGS {
        return Err(format!("Live arguments exceed {MAX_ARGS} bytes").into());
    }
    let reply = exchange(index, &bytes)?;
    if reply.is_empty() {
        return Err("Editor closed the connection without a reply. Check the app installation and retry a read.".into());
    }
    let payload: Value = serde_json::from_str(&reply)?;
    if let Some(error) = payload["error"].as_str() {
        return Err(error.to_owned().into());
    }
    Ok(CallToolResult::success(vec![ContentBlock::text(reply)]))
}

#[cfg(unix)]
fn exchange(index: usize, bytes: &[u8]) -> Result<String> {
    let mut stream = UnixStream::connect(address()?)
        .map_err(|e| format!("Open a diagram in this draw.io Tauri installation first ({e})"))?;
    check(&stream, "drawio-tauri")?;
    stream.write_all(&[index as u8])?;
    stream.write_all(bytes)?;
    stream.shutdown(std::net::Shutdown::Write)?;
    let mut reply = String::new();
    const LIMIT: u64 = 32 * 1024 * 1024;
    stream.take(LIMIT + 1).read_to_string(&mut reply)?;
    if reply.len() as u64 > LIMIT {
        return Err("Editor snapshot exceeds 32 MiB".into());
    }
    Ok(reply)
}

#[cfg(windows)]
fn exchange(index: usize, bytes: &[u8]) -> Result<String> {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::windows::named_pipe::ClientOptions,
        time::timeout,
    };
    tokio::runtime::Handle::current().block_on(async {
        timeout(std::time::Duration::from_secs(6), async {
            let path = address()?;
            // A concurrent client can take the only listening instance. Retry
            // only the open, within the same deadline, never a sent request.
            let mut pipe = loop {
                match ClientOptions::new().open(&path) {
                    Err(e)
                        if e.raw_os_error()
                            == Some(windows_sys::Win32::Foundation::ERROR_PIPE_BUSY as i32) =>
                    {
                        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    }
                    Err(e) => {
                        return Err(format!(
                            "Open a diagram in this draw.io Tauri installation first ({e})"
                        )
                        .into())
                    }
                    Ok(pipe) => break pipe,
                }
            };
            check(&pipe, "drawio-tauri")?;
            pipe.write_u8(index as u8).await?;
            pipe.write_u32(bytes.len() as u32).await?;
            pipe.write_all(bytes).await?;
            let len = pipe.read_u32().await? as usize;
            if len > 32 * 1024 * 1024 {
                return Err("Editor snapshot exceeds 32 MiB".into());
            }
            let mut reply = vec![0; len];
            pipe.read_exact(&mut reply).await?;
            let _ = pipe.write_u8(1).await;
            Ok(String::from_utf8(reply)?)
        })
        .await?
    })
}
