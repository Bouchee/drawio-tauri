use super::{
    live_ipc::{address, check, QUERIES},
    Result,
};
use rmcp::model::{CallToolResult, ContentBlock, Tool};
use serde_json::{json, Value};
#[cfg(unix)]
use std::{
    io::{Read, Write},
    os::unix::net::UnixStream,
};

#[cfg(not(feature = "tauri-editor"))]
pub const EDITOR: &str = "drawio-native";
#[cfg(feature = "tauri-editor")]
pub const EDITOR: &str = "drawio-tauri";

pub fn tools() -> Result<Vec<Tool>> {
    let descriptions = [
        "Read the last focused document title, local path, current page and unsavedChanges flag.",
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
    for &name in &QUERIES[3..] {
        let mut schema = json!({"type":"object","properties":{"revision":{"type":"string"}},"required":["revision"],"additionalProperties":false});
        let description = match name {
            "insert_cells" | "update_cells" => {
                let insert = name == "insert_cells";
                let mut props = json!({"label":{"type":"string","maxLength":4096},"x":{"type":"number"},"y":{"type":"number"},"width":{"type":"number","minimum":1},"height":{"type":"number","minimum":1},"fill":{"type":"string","pattern":"^#[0-9a-fA-F]{6}$"},"stroke":{"type":"string","pattern":"^#[0-9a-fA-F]{6}$"}});
                let required = if insert {
                    json!(["x", "y", "label"])
                } else {
                    props["id"] = json!({"type":"string"});
                    json!(["id"])
                };
                schema["properties"]["cells"] = json!({"type":"array","minItems":1,"maxItems":100,"items":{"type":"object","properties":props,"required":required,"additionalProperties":false}});
                schema["required"] = json!(["revision", "cells"]);
                if insert {
                    "Insert rectangles on the active layer. Coordinates are diagram units."
                } else {
                    "Edit existing vertices by ID. Positions are relative to the parent. Plain text labels only."
                }
            }
            "connect_cells" => {
                for key in ["source", "target", "label"] {
                    schema["properties"][key] = json!({"type":"string"});
                }
                schema["required"] = json!(["revision", "source", "target"]);
                "Connect two live vertices by ID with an orthogonal arrow."
            }
            _ => "Undo only the latest MCP edit on the same canvas, if still on top.",
        };
        tools.push(serde_json::from_value(json!({
            "name":name,"description":format!("{description} Modifies the live canvas. Normal autosave applies. Supply revision from a fresh live read or previous edit. On conflict or timeout read again before deciding."),
            "inputSchema":schema,"annotations":{"readOnlyHint":false,"destructiveHint":true,"openWorldHint":false}
        }))?);
    }
    Ok(tools)
}

pub fn query(index: usize, args: Value) -> Result<CallToolResult> {
    let bytes = serde_json::to_vec(&args)?;
    if bytes.len() > super::live_ipc::MAX_ARGS {
        return Err("Live arguments exceed 256 KiB".into());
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
    let stream = UnixStream::connect(address()?)
        .map_err(|e| format!("Open a diagram in this draw.io installation first ({e})"))?;
    send(stream, index as u8, bytes)
}

#[cfg(all(target_os = "macos", not(feature = "tauri-editor")))]
pub fn forward(path: &std::path::Path) -> Result<bool> {
    use std::io::ErrorKind;
    let stream = match UnixStream::connect(address()?) {
        Ok(stream) => stream,
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => {
            return Ok(false)
        }
        Err(e) => return Err(e.into()),
    };
    let name = path.file_name().ok_or("Missing diagram filename")?;
    if send(
        stream,
        super::live_ipc::OPEN_DIAGRAM,
        name.as_encoded_bytes(),
    )? != "ok"
    {
        return Err("Editor did not accept the generated diagram".into());
    }
    Ok(true)
}

#[cfg(all(target_os = "macos", not(feature = "tauri-editor")))]
pub async fn wait_for_editor() -> Result<()> {
    use std::time::Duration;
    let socket = address()?;
    for _ in 0..100 {
        if let Ok(stream) = UnixStream::connect(&socket) {
            return Ok(check(&stream, EDITOR)?);
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    Err("Editor did not start in time".into())
}

#[cfg(unix)]
fn send(mut stream: UnixStream, index: u8, bytes: &[u8]) -> Result<String> {
    check(&stream, EDITOR)?;
    stream.write_all(&[index])?;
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
                            "Open a diagram in this draw.io installation first ({e})"
                        )
                        .into())
                    }
                    Ok(pipe) => break pipe,
                }
            };
            check(&pipe, EDITOR)?;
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
