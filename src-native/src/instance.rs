//! Forward desktop launches to this executable and profile in the same Windows logon.
#[path = "../../src-tauri/src/live/pipe.rs"]
mod pipe;

use crate::ipc::{Message, Proxy};
use pipe::Peer;
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::{Component, Path, PathBuf, Prefix},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions},
    runtime::Runtime,
    task::JoinHandle,
    time::{sleep, timeout},
};

const MAX_BYTES: usize = 256 * 1024;
const DEADLINE: Duration = Duration::from_secs(5);

fn decode(bytes: &[u8]) -> io::Result<Vec<PathBuf>> {
    let paths: Vec<PathBuf> = serde_json::from_slice(bytes)?;
    for path in &paths {
        let local = matches!(path.components().next(), Some(Component::Prefix(p))
            if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)));
        if !local || !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) {
            return Err(io::Error::other("Expected an absolute local file path"));
        }
    }
    Ok(paths)
}

async fn forward(address: &str, exe: &Path, paths: &[PathBuf]) -> io::Result<()> {
    let bytes = serde_json::to_vec(paths)?;
    if bytes.len() > MAX_BYTES {
        return Err(io::Error::other("Too many file paths"));
    }
    let mut client = loop {
        match ClientOptions::new().open(address) {
            Err(e) if e.raw_os_error() == Some(231) => sleep(Duration::from_millis(25)).await,
            result => break result?,
        }
    };
    pipe::check(&client, Peer::Server, exe)?;
    client.write_u32(bytes.len() as u32).await?;
    client.write_all(&bytes).await?;
    if client.read_u8().await? != 1 {
        return Err(io::Error::other("Open request rejected"));
    }
    Ok(())
}

async fn receive(server: &mut NamedPipeServer, exe: &Path, proxy: &Proxy) -> io::Result<()> {
    pipe::check(server, Peer::Client, exe)?;
    let size = server.read_u32().await? as usize;
    if size > MAX_BYTES {
        return Err(io::Error::other("Too many file paths"));
    }
    let mut bytes = vec![0; size];
    server.read_exact(&mut bytes).await?;
    let paths = decode(&bytes)?;
    proxy
        .send_event((0, Message::Open(paths)))
        .map_err(|_| io::Error::other("Editor closed"))?;
    server.write_u8(1).await?;
    // Let the client consume the acknowledgement before disconnecting.
    let _ = server.read_u8().await;
    Ok(())
}

pub fn listen(
    root: &Path,
    paths: &[PathBuf],
    proxy: Proxy,
    runtime: &Runtime,
) -> io::Result<Option<JoinHandle<()>>> {
    let exe = std::env::current_exe()?.canonicalize()?;
    let mut hash = DefaultHasher::new();
    (&exe, root, std::env::var_os("DRAWIO_NATIVE_DATA_DIR")).hash(&mut hash);
    let address = format!("{}-editor-{:x}", pipe::address()?.display(), hash.finish());
    let mut options = ServerOptions::new();
    options
        .reject_remote_clients(true)
        .first_pipe_instance(true);
    let result = {
        let _guard = runtime.enter();
        options.create(&address)
    };
    let mut server = match result {
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
            runtime
                .block_on(async { timeout(DEADLINE, forward(&address, &exe, paths)).await })??;
            return Ok(None);
        }
        result => result?,
    };
    options.first_pipe_instance(false);
    Ok(Some(runtime.spawn(async move {
        loop {
            if let Err(e) = server.connect().await {
                eprintln!("Desktop connection failed: {e}");
                break;
            }
            let mut stream = server;
            server = match options.create(&address) {
                Ok(next) => next,
                Err(e) => {
                    eprintln!("Desktop listener failed: {e}");
                    break;
                }
            };
            match timeout(DEADLINE, receive(&mut stream, &exe, &proxy)).await {
                Ok(Ok(())) => (),
                Ok(Err(e)) => eprintln!("Desktop request failed: {e}"),
                Err(_) => eprintln!("Desktop request timed out"),
            }
        }
    })))
}

#[test]
fn forwarding_accepts_only_local_paths() {
    assert!(decode(br#"[]"#).unwrap().is_empty());
    let paths = vec![PathBuf::from(r"C:\目录\两 张.drawio")];
    assert_eq!(decode(&serde_json::to_vec(&paths).unwrap()).unwrap(), paths);
    for data in [
        r#"{"command":"quit_editors"}"#,
        r#"["test.drawio"]"#,
        r#"["\\\\host\\share\\x.drawio"]"#,
        r#"["C:\\x\u0000.drawio"]"#,
    ] {
        assert!(decode(data.as_bytes()).is_err());
    }
}
