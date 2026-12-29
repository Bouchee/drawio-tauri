use super::ipc;

use ipc::{address, check, QUERIES};
use std::{io, sync::mpsc, time::Duration};
#[cfg(unix)]
use std::{
    io::{Read, Write},
    os::unix::net::{UnixListener, UnixStream},
};

/// The host queues work on its UI thread. Only the transport thread waits for a reply.
pub type Reply = mpsc::Sender<Result<String, &'static str>>;

pub trait Host: Clone + Send + 'static {
    #[cfg(target_os = "macos")]
    fn open_diagram(&self, _name: &str) -> Result<(), &'static str> {
        Err("Unsupported editor operation")
    }

    fn dispatch(&self, script: String, write: bool, reply: Reply) -> Result<(), String>;
}

pub struct Listener {
    #[cfg(unix)]
    path: std::path::PathBuf,
}

#[cfg(unix)]
impl Drop for Listener {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(unix)]
pub fn start(app: impl Host) -> io::Result<Listener> {
    let path = address()?;
    let listener = match UnixListener::bind(&path) {
        Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
            match UnixStream::connect(&path) {
                Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => {
                    std::fs::remove_file(&path)?
                }
                _ => return Err(e),
            }
            UnixListener::bind(&path)?
        }
        result => result?,
    };
    // Bound concurrent socket waits. Each edit still runs synchronously in its webview.
    for _ in 0..4 {
        let listener = listener.try_clone()?;
        let app = app.clone();
        std::thread::Builder::new()
            .name("drawio-live".into())
            .spawn(move || {
                for mut stream in listener.incoming().flatten() {
                    let response = serve(&app, &mut stream).unwrap_or_else(|error| {
                        serde_json::json!({"error":error.to_string()}).to_string()
                    });
                    let _ = stream.write_all(response.as_bytes());
                }
            })?;
    }
    Ok(Listener { path })
}

#[cfg(unix)]
fn serve(app: &impl Host, stream: &mut UnixStream) -> Result<String, Box<dyn std::error::Error>> {
    check(stream, "drawio-mcp")?;
    stream.set_read_timeout(Some(Duration::from_secs(1)))?;
    let mut query = [0u8; 1];
    stream.read_exact(&mut query)?;
    let mut bytes = Vec::new();
    stream
        .take(ipc::MAX_ARGS as u64 + 1)
        .read_to_end(&mut bytes)?;
    #[cfg(target_os = "macos")]
    if query[0] == ipc::OPEN_DIAGRAM {
        if bytes.len() > 255 {
            return Err("Invalid diagram name".into());
        }
        app.open_diagram(std::str::from_utf8(&bytes)?)?;
        return Ok("ok".to_owned());
    }
    request(app, query[0], &bytes)
}

fn request(app: &impl Host, index: u8, bytes: &[u8]) -> Result<String, Box<dyn std::error::Error>> {
    let name = QUERIES
        .get(index as usize)
        .ok_or("Unknown editor operation")?;
    if bytes.len() > ipc::MAX_ARGS {
        return Err("Editor request too large".into());
    }
    let args = serde_json::from_slice::<serde_json::Value>(bytes)?;
    if !args.is_object() {
        return Err("Expected editor arguments".into());
    }
    let (tx, rx) = mpsc::channel();
    // Parse data separately so even special keys and quoted labels stay inert.
    let data = serde_json::to_string(&args.to_string())?;
    let expires = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        + 3500;
    let script = format!(
        "JSON.stringify(window.desktopLive?.('{name}', JSON.parse({data}), {expires}) ?? null)"
    );
    app.dispatch(script, index >= 3, tx)?;
    let reply = rx
        .recv_timeout(Duration::from_secs(4))
        .map_err(|e| match e {
            mpsc::RecvTimeoutError::Timeout => "Editor not responding",
            mpsc::RecvTimeoutError::Disconnected => "Editor closed",
        })??;
    // WKWebView only bridges a string, never an arbitrary editor object.
    let reply: String = serde_json::from_str(&reply).map_err(|_| "Invalid response from editor")?;
    if reply == "null" {
        return Err("Editor not ready".into());
    }
    Ok(reply)
}

#[cfg(windows)]
pub fn start(app: impl Host) -> io::Result<Listener> {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::windows::named_pipe::ServerOptions,
        time::timeout,
    };
    let path = address()?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let mut options = ServerOptions::new();
    options.reject_remote_clients(true);
    let mut listener = {
        let _guard = runtime.enter();
        options.first_pipe_instance(true).create(&path)?
    };
    options.first_pipe_instance(false);
    std::thread::Builder::new()
        .name("drawio-live".into())
        .spawn(move || {
            runtime.block_on(async move {
                let slots = std::sync::Arc::new(tokio::sync::Semaphore::new(4));
                loop {
                    let permit = slots.clone().acquire_owned().await.unwrap();
                    if let Err(e) = listener.connect().await {
                        eprintln!("Live MCP accept failed: {e}");
                        break;
                    }
                    // Fresh handles isolate outstanding overlapped reads after a timeout.
                    let mut stream = listener;
                    listener = match options.create(&path) {
                        Ok(next) => next,
                        Err(e) => {
                            eprintln!("Live MCP listener failed: {e}");
                            break;
                        }
                    };
                    let app = app.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        if check(&stream, "drawio-mcp").is_ok() {
                            let exchange = async move {
                                let index = stream.read_u8().await?;
                                let len = stream.read_u32().await? as usize;
                                if len > ipc::MAX_ARGS {
                                    return Err(io::Error::other("Editor request too large"));
                                }
                                let mut bytes = vec![0; len];
                                stream.read_exact(&mut bytes).await?;
                                let reply = tokio::task::spawn_blocking(move || {
                                    request(&app, index, &bytes).unwrap_or_else(|e| {
                                        serde_json::json!({"error":e.to_string()}).to_string()
                                    })
                                })
                                .await?;
                                if reply.len() > 32 * 1024 * 1024 {
                                    return Err(io::Error::other("Editor reply too large"));
                                }
                                stream.write_u32(reply.len() as u32).await?;
                                stream.write_all(reply.as_bytes()).await?;
                                // DisconnectNamedPipe discards unread output. Wait for a receipt.
                                stream.read_u8().await
                            };
                            let _ = timeout(Duration::from_secs(6), exchange).await;
                        }
                    });
                }
            })
        })?;
    Ok(Listener {})
}

#[cfg(test)]
#[test]
fn live_requests_validate_before_dispatch() {
    #[derive(Clone)]
    struct Editor;

    impl Host for Editor {
        fn dispatch(&self, script: String, write: bool, reply: Reply) -> Result<(), String> {
            assert_eq!(write, script.contains("'insert_cells'"));
            assert!(script.contains("JSON.parse("));
            reply.send(Ok(r#""{}""#.into())).unwrap();
            Ok(())
        }
    }

    for (op, args) in [(7, &b"{}"[..]), (3, b"[]"), (1, b"null")] {
        assert!(request(&Editor, op, args).is_err());
    }
    let mut oversized = b"{}".to_vec();
    oversized.resize(ipc::MAX_ARGS + 1, b' ');
    assert!(request(&Editor, 3, &oversized).is_err());
    assert_eq!(request(&Editor, 2, b"{}").unwrap(), "{}");
    assert_eq!(request(&Editor, 3, b"{}").unwrap(), "{}");
}
