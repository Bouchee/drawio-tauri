#[path = "../../../shared/rust/ipc.rs"]
mod ipc;

use ipc::{address, check, QUERIES};
use std::{
    io,
    sync::{mpsc, Mutex},
    time::Duration,
};
#[cfg(unix)]
use std::{
    io::{Read, Write},
    os::unix::net::{UnixListener, UnixStream},
};
use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct Focus(pub Mutex<Vec<String>>);

impl Focus {
    pub fn record(&self, label: &str) {
        let mut order = self.0.lock().unwrap();
        order.retain(|old| old != label);
        order.push(label.to_owned());
    }
}

#[cfg(unix)]
pub fn start(app: AppHandle) -> io::Result<()> {
    let path = address()?;
    let listener = match UnixListener::bind(&path) {
        Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
            match UnixStream::connect(&path) {
                Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => {
                    std::fs::remove_file(&path)?
                }
                _ => return Err(e),
            }
            UnixListener::bind(path)?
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
    Ok(())
}

#[cfg(unix)]
fn serve(app: &AppHandle, stream: &mut UnixStream) -> Result<String, Box<dyn std::error::Error>> {
    check(stream, "drawio-mcp")?;
    stream.set_read_timeout(Some(Duration::from_secs(1)))?;
    let mut query = [0u8; 1];
    stream.read_exact(&mut query)?;
    let mut bytes = Vec::new();
    stream
        .take(ipc::MAX_ARGS as u64 + 1)
        .read_to_end(&mut bytes)?;
    request(app, query[0], &bytes)
}

fn request(app: &AppHandle, index: u8, bytes: &[u8]) -> Result<String, Box<dyn std::error::Error>> {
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
    dispatch(app, name, args).map_err(Into::into)
}

fn dispatch(app: &AppHandle, name: &str, args: serde_json::Value) -> Result<String, String> {
    let label = app
        .state::<Focus>()
        .0
        .lock()
        .unwrap()
        .last()
        .cloned()
        .ok_or("Focus an editor window first")?;
    let editor = app.get_webview_window(&label).ok_or("Editor closed")?;
    let (tx, rx) = mpsc::channel();
    // Parse data separately so even special keys and quoted labels stay inert.
    let data = serde_json::to_string(&args.to_string()).map_err(|e| e.to_string())?;
    let expires = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        + 3500;
    editor
        .eval_with_callback(
            format!("JSON.stringify(window.desktopLive?.('{name}', JSON.parse({data}), {expires}) ?? null)"),
            move |value| {
                let _ = tx.send(value);
            },
        )
        .map_err(|e| e.to_string())?;
    let reply = rx
        .recv_timeout(Duration::from_secs(4))
        .map_err(|_| "Editor not responding")?;
    // WKWebView only bridges a string, never an arbitrary editor object.
    let reply: String = serde_json::from_str(&reply).map_err(|_| "Invalid response from editor")?;
    if reply == "null" {
        return Err("Editor not ready".into());
    }
    Ok(reply)
}

#[cfg(windows)]
pub fn start(app: AppHandle) -> io::Result<()> {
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
                            let exchange = async {
                                let index = stream.read_u8().await?;
                                let len = stream.read_u32().await? as usize;
                                if len > ipc::MAX_ARGS {
                                    return Err(io::Error::other("Editor request too large"));
                                }
                                let mut bytes = vec![0; len];
                                stream.read_exact(&mut bytes).await?;
                                let app = app.clone();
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
    Ok(())
}
