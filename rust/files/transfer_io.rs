//! File handles live for the transfer; path reservations live only for staging
//! and commit. Neither a network wait nor a whole-file digest holds a reservation.
use super::{Identity, Stage, entry, identity, parent, physical, reserve, resolve};
use anyhow::{Result, anyhow, ensure};
use sha2::{Digest, Sha256};
#[cfg(any(unix, test))]
use std::fs;
use std::{
    fs::{File, Metadata, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};
use tokio::task::spawn_blocking;

const CONFLICT: &str = "FILE_CONFLICT: file or version changed";
const CHANGED: &str = "SOURCE_CHANGED: source file changed";
const MISMATCH: &str = "HASH_MISMATCH: SHA256 does not match";
const MAX_CHUNK: usize = 4 * 1024 * 1024;

// Even an io::Error from a library can include the temporary or destination path.
fn io_error(e: io::Error) -> anyhow::Error {
    anyhow!("File I/O failed ({:?})", e.kind())
}

fn regular(m: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    m.is_file()
}

#[cfg(windows)]
fn windows_name(s: &str) -> bool {
    // Inspect before absolute() can normalize away a device or stream component.
    let s = if s.as_bytes().get(1) == Some(&b':') {
        if !s.as_bytes()[0].is_ascii_alphabetic() || !s[2..].starts_with(['/', '\\']) {
            return false;
        }
        &s[2..]
    } else {
        s
    };
    if s.starts_with(['/', '\\']) && s[1..].starts_with(['/', '\\']) {
        return false;
    }
    s.split(['/', '\\']).all(|part| {
        if matches!(part, "" | "." | "..") {
            return true;
        }
        let stem = part
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end()
            .to_ascii_uppercase();
        !part.ends_with(['.', ' '])
            && !part.contains([':', '?', '*', '<', '>', '|', '"'])
            && !matches!(
                stem.as_str(),
                "NUL" | "AUX" | "CON" | "PRN" | "CONIN$" | "CONOUT$" | "CLOCK$"
            )
            && !stem
                .strip_prefix("COM")
                .or_else(|| stem.strip_prefix("LPT"))
                .is_some_and(|n| {
                    matches!(
                        n,
                        "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
    })
}

fn inspect(p: &Path) -> Result<Option<Metadata>> {
    ensure!(
        p.is_absolute() && p.file_name().is_some(),
        "Invalid file path"
    );
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        ensure!(p.to_str().is_some_and(windows_name), "Invalid local path");
        let dir = physical(parent(p)).map_err(io_error)?;
        ensure!(
            matches!(dir.components().next(), Some(Component::Prefix(c))
            if matches!(c.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))),
            "Invalid local path"
        );
    }
    let m = entry(p).map_err(io_error)?;
    ensure!(m.as_ref().is_none_or(regular), CONFLICT);
    Ok(m)
}

pub(crate) fn path(input: &str) -> Result<PathBuf> {
    let s = input.trim();
    ensure!(
        !s.is_empty()
            && !s.contains('\0')
            && !s.ends_with(std::path::is_separator)
            && !matches!(s.rsplit(std::path::is_separator).next(), Some("." | "..")),
        "Invalid file path"
    );
    #[cfg(windows)]
    ensure!(windows_name(s), "Invalid local path");
    let p = resolve(s).map_err(|_| anyhow!("Invalid file path"))?;
    inspect(&p)?;
    Ok(p)
}

// A preflight lstat alone doesn't protect the interval until open. Check the
// actual handle, and don't block on a FIFO substituted for a regular file.
fn open_regular(p: &Path, attributes_only: bool, write: bool) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(write);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut flags = libc::O_NOFOLLOW | libc::O_NONBLOCK;
        #[cfg(target_os = "linux")]
        if attributes_only {
            flags |= libc::O_PATH;
        }
        options.custom_flags(flags);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        };
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        if attributes_only {
            options.access_mode(FILE_READ_ATTRIBUTES);
        }
    }
    let file = options.open(p).map_err(io_error)?;
    ensure!(regular(&file.metadata().map_err(io_error)?), CONFLICT);
    Ok(file)
}

#[derive(PartialEq)]
struct Stamp {
    id: Identity,
    len: u64,
    modified: SystemTime,
    #[cfg(unix)]
    change: (i64, i64),
    #[cfg(windows)]
    change: i64,
}

impl Stamp {
    fn get(file: &File) -> Result<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        let m = file.metadata().map_err(io_error)?;
        #[cfg(windows)]
        let change = {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_BASIC_INFO, FileBasicInfo, GetFileInformationByHandleEx,
            };
            // LastWriteTime alone can be reset after a same-size edit. The NT
            // change time, unlike creation time, also tracks that operation.
            let mut info = FILE_BASIC_INFO::default();
            // SAFETY: file and the correctly sized output buffer outlive this call.
            if unsafe {
                GetFileInformationByHandleEx(
                    file.as_raw_handle(),
                    FileBasicInfo,
                    std::ptr::from_mut(&mut info).cast(),
                    size_of::<FILE_BASIC_INFO>() as u32,
                )
            } == 0
            {
                return Err(io_error(io::Error::last_os_error()));
            }
            info.ChangeTime
        };
        Ok(Self {
            id: identity(file).map_err(io_error)?,
            len: m.len(),
            modified: m.modified().map_err(io_error)?,
            #[cfg(unix)]
            change: (m.ctime(), m.ctime_nsec()),
            #[cfg(windows)]
            change,
        })
    }

    fn matches(&self, p: &Path) -> bool {
        open_regular(p, true, false)
            .and_then(|f| Self::get(&f))
            .is_ok_and(|s| *self == s)
    }
}

// Bound even the hashing pass: a concurrent appender cannot keep it running.
fn hash(mut file: &File, len: u64) -> Result<String> {
    file.rewind().map_err(io_error)?;
    let mut h = Sha256::new();
    let count = io::copy(&mut file.take(len.saturating_add(1)), &mut h).map_err(io_error)?;
    ensure!(count == len, CHANGED);
    Ok(format!("{:x}", h.finalize()))
}

pub(crate) struct Download {
    path: PathBuf,
    file: File,
    stamp: Stamp,
    sha256: String,
}

impl Download {
    pub(crate) fn open(path: PathBuf) -> Result<(Self, u64, String)> {
        ensure!(inspect(&path)?.is_some(), "Source file not found");
        let file = open_regular(&path, false, false)?;
        let stamp = Stamp::get(&file)?;
        let size = stamp.len;
        let sha256 = hash(&file, size)?;
        ensure!(stamp.matches(&path), CHANGED);
        Ok((
            Self {
                path,
                file,
                stamp,
                sha256: sha256.clone(),
            },
            size,
            sha256,
        ))
    }

    pub(crate) fn read(&mut self, offset: u64, len: usize) -> Result<Vec<u8>> {
        ensure!(
            len <= MAX_CHUNK && offset <= self.stamp.len && len as u64 <= self.stamp.len - offset,
            "Invalid read range"
        );
        ensure!(self.stamp.matches(&self.path), CHANGED);
        let mut chunk = vec![0; len];
        self.file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
        self.file
            .read_exact(&mut chunk)
            .map_err(|_| anyhow!(CHANGED))?;
        ensure!(self.stamp.matches(&self.path), CHANGED);
        Ok(chunk)
    }

    fn verify(&self) -> Result<()> {
        ensure!(
            self.stamp.matches(&self.path)
                && hash(&self.file, self.stamp.len)? == self.sha256
                && self.stamp.matches(&self.path),
            CHANGED
        );
        Ok(())
    }

    pub(crate) fn finish(self, sha256: &str) -> Result<()> {
        ensure!(self.sha256.eq_ignore_ascii_case(sha256), MISMATCH);
        self.verify()
    }
}

fn private_temp(dir: &Path, _: bool) -> io::Result<tempfile::NamedTempFile> {
    let mut builder = tempfile::Builder::new();
    // Cleanup must be by identity, not TempPath's unconditional unlink on Drop.
    builder
        .prefix(".pc-mcp-")
        .suffix(".tmp")
        .rand_bytes(20)
        .disable_cleanup(true);
    #[cfg(unix)]
    {
        // tempfile defaults to 0600 (subject to umask).
        builder.tempfile_in(dir)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            DELETE, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
        };
        builder.make_in(dir, |p| {
            OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE)
                .share_mode(0)
                .open(p)
        })
    }
}

struct Pending {
    file: File,
    name: Option<PathBuf>,
}

impl Drop for Pending {
    fn drop(&mut self) {
        if self.name.is_none() {
            return;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if let Some(name) = &self.name
                && let (Ok(held), Ok(named)) = (self.file.metadata(), fs::symlink_metadata(name))
                && (held.dev(), held.ino()) == (named.dev(), named.ino())
            {
                let _ = fs::remove_file(name);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_DISPOSITION_INFO, FileDispositionInfo, SetFileInformationByHandle,
            };
            let info = FILE_DISPOSITION_INFO { DeleteFile: true };
            // SAFETY: the original DELETE-capable handle and info outlive the call.
            unsafe {
                SetFileInformationByHandle(
                    self.file.as_raw_handle(),
                    FileDispositionInfo,
                    std::ptr::from_ref(&info).cast(),
                    size_of::<FILE_DISPOSITION_INFO>() as u32,
                );
            }
        }
    }
}

#[cfg(windows)]
fn rename_handle(file: &File, dest: &Path, replace: bool) -> io::Result<()> {
    use std::os::windows::{ffi::OsStrExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_RENAME_INFO, FileRenameInfo, SetFileInformationByHandle,
    };
    let name: Vec<_> = dest.as_os_str().encode_wide().collect();
    let bytes = size_of::<FILE_RENAME_INFO>() + name.len() * 2;
    let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    // SAFETY: pointer-aligned, zeroed storage includes the variable-length UTF-16
    // name and remains live with the exclusive source handle throughout rename.
    let ok = unsafe {
        (*info).Anonymous.ReplaceIfExists = replace;
        (*info).FileNameLength = (name.len() * 2) as u32;
        std::ptr::copy_nonoverlapping(
            name.as_ptr(),
            std::ptr::addr_of_mut!((*info).FileName).cast(),
            name.len(),
        );
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileRenameInfo,
            info.cast(),
            bytes as u32,
        )
    };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub(crate) struct Upload {
    stage: Stage,
    pending: Pending,
    original: Option<Download>,
    size: u64,
    offset: u64,
}

impl Upload {
    pub(crate) async fn open(path: PathBuf, size: u64, expected: String) -> Result<Self> {
        ensure!(
            expected == "missing"
                || (expected.len() == 64 && expected.bytes().all(|b| b.is_ascii_hexdigit())),
            "Invalid expected SHA256"
        );
        let (path, expected, original) = spawn_blocking(move || -> Result<_> {
            let existing = inspect(&path)?;
            ensure!(existing.is_none() == (expected == "missing"), CONFLICT);
            let original = if let Some(meta) = existing {
                ensure!(!meta.permissions().readonly(), CONFLICT);
                let (old, _, digest) =
                    Download::open(path.clone()).map_err(|_| anyhow!(CONFLICT))?;
                ensure!(
                    old.stamp.id.2 == 1 && digest.eq_ignore_ascii_case(&expected),
                    CONFLICT
                );
                Some(old)
            } else {
                None
            };
            Ok((path, expected, original))
        })
        .await
        .map_err(|_| anyhow!("File inspection failed"))??;
        let guard = reserve(vec![path.clone()])
            .await
            .map_err(|_| anyhow!("Cannot reserve file"))?;
        spawn_blocking(move || {
            let _guard = guard;
            ensure!(inspect(&path)?.is_some() == original.is_some(), CONFLICT);
            let (stage, file) =
                Stage::prepare(&path, Some(&expected), private_temp).map_err(|e| {
                    if let Some(err) = e.downcast_ref::<io::Error>() {
                        anyhow!("Cannot stage file ({:?})", err.kind())
                    } else {
                        anyhow!(CONFLICT)
                    }
                })?;
            let pending = Pending {
                file,
                name: Some(stage.temp.to_path_buf()),
            };
            let upload = Self {
                stage,
                pending,
                original,
                size,
                offset: 0,
            };
            upload.check_target()?;
            upload.check_temp()?;
            ensure!(
                fs2::available_space(parent(&upload.stage.dest)).map_err(io_error)? >= size,
                "INSUFFICIENT_SPACE: not enough disk space"
            );
            Ok(upload)
        })
        .await
        .map_err(|_| anyhow!("File staging failed"))?
    }

    fn check_target(&self) -> Result<()> {
        let s = &self.stage;
        ensure!(physical(&s.target).is_ok_and(|p| p == s.dest), CONFLICT);
        if let Some(old) = &self.original {
            ensure!(
                Some(&old.stamp.id) == s.original.as_ref() && old.stamp.matches(&s.target),
                CONFLICT
            );
            let writable = open_regular(&s.dest, false, true).map_err(|_| anyhow!(CONFLICT))?;
            ensure!(
                identity(&writable).is_ok_and(|id| id == old.stamp.id),
                CONFLICT
            );
        } else {
            ensure!(
                s.original.is_none() && matches!(entry(&s.target), Ok(None)),
                CONFLICT
            );
        }
        Ok(())
    }

    fn check_temp(&self) -> Result<Stamp> {
        let stamp = Stamp::get(&self.pending.file)?;
        ensure!(stamp.id.2 == 1 && stamp.matches(&self.stage.temp), CONFLICT);
        Ok(stamp)
    }

    pub(crate) fn write(&mut self, offset: u64, bytes: &[u8]) -> Result<()> {
        ensure!(
            bytes.len() <= MAX_CHUNK
                && offset == self.offset
                && bytes.len() as u64 <= self.size - self.offset,
            "Invalid upload offset or length"
        );
        let stamp = self.check_temp()?;
        ensure!(stamp.len >= offset, CONFLICT);
        let file = &mut self.pending.file;
        if stamp.len > offset {
            // A previous write_all may have written a prefix before failing.
            file.set_len(offset).map_err(io_error)?;
        }
        file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
        file.write_all(bytes).map_err(io_error)?;
        self.offset += bytes.len() as u64;
        Ok(())
    }

    pub(crate) async fn finish(
        self,
        sha256: String,
        valid: impl Fn() -> bool + Send + 'static,
    ) -> Result<()> {
        ensure!(self.offset == self.size, "Incomplete upload");
        let (upload, stamp) = spawn_blocking(move || -> Result<_> {
            self.pending.file.sync_all().map_err(io_error)?;
            let stamp = self.check_temp()?;
            ensure!(stamp.len == self.size, CONFLICT);
            ensure!(
                hash(&self.pending.file, self.size)
                    .map_err(|_| anyhow!(CONFLICT))?
                    .eq_ignore_ascii_case(&sha256),
                MISMATCH
            );
            if let Some(old) = &self.original {
                old.verify().map_err(|_| anyhow!(CONFLICT))?;
            }
            Ok((self, stamp))
        })
        .await
        .map_err(|_| anyhow!("File verification failed"))??;
        let s = &upload.stage;
        let guard = reserve(vec![s.target.clone(), s.dest.clone(), s.temp.to_path_buf()])
            .await
            .map_err(|_| anyhow!("Cannot reserve file"))?;
        // A dropped JoinHandle does not stop a queued/running blocking task.
        let cancelled = tokio_util::sync::CancellationToken::new();
        let _cancel_on_drop = cancelled.clone().drop_guard();
        spawn_blocking(move || {
            let _guard = guard;
            upload.publish(stamp, || valid() && !cancelled.is_cancelled())
        })
        .await
        .map_err(|_| anyhow!("File publication failed"))?
    }

    fn publish(mut self, stamp: Stamp, valid: impl Fn() -> bool) -> Result<()> {
        self.check_target()?;
        ensure!(self.check_temp()? == stamp, CONFLICT);
        ensure!(valid(), "CANCELLED: transfer revoked");
        let s = self.stage;
        #[cfg(unix)]
        let result = if let Some(old) = s.original {
            use std::os::unix::fs::PermissionsExt;
            self.pending
                .file
                .set_permissions(fs::Permissions::from_mode(old.3 & 0o777))
                .map_err(io_error)?;
            s.temp.persist(&s.dest).map_err(|e| e.error)
        } else {
            s.temp.persist_noclobber(&s.dest).map_err(|e| e.error)
        };
        #[cfg(windows)]
        let result = {
            // Windows legacy replacement requires the old file to be closed.
            drop(self.original);
            rename_handle(&self.pending.file, &s.dest, s.original.is_some())
        };
        result.map_err(|e| {
            if e.kind() == io::ErrorKind::AlreadyExists {
                anyhow!(CONFLICT)
            } else {
                io_error(e)
            }
        })?;
        self.pending.name = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn sha(data: &[u8]) -> String {
        format!("{:x}", Sha256::digest(data))
    }

    fn fails<T>(result: Result<T>, prefix: &str) {
        let err = result.err().expect("operation should have failed");
        assert!(err.to_string().starts_with(prefix), "{err}");
    }

    #[tokio::test]
    async fn stream_retry_ranges_and_empty_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("子目录/file");
        assert_eq!(path(p.to_str().unwrap())?, p);
        let mut upload = Upload::open(p.clone(), 5, "missing".into()).await?;
        assert!(!p.exists());
        // A network idle period must not exclude other tools on the same path.
        drop(tokio::time::timeout(Duration::from_secs(3), reserve(vec![p.clone()])).await??);
        upload.write(0, b"ab")?;
        assert!(upload.write(0, b"ab").is_err());
        assert!(upload.write(3, b"x").is_err());
        assert!(upload.write(2, b"cdef").is_err());
        // Simulate a short OS write followed by ENOSPC before acknowledgment.
        upload.pending.file.write_all(b"xx")?;
        upload.write(2, b"c")?;
        upload.write(3, b"de")?;
        upload.finish(sha(b"abcde"), || true).await?;
        let (mut download, size, digest) = Download::open(p.clone())?;
        assert_eq!(size, 5);
        assert_eq!(digest, sha(b"abcde"));
        assert_eq!(download.read(3, 2)?, b"de");
        assert_eq!(download.read(0, 3)?, b"abc");
        assert!(download.read(4, 2).is_err());
        assert!(download.read(u64::MAX, 1).is_err());
        download.finish(&digest)?;
        Upload::open(p.clone(), 0, digest.to_uppercase())
            .await?
            .finish(sha(b""), || true)
            .await?;
        let (mut empty, size, digest) = Download::open(p)?;
        assert_eq!(size, 0);
        assert!(empty.read(0, 0)?.is_empty());
        empty.finish(&digest)
    }

    #[tokio::test]
    async fn bad_version_and_concurrent_changes_preserve_target() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("private-file");
        let first = Upload::open(p.clone(), 0, "missing".into()).await?;
        fs::write(&p, b"winner")?;
        fails(first.finish(sha(b""), || true).await, CONFLICT);
        for invalid in ["missing".to_owned(), sha(b"stale")] {
            let err = Upload::open(p.clone(), 0, invalid).await.err().unwrap();
            assert!(err.to_string().starts_with(CONFLICT));
            assert!(!format!("{err:#}").contains("private-file"));
        }
        let update = Upload::open(p.clone(), 0, sha(b"winner")).await?;
        fs::write(&p, b"edited")?;
        fails(update.finish(sha(b""), || true).await, CONFLICT);
        assert_eq!(fs::read(&p)?, b"edited");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        fs::hard_link(&p, dir.path().join("other"))?;
        fails(Upload::open(p, 0, sha(b"edited")).await, CONFLICT);
        Ok(())
    }

    #[tokio::test]
    async fn failed_revoked_and_abandoned_uploads_are_removed() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("file");
        fails(
            Upload::open(p.clone(), u64::MAX, "missing".into()).await,
            "INSUFFICIENT_SPACE",
        );
        drop(Upload::open(p.clone(), 1, "missing".into()).await?);
        let incomplete = Upload::open(p.clone(), 1, "missing".into()).await?;
        assert!(incomplete.finish(sha(b""), || true).await.is_err());
        let revoked = Upload::open(p.clone(), 0, "missing".into()).await?;
        fails(revoked.finish(sha(b""), || false).await, "CANCELLED");
        let mut modified = Upload::open(p, 1, "missing".into()).await?;
        modified.write(0, b"a")?;
        modified.pending.file.rewind()?;
        modified.pending.file.write_all(b"b")?;
        fails(modified.finish(sha(b"a"), || true).await, MISMATCH);
        assert_eq!(fs::read_dir(dir.path())?.count(), 0);
        Ok(())
    }

    #[test]
    fn download_rejects_replacement_and_mismatched_digest() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("source");
        assert!(path("  ").is_err());
        assert!(path(dir.path().to_str().unwrap()).is_err());
        fs::write(&p, b"abc")?;
        let (mut d, _, digest) = Download::open(p.clone())?;
        fs::rename(&p, dir.path().join("moved"))?;
        fs::write(&p, b"abc")?;
        fails(d.read(0, 3), CHANGED);
        fails(d.finish(&digest), CHANGED);
        let (d, _, _) = Download::open(p.clone())?;
        fails(d.finish(&sha(b"bad")), MISMATCH);
        let (d, _, digest) = Download::open(p.clone())?;
        fs::write(p, b"xyz")?;
        fails(d.finish(&digest), CHANGED);
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn sparse_offset_is_not_truncated_and_chunk_is_bounded() -> Result<()> {
        // Exercise the range logic without hashing or allocating a 4 GiB fixture.
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("sparse");
        let mut file = File::create_new(&path)?;
        let offset = (1_u64 << 32) + 7;
        file.seek(SeekFrom::Start(offset))?;
        file.write_all(b"tail")?;
        let mut source = Download {
            path,
            stamp: Stamp::get(&file)?,
            file,
            sha256: String::new(),
        };
        assert_eq!(source.read(offset, 4)?, b"tail");
        assert!(source.read(0, MAX_CHUNK + 1).is_err());
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn private_stage_replacement_links_and_permissions() -> Result<()> {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("out");
        let upload = Upload::open(p.clone(), 0, "missing".into()).await?;
        let temp = upload.stage.temp.to_path_buf();
        assert_eq!(fs::metadata(&temp)?.permissions().mode() & 0o077, 0);
        fs::remove_file(&temp)?;
        fs::write(&temp, b"not ours")?;
        fails(upload.finish(sha(b""), || true).await, CONFLICT);
        assert!(!p.exists());
        assert_eq!(fs::read(&temp)?, b"not ours");
        symlink(&temp, &p)?;
        assert!(path(p.to_str().unwrap()).is_err());
        assert!(Download::open(p.clone()).is_err());
        fails(Upload::open(p.clone(), 0, sha(b"not ours")).await, CONFLICT);
        fs::remove_file(&temp)?;
        fails(Upload::open(p.clone(), 0, "missing".into()).await, CONFLICT);
        fs::remove_file(&p)?;
        fs::write(&p, b"old")?;
        fs::set_permissions(&p, fs::Permissions::from_mode(0o444))?;
        fails(Upload::open(p.clone(), 0, sha(b"old")).await, CONFLICT);
        fs::set_permissions(&p, fs::Permissions::from_mode(0o751))?;
        Upload::open(p.clone(), 0, sha(b"old"))
            .await?
            .finish(sha(b""), || true)
            .await?;
        assert_eq!(fs::metadata(p)?.permissions().mode() & 0o777, 0o751);
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn windows_rejects_streams_devices_and_unc_before_access() {
        for p in [
            r"C:\file:stream",
            r"file::$DATA",
            r"C:file",
            r"\\host\share\file",
            "//host/share/file",
            r"\\?\C:\file",
            r"\\.\pipe\file",
            r"C:\dir\CON.txt",
            "aux",
            "LPT¹.txt",
            "COM3",
            "NUL .txt",
        ] {
            assert!(!windows_name(p));
        }
        assert!(windows_name(r"C:\somewhere\example.txt"));
    }
}
