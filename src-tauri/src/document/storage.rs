//! Shared on-disk contract for the desktop editor and the stdio host.
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};
#[derive(PartialEq)]
pub(crate) struct Version {
    pub(crate) modified: SystemTime,
    inode: u64,
    length: u64,
    changed: (i64, i64),
}
#[cfg(windows)]
pub(crate) fn file_id(file: &fs::File) -> io::Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::*;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle remains open and info is writable for the whole call.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((
        info.dwVolumeSerialNumber.into(),
        ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
    ))
}

#[cfg(windows)]
fn version_of(file: &fs::File) -> io::Result<Version> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::*;
    let (volume, inode) = file_id(file)?;
    let meta = file.metadata()?;
    let mut basic = FILE_BASIC_INFO::default();
    // SAFETY: FileBasicInfo uses a FILE_BASIC_INFO buffer of the supplied size.
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileBasicInfo,
            (&mut basic as *mut FILE_BASIC_INFO).cast(),
            std::mem::size_of_val(&basic) as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(Version {
        modified: meta.modified()?,
        inode,
        length: meta.len(),
        changed: (volume as i64, basic.ChangeTime),
    })
}

#[cfg(unix)]
fn version_of(meta: fs::Metadata) -> io::Result<Version> {
    use std::os::unix::fs::MetadataExt;
    Ok(Version {
        modified: meta.modified()?,
        inode: meta.ino(),
        length: meta.len(),
        changed: (meta.ctime(), meta.ctime_nsec()),
    })
}

pub(crate) fn stamp(path: &Path) -> io::Result<Option<Version>> {
    match fs::symlink_metadata(path) {
        #[cfg(windows)]
        Ok(meta) if meta.is_file() => version_of(&fs::File::open(path)?).map(Some),
        #[cfg(unix)]
        Ok(meta) if meta.is_file() => version_of(meta).map(Some),
        Ok(_) => Err(io::Error::other("Expected a regular file")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

pub(crate) fn snapshot(path: &Path) -> io::Result<(Option<Version>, Option<Vec<u8>>)> {
    let version = stamp(path)?;
    let bytes = if version.is_some() {
        Some(fs::read(path)?)
    } else {
        None
    };
    let current = stamp(path)?;
    if current == version {
        return Ok((version, bytes));
    }
    // Finder can update the last-used attribute while opening a document.
    #[cfg(target_os = "macos")]
    if let (Some(before), Some(after), Some(data)) = (&version, &current, &bytes) {
        if before.inode == after.inode
            && before.modified == after.modified
            && before.length == after.length
            && fs::read(path)? == *data
            && stamp(path)? == current
        {
            return Ok((current, bytes));
        }
    }
    Err(io::Error::other("File changed while reading. Retry."))
}

#[cfg(windows)]
pub(crate) fn hide_sidecar(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::*;
    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    unsafe {
        let attrs = GetFileAttributesW(name.as_ptr());
        if attrs != INVALID_FILE_ATTRIBUTES {
            SetFileAttributesW(name.as_ptr(), attrs | FILE_ATTRIBUTE_HIDDEN);
        }
    }
}
pub(crate) fn backup_path(path: &Path) -> PathBuf {
    let mut name = std::ffi::OsString::from(".$");
    name.push(path.file_name().unwrap());
    name.push(".bkp");
    path.with_file_name(name)
}

// None means create exclusively. Lock the original across comparison and replacement
// so two cooperating processes cannot both commit against the same snapshot.
pub(crate) fn commit(
    path: &Path,
    baseline: Option<&[u8]>,
    bytes: &[u8],
    keep_backup: bool,
) -> io::Result<Version> {
    let _lock = if baseline.is_some() {
        stamp(path)?;
        let file = fs::File::open(path)?;
        file.try_lock()
            .map_err(|_| io::Error::other("Document busy. Read it again."))?;
        Some(file)
    } else {
        None
    };
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    // New drawings stay private (0600). Existing drawings retain their original mode.
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    // Capture the written inode before commit. A rename can change ctime,
    // in which case changed() rechecks the bytes on its next poll.
    #[cfg(windows)]
    let written = version_of(tmp.as_file())?;
    #[cfg(unix)]
    let written = version_of(tmp.as_file().metadata()?)?;
    #[cfg(unix)]
    let (version, contents) = snapshot(path)?;
    // Windows byte-range locks prevent reads from a second handle.
    #[cfg(windows)]
    let (version, contents) = if let Some(mut file) = _lock.as_ref() {
        use io::Read;
        let version = Some(version_of(file)?);
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        (version, Some(bytes))
    } else {
        snapshot(path)?
    };
    if contents.as_deref() != baseline {
        return Err(io::Error::other(
            "File changed on disk. Synchronize or use Save As.",
        ));
    }
    if let Some(contents) = contents {
        tmp.as_file()
            .set_permissions(fs::metadata(path)?.permissions())?;
        tmp.as_file().sync_all()?;
        if keep_backup {
            let backup = backup_path(path);
            stamp(&backup)?;
            let mut previous = tempfile::NamedTempFile::new_in(dir)?;
            previous.write_all(&contents)?;
            previous.as_file().sync_all()?;
            if stamp(path)? != version {
                return Err(io::Error::other("File changed during backup. Use Save As."));
            }
            previous.persist(&backup)?;
            #[cfg(windows)]
            hide_sidecar(&backup);
        }
        if stamp(path)? != version {
            return Err(io::Error::other(
                "File changed before replacement. Use Save As.",
            ));
        }
        // MoveFileEx cannot replace a destination with an open byte-range lock.
        #[cfg(windows)]
        drop(_lock);
        tmp.persist(path)?;
    } else {
        tmp.as_file().sync_all()?;
        tmp.persist_noclobber(path)?;
    }

    Ok(written)
}

#[test]
fn unicode_document_round_trip_and_stale_save() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("测试 图.drawio");
    let first = b"<mxfile><diagram name='A'/></mxfile>";
    let second = b"<mxfile><diagram name='B'/></mxfile>";
    commit(&path, None, first, true)?;
    commit(&path, Some(first), second, true)?;
    assert_eq!(snapshot(&path)?.1.as_deref(), Some(second.as_slice()));
    assert_eq!(fs::read(backup_path(&path))?, first);
    assert!(commit(&path, Some(first), first, true).is_err());
    assert_eq!(fs::read(&path)?, second);
    Ok(())
}
