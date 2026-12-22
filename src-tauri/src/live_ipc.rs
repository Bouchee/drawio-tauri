//! Local connection between sibling executables in the same installation.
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
    time::Duration,
};
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::PathBuf,
};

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
            "Expected a sibling executable in the same draw.io Tauri app",
        ));
    }
    stream.set_read_timeout(Some(Duration::from_secs(6)))?;
    stream.set_write_timeout(Some(Duration::from_secs(6)))
}

#[cfg(windows)]
pub use pipe::{address, check};

#[cfg(windows)]
mod pipe {
    use super::*;
    use std::{
        ffi::OsString,
        os::windows::{
            ffi::OsStringExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
    };
    use windows_sys::Win32::{
        Foundation::HANDLE,
        Security::{GetTokenInformation, TokenStatistics, TOKEN_QUERY, TOKEN_STATISTICS},
        System::{
            Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId},
            Threading::{
                GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
    };

    // AuthenticationId identifies a logon, separating even two sessions of the same user.
    fn logon(process: HANDLE) -> io::Result<u64> {
        let mut token = std::ptr::null_mut();
        let mut stats = std::mem::MaybeUninit::<TOKEN_STATISTICS>::uninit();
        let mut len = 0;
        // SAFETY: callers hold a live process handle. Take ownership only after success.
        unsafe {
            if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
                return Err(io::Error::last_os_error());
            }
            let token = OwnedHandle::from_raw_handle(token);
            if GetTokenInformation(
                token.as_raw_handle(),
                TokenStatistics,
                stats.as_mut_ptr().cast(),
                size_of::<TOKEN_STATISTICS>() as u32,
                &mut len,
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            let id = stats.assume_init().AuthenticationId;
            Ok((id.HighPart as u64) << 32 | id.LowPart as u64)
        }
    }

    pub fn address() -> io::Result<PathBuf> {
        let mut hash = DefaultHasher::new();
        std::env::current_exe()?
            .canonicalize()?
            .parent()
            .unwrap()
            .hash(&mut hash);
        let id = logon(unsafe { GetCurrentProcess() })?;
        Ok(format!(
            r"\\.\pipe\io.github.bouchee.drawio-{id:x}-{:x}",
            hash.finish()
        )
        .into())
    }

    pub fn check(stream: &impl AsRawHandle, sibling: &str) -> io::Result<()> {
        let mut pid = 0;
        let mut path = vec![0u16; 32768];
        let mut len = path.len() as u32;
        // SAFETY: stream is borrowed throughout. Output pointers reference writable storage.
        unsafe {
            let identified = if sibling == "drawio-mcp" {
                GetNamedPipeClientProcessId(stream.as_raw_handle(), &mut pid)
            } else {
                GetNamedPipeServerProcessId(stream.as_raw_handle(), &mut pid)
            };
            if identified == 0 || pid == 0 {
                return Err(io::Error::other("Unknown pipe peer"));
            }
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return Err(io::Error::last_os_error());
            }
            let process = OwnedHandle::from_raw_handle(process);
            if logon(process.as_raw_handle())? != logon(GetCurrentProcess())? {
                return Err(io::Error::other("Different Windows logon"));
            }
            if QueryFullProcessImageNameW(process.as_raw_handle(), 0, path.as_mut_ptr(), &mut len)
                == 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        let actual = PathBuf::from(OsString::from_wide(&path[..len as usize]));
        let expected = std::env::current_exe()?
            .canonicalize()?
            .with_file_name(format!("{sibling}.exe"));
        if actual.canonicalize()? != expected {
            return Err(io::Error::other("Expected a sibling draw.io executable"));
        }
        Ok(())
    }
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
