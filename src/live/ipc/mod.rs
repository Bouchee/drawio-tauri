//! Local connection between sibling executables in the same installation.
#[cfg(unix)]
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io;
#[cfg(unix)]
use std::{
    fs,
    os::{
        fd::AsRawFd,
        unix::{
            ffi::OsStrExt,
            fs::{DirBuilderExt, MetadataExt},
            net::UnixStream,
        },
    },
    path::PathBuf,
    time::Duration,
};

// Private handoff of a generated file, separate from the seven live tool indexes.
#[cfg(target_os = "macos")]
pub const OPEN_DIAGRAM: u8 = u8::MAX;

pub const MAX_ARGS: usize = 256 * 1024;
pub const QUERIES: [&str; 7] = [
    "get_active_document",
    "get_current_page",
    "get_selection",
    "insert_cells",
    "update_cells",
    "connect_cells",
    "undo",
];

#[cfg(unix)]
pub fn address() -> io::Result<PathBuf> {
    let bin = std::env::current_exe()?.canonicalize()?;
    let mut hash = DefaultHasher::new();
    bin.parent().unwrap().hash(&mut hash);
    // SAFETY: geteuid has no preconditions.
    let uid = unsafe { libc::geteuid() };
    let dir = PathBuf::from(format!("/private/tmp/io.github.bouchee.drawio-{uid}"));
    match fs::DirBuilder::new().mode(0o700).create(&dir) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
        _ => {}
    }
    let meta = fs::symlink_metadata(&dir)?;
    if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o077 != 0 {
        return Err(io::Error::other("Unsafe editor socket directory"));
    }
    Ok(dir.join(format!("{:x}.sock", hash.finish())))
}

#[cfg(unix)]
pub fn check(stream: &UnixStream, sibling: &str) -> io::Result<()> {
    let fd = stream.as_raw_fd();
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of_val(&pid) as libc::socklen_t;
    let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let mut uid = 0;
    let mut gid = 0;
    // SAFETY: the socket stays open and both output buffers have the reported sizes.
    let size = unsafe {
        if libc::getpeereid(fd, &mut uid, &mut gid) != 0
            || uid != libc::geteuid()
            || libc::getsockopt(
                fd,
                libc::SOL_LOCAL,
                libc::LOCAL_PEERPID,
                (&mut pid as *mut libc::pid_t).cast(),
                &mut len,
            ) != 0
            || pid <= 0
        {
            return Err(io::Error::other("Unidentified editor peer"));
        }
        libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32)
    };
    let expected = std::env::current_exe()?
        .canonicalize()?
        .with_file_name(sibling);
    if size <= 0 || expected.as_os_str().as_bytes() != &path[..size as usize] {
        return Err(io::Error::other(
            "Expected a sibling executable in the same draw.io installation",
        ));
    }
    stream.set_read_timeout(Some(Duration::from_secs(6)))?;
    stream.set_write_timeout(Some(Duration::from_secs(6)))
}

#[cfg(windows)]
pub mod pipe;

#[cfg(windows)]
pub use pipe::address;

#[cfg(windows)]
pub fn check(stream: &impl std::os::windows::io::AsRawHandle, sibling: &str) -> io::Result<()> {
    let expected = std::env::current_exe()?
        .canonicalize()?
        .with_file_name(format!("{sibling}.exe"));
    let peer = if sibling == "drawio-mcp" {
        pipe::Peer::Client
    } else {
        pipe::Peer::Server
    };
    pipe::check(stream, peer, &expected)
}

#[cfg(all(test, windows))]
#[test]
fn named_pipe_rejects_non_sibling_in_same_logon() {
    use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let path = format!(
            "{}-test-{}",
            address().unwrap().display(),
            std::process::id()
        );
        let server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&path)
            .unwrap();
        let client = ClientOptions::new().open(&path).unwrap();
        server.connect().await.unwrap();
        assert!(check(&server, "drawio-mcp").is_err());
        assert!(check(&client, "drawio-tauri").is_err());
    });
}
