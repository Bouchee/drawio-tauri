//! Local named pipes are restricted to the expected executable and Windows logon.
use std::{
    ffi::OsString,
    os::windows::{
        ffi::OsStringExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
};
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::{Path, PathBuf},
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

pub enum Peer {
    Client,
    Server,
}

pub fn check(stream: &impl AsRawHandle, peer: Peer, expected: &Path) -> io::Result<()> {
    let mut pid = 0;
    let mut path = vec![0u16; 32768];
    let mut len = path.len() as u32;
    // SAFETY: stream is borrowed throughout. Output pointers reference writable storage.
    unsafe {
        let identified = if matches!(peer, Peer::Client) {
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
        if QueryFullProcessImageNameW(process.as_raw_handle(), 0, path.as_mut_ptr(), &mut len) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    let actual = PathBuf::from(OsString::from_wide(&path[..len as usize]));
    if actual.canonicalize()? != expected {
        return Err(io::Error::other("Expected a sibling draw.io executable"));
    }
    Ok(())
}
