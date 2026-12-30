//! Native file tools. All mutations (including desktop captures) share the same
//! process-local path reservations. Never hold a registry mutex across I/O.
pub(crate) mod transfer_io;

use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use encoding_rs::{GB18030, UTF_8};
use regex::{Regex, RegexBuilder};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, BufRead, BufReader, ErrorKind, Read, Write},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tempfile::TempPath;
use tokio::{io::AsyncWriteExt, sync::Notify, task::spawn_blocking, time::timeout};
use walkdir::WalkDir;

const MIB: u64 = 1024 * 1024;
const INLINE: u64 = 32 * MIB;
const HASH_LIMIT: u64 = 256 * MIB;

fn text(s: String) -> Value {
    json!({"isError": false, "content": [{"type": "text", "text": s}]})
}
fn result(data: Value) -> Result<Value> {
    Ok(text(serde_json::to_string_pretty(&data)?))
}
fn required<'a>(a: &'a Value, field: &str) -> Result<&'a str> {
    a[field]
        .as_str()
        .with_context(|| format!("{field} is required."))
}
fn positive(v: &Value, default: i64) -> usize {
    v.as_i64().filter(|n| *n != 0).unwrap_or(default).max(1) as usize
}
fn resolve(s: &str) -> Result<PathBuf> {
    let s = s.trim();
    ensure!(!s.is_empty(), "Path is required.");
    let path = if s == "~" || s.starts_with("~/") || s.starts_with("~\\") {
        std::env::home_dir()
            .context("Cannot determine home directory")?
            .join(s[1..].trim_start_matches(['/', '\\']))
    } else if cfg!(windows)
        && s.len() == 2
        && s.as_bytes()[0].is_ascii_alphabetic()
        && s.ends_with(':')
    {
        PathBuf::from(format!("{s}\\"))
    } else {
        PathBuf::from(s)
    };
    // Like path.resolve(), normalize missing paths without following symlinks.
    let mut out = PathBuf::new();
    for c in std::path::absolute(path)?.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => (),
            _ => out.push(c),
        }
    }
    Ok(out)
}
fn parent(p: &Path) -> &Path {
    p.parent().unwrap_or(p)
}
fn entry(p: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(p) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        r => r.map(Some),
    }
}

// Keep lexical and resolved names: deleting a link affects its name, replacing
// through it affects the referent. Resolve even a missing suffix below a junction.
fn physical(p: &Path) -> io::Result<PathBuf> {
    for a in p.ancestors() {
        match fs::canonicalize(a) {
            Ok(real) => {
                return Ok(if a == p {
                    real
                } else {
                    real.join(p.strip_prefix(a).unwrap())
                });
            }
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => (),
            Err(e) => return Err(e),
        }
    }
    Ok(p.to_owned())
}
fn key(p: PathBuf) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(p.to_string_lossy().to_lowercase())
    } else {
        p
    }
}
fn lock_keys(paths: &[PathBuf]) -> Result<Vec<PathBuf>> {
    let mut keys = Vec::new();
    for p in paths {
        keys.push(key(p.clone()));
        let name = physical(parent(p))?.join(p.file_name().unwrap_or_default());
        keys.push(key(name.clone()));
        if let Ok(link) = fs::read_link(&name) {
            keys.push(key(physical(&parent(&name).join(link))?));
        } else if let Ok(real) = fs::canonicalize(&name) {
            keys.push(key(real));
        }
    }
    keys.sort();
    keys.dedup();
    Ok(keys)
}
fn overlaps(a: &[PathBuf], b: &[PathBuf]) -> bool {
    a.iter()
        .any(|x| b.iter().any(|y| x.starts_with(y) || y.starts_with(x)))
}
struct Reservations {
    revision: u64,
    active: Vec<Arc<Vec<PathBuf>>>,
}
static LOCKS: Mutex<Reservations> = Mutex::new(Reservations {
    revision: 0,
    active: Vec::new(),
});
static CHANGED: Notify = Notify::const_new();
struct Guard(Arc<Vec<PathBuf>>);
impl Drop for Guard {
    fn drop(&mut self) {
        let mut state = LOCKS.lock().unwrap();
        state.active.retain(|keys| !Arc::ptr_eq(keys, &self.0));
        state.revision = state.revision.wrapping_add(1);
        drop(state);
        CHANGED.notify_waiters();
    }
}
async fn reserve(paths: Vec<PathBuf>) -> Result<Guard> {
    let mut queued: Option<Guard> = None;
    loop {
        let revision = LOCKS.lock().unwrap().revision;
        let names = paths.clone();
        let keys = Arc::new(spawn_blocking(move || lock_keys(&names)).await??);
        if let Some(guard) = queued.take() {
            if guard.0 == keys {
                return Ok(guard);
            }
            // A queued move changed an alias. Never wait while holding stale keys.
            drop(guard);
            continue;
        }
        let (guard, mut recheck) = {
            let mut state = LOCKS.lock().unwrap();
            state.active.push(keys.clone());
            (Guard(keys), state.revision != revision)
        };
        // Reserve all names at once, in queue order. Cancellation drops the
        // registration, so a queued parent cannot starve under child writes.
        loop {
            let changed = CHANGED.notified();
            let blocked = LOCKS
                .lock()
                .unwrap()
                .active
                .iter()
                .take_while(|other| !Arc::ptr_eq(other, &guard.0))
                .any(|other| overlaps(&guard.0, other));
            if !blocked {
                break;
            }
            recheck = true;
            changed.await;
        }
        if !recheck {
            return Ok(guard);
        }
        queued = Some(guard);
    }
}

fn hash(p: &Path) -> Result<String> {
    let mut h = Sha256::new();
    io::copy(&mut File::open(p)?, &mut h)?;
    Ok(format!("{:x}", h.finalize()))
}
fn expected(a: &Value) -> Result<Option<&str>> {
    match a.get("expected_sha256") {
        None => Ok(None),
        Some(Value::String(s))
            if s == "missing" || (s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())) =>
        {
            Ok(Some(s))
        }
        _ => bail!("expected_sha256 must be 64 hexadecimal characters or \"missing\"."),
    }
}
fn conflict(p: &Path) -> anyhow::Error {
    anyhow!(
        "FILE_CONFLICT: file changed or version does not match: {}",
        p.display()
    )
}
fn check(p: &Path, version: Option<&str>) -> Result<()> {
    match version {
        None => Ok(()),
        Some("missing") if entry(p)?.is_none() => Ok(()),
        Some(s) if s != "missing" && p.is_file() && hash(p)?.eq_ignore_ascii_case(s) => Ok(()),
        _ => Err(conflict(p)),
    }
}

// Device, inode, number of links and mode. Windows std metadata does not expose
// stable file IDs yet, so query the open handle rather than comparing timestamps.
#[derive(PartialEq)]
struct Identity(u64, u64, u64, u32);
#[cfg(unix)]
fn identity(f: &File) -> io::Result<Identity> {
    use std::os::unix::fs::MetadataExt;
    let m = f.metadata()?;
    Ok(Identity(m.dev(), m.ino(), m.nlink(), m.mode()))
}
#[cfg(windows)]
fn identity(f: &File) -> io::Result<Identity> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: f stays open and info is writable for this synchronous call.
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(Identity(
        info.dwVolumeSerialNumber as u64,
        ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
        info.nNumberOfLinks as u64,
        info.dwFileAttributes,
    ))
}
struct Stage {
    temp: TempPath,
    target: PathBuf,
    dest: PathBuf,
    original: Option<Identity>,
    version: Option<String>,
}
impl Stage {
    fn new(p: &Path, version: Option<&str>) -> Result<(Self, File)> {
        Self::prepare(p, version, |dir, _creating| {
            let mut builder = tempfile::Builder::new();
            builder.prefix(".pc-mcp-").suffix(".tmp");
            #[cfg(unix)]
            if _creating {
                use std::os::unix::fs::PermissionsExt;
                builder.permissions(fs::Permissions::from_mode(0o666));
            }
            builder.tempfile_in(dir)
        })
    }
    fn prepare(
        p: &Path,
        version: Option<&str>,
        create: impl FnOnce(&Path, bool) -> io::Result<tempfile::NamedTempFile>,
    ) -> Result<(Self, File)> {
        fs::create_dir_all(parent(p))?;
        let info = entry(p)?;
        if (version == Some("missing") && info.is_some())
            || (version.is_some_and(|v| v != "missing") && !p.is_file())
        {
            return Err(conflict(p));
        }
        let dest = if info.is_some() {
            fs::canonicalize(p)?
        } else {
            physical(p)?
        };
        let original = if info.is_some() {
            let m = fs::metadata(&dest)?;
            ensure!(
                m.is_file(),
                "Cannot atomically replace a non-regular file: {}",
                p.display()
            );
            ensure!(
                !m.permissions().readonly(),
                "Cannot replace a read-only file: {}",
                p.display()
            );
            let id = identity(&OpenOptions::new().write(true).open(&dest)?)?;
            ensure!(
                id.2 == 1,
                "Cannot atomically replace a hard-linked file: {}",
                p.display()
            );
            Some(id)
        } else {
            None
        };
        let (file, temp) = create(parent(&dest), original.is_none())?.into_parts();
        Ok((
            Self {
                temp,
                target: p.to_owned(),
                dest,
                original,
                version: version.map(str::to_owned),
            },
            file,
        ))
    }
    fn publish(self) -> Result<()> {
        let Self {
            temp,
            target,
            dest,
            original,
            version,
        } = self;
        if let Some(old) = original {
            check(&dest, version.as_deref())?;
            if !entry(&dest)?.is_some_and(|m| m.is_file())
                || fs::canonicalize(&target).ok().as_ref() != Some(&dest)
                || identity(
                    &OpenOptions::new()
                        .write(true)
                        .open(&dest)
                        .map_err(|_| conflict(&target))?,
                )? != old
            {
                return Err(conflict(&target));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&temp, fs::Permissions::from_mode(old.3 & 0o777))?;
            }
            temp.persist(&dest).map_err(|e| e.error)?;
        } else {
            if physical(&target)? != dest {
                return Err(conflict(&target));
            }
            // No check-then-rename race with an external creator.
            temp.persist_noclobber(&dest).map_err(|e| {
                if e.error.kind() == ErrorKind::AlreadyExists {
                    conflict(&target)
                } else {
                    e.error.into()
                }
            })?;
        }
        Ok(())
    }
}
fn atomic(p: &Path, data: &[u8], version: Option<&str>) -> Result<()> {
    let (stage, mut file) = Stage::new(p, version)?;
    file.write_all(data)?;
    drop(file);
    stage.publish()
}

#[cfg(any(windows, test))]
pub async fn save_capture(path: &str, data: Vec<u8>) -> Result<String> {
    let p = resolve(path)?;
    let guard = reserve(vec![p.clone()]).await?;
    spawn_blocking(move || {
        let _guard = guard;
        atomic(&p, &data, None)?;
        Ok(p.to_string_lossy().into_owned())
    })
    .await?
}

fn write(p: &Path, a: &Value) -> Result<Value> {
    let version = expected(a)?;
    let content = required(a, "content")?;
    let data;
    let bytes = if a["encoding"] == "base64" {
        let clean = content
            .split_ascii_whitespace()
            .collect::<String>()
            .replace('-', "+")
            .replace('_', "/");
        data = STANDARD_NO_PAD
            .decode(clean.trim_end_matches('='))
            .context("Invalid base64 content")?;
        &data[..]
    } else {
        content.as_bytes()
    };
    let append = a["append"].as_bool().unwrap_or(false);
    if append {
        fs::create_dir_all(parent(p))?;
        check(p, version)?;
        let mut file = OpenOptions::new()
            .append(true)
            .create(true)
            .create_new(version == Some("missing"))
            .open(p)
            .map_err(|e| {
                if e.kind() == ErrorKind::AlreadyExists {
                    conflict(p)
                } else {
                    e.into()
                }
            })?;
        file.write_all(bytes)?;
    } else {
        atomic(p, bytes, version)?;
    }
    result(json!({"ok": true, "file_path": p, "bytes_written": bytes.len(), "append": append}))
}

fn binary(buf: &[u8]) -> bool {
    buf.starts_with(&[255, 254, 0, 0])
        || (!buf.starts_with(&[255, 254])
            && !buf.starts_with(&[254, 255])
            && buf[..buf.len().min(8192)].contains(&0))
}
fn encoding(buf: &[u8], partial: bool) -> &'static encoding_rs::Encoding {
    if let Some((enc, _)) = encoding_rs::Encoding::for_bom(buf) {
        return enc;
    }
    match std::str::from_utf8(buf) {
        Err(e) if !partial || e.error_len().is_some() => GB18030,
        _ => UTF_8,
    }
}
fn encode(s: String, bom: &[u8]) -> Vec<u8> {
    if bom.is_empty() {
        return s.into_bytes();
    }
    let mut out = bom.to_vec();
    match bom {
        [255, 254] => out.extend(s.encode_utf16().flat_map(u16::to_le_bytes)),
        [254, 255] => out.extend(s.encode_utf16().flat_map(u16::to_be_bytes)),
        _ => out.extend_from_slice(s.as_bytes()),
    }
    out
}
fn bounded(file: impl Read, max: u64) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    file.take(max + 1).read_to_end(&mut data)?;
    ensure!(data.len() as u64 <= max, "File exceeds inline size limit.");
    Ok(data)
}
fn edit(p: &Path, a: &Value) -> Result<Value> {
    let version = expected(a)?;
    ensure!(
        version != Some("missing"),
        "fs_edit requires an existing file."
    );
    let file = File::open(p)?;
    let m = file.metadata()?;
    ensure!(m.is_file(), "Not a regular file: {}", p.display());
    ensure!(
        m.len() <= INLINE,
        "File is too large for in-memory fs_edit ({} bytes > 32 MB).",
        m.len()
    );
    let bytes = bounded(file, INLINE)?;
    let hash = format!("{:x}", Sha256::digest(&bytes));
    if version.is_some_and(|s| !s.eq_ignore_ascii_case(&hash)) {
        return Err(conflict(p));
    }
    ensure!(
        !binary(&bytes),
        "Cannot run text fs_edit on binary file: {}",
        p.display()
    );
    let enc = encoding(&bytes, false);
    ensure!(
        enc != GB18030,
        "File \"{}\" uses legacy GB18030/GBK encoding; convert to UTF-8 first to avoid changing its encoding.",
        p.display()
    );
    let (source, invalid) = enc.decode_with_bom_removal(&bytes);
    ensure!(
        !invalid,
        "Cannot safely edit malformed {} text.",
        enc.name()
    );
    let bom = &bytes[..encoding_rs::Encoding::for_bom(&bytes).map_or(0, |(_, n)| n)];
    let crlf = source.matches("\r\n").count();
    let use_crlf = crlf > 0 && crlf * 2 >= source.matches('\n').count();
    let mut working = source.replace("\r\n", "\n");
    let mut replacements = 0;
    let edits = a["edits"]
        .as_array()
        .filter(|v| !v.is_empty())
        .map_or(std::slice::from_ref(a), Vec::as_slice);
    for item in edits {
        let (Some(old), Some(new)) = (item["old_string"].as_str(), item["new_string"].as_str())
        else {
            bail!("Each edit requires old_string and new_string.");
        };
        let old = old.replace("\r\n", "\n");
        let new = new.replace("\r\n", "\n");
        ensure!(!old.is_empty(), "old_string cannot be empty.");
        let n = working.matches(&old).count();
        ensure!(
            n != 0,
            "old_string not found in {}: \"{}\"",
            p.display(),
            old.chars().take(80).collect::<String>()
        );
        ensure!(
            n == 1 || item["replace_all"] == true,
            "old_string matched {n} times in {}; set replace_all=true or include more surrounding context.",
            p.display()
        );
        let size = (working.len() - old.len() * n).saturating_add(new.len().saturating_mul(n));
        ensure!(
            size as u64 <= 2 * INLINE,
            "Replacement exceeds in-memory edit limit."
        );
        working = working.replace(&old, &new);
        replacements += n;
    }
    if use_crlf {
        working = working.replace('\n', "\r\n");
    }
    atomic(p, &encode(working, bom), Some(&hash))?;
    result(json!({"ok": true, "file_path": p, "replacements": replacements}))
}

// Small reads retain the final empty line of JS split(/\r?\n/). Large reads
// and grep decode across chunk boundaries without materializing the whole file.
fn lines(
    mut file: BufReader<File>,
    large: bool,
    mut visit: impl FnMut(&str) -> bool,
) -> Result<()> {
    if !large {
        // fill_buf() may already hold the first 8 KiB used to detect binary files.
        let data = bounded(file, INLINE)?;
        let (s, _) = encoding(&data, false).decode_with_bom_removal(&data);
        for line in s.split('\n') {
            if !visit(line.strip_suffix('\r').unwrap_or(line)) {
                break;
            }
        }
        return Ok(());
    }
    let mut decoder = encoding(file.fill_buf()?, true).new_decoder_with_bom_removal();
    let mut pending = String::new();
    loop {
        let chunk = file.fill_buf()?;
        let eof = chunk.is_empty();
        let start = pending.len();
        pending.reserve(
            decoder
                .max_utf8_buffer_length(chunk.len())
                .context("Text too large")?,
        );
        let (_, used, _) = decoder.decode_to_string(chunk, &mut pending, eof);
        file.consume(used);
        let mut from = 0;
        for (i, _) in pending[start..].match_indices('\n') {
            let line = &pending[from..start + i];
            if !visit(line.strip_suffix('\r').unwrap_or(line)) {
                return Ok(());
            }
            from = start + i + 1;
        }
        pending.drain(..from);
        ensure!(
            pending.len() as u64 <= INLINE,
            "Single line exceeds 32 MB inline limit."
        );
        if eof {
            if !pending.is_empty() {
                visit(&pending);
            }
            return Ok(());
        }
    }
}
fn read(p: &Path, a: &Value) -> Result<Value> {
    let m = fs::metadata(p)?;
    ensure!(
        !m.is_dir(),
        "\"{}\" is a directory. Use fs_list instead.",
        p.display()
    );
    ensure!(m.is_file(), "Not a regular file: {}", p.display());
    let size = m.len();
    let file = File::open(p)?;
    if a["encoding"] == "base64" {
        ensure!(
            size <= INLINE,
            "File exceeds 32 MB inline base64 limit ({size} bytes)."
        );
        let data = bounded(file, INLINE)?;
        return result(
            json!({"file_path": p, "size": data.len(), "base64": STANDARD.encode(data)}),
        );
    }
    let mime = match p
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpeg" | "jpg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => "",
    };
    if !mime.is_empty() && a["encoding"] != "utf8" {
        ensure!(
            size <= INLINE,
            "Image exceeds 32 MB inline limit ({size} bytes)."
        );
        let data = bounded(file, INLINE)?;
        let meta = json!({"file_path": p, "mime_type": mime, "size_bytes": data.len()});
        return Ok(
            json!({"isError":false,"content":[{"type":"text","text":meta.to_string()},
            {"type":"image","mimeType":mime,"data":STANDARD.encode(data)}]}),
        );
    }
    let mut reader = BufReader::new(file);
    if a["encoding"] != "utf8" && binary(reader.fill_buf()?) {
        let mut data = json!({"file_path": p, "binary":true, "size_bytes":size,
            "note":"Binary file detected. Pass encoding=\"base64\" (for files <= 32 MB) to retrieve raw bytes."});
        if size <= HASH_LIMIT {
            data["sha256"] = hash(p)?.into();
        }
        return result(data);
    }
    let start = positive(&a["offset"], 1);
    let limit = a["limit"].as_i64().unwrap_or(2000);
    let large = size > 12 * MIB;
    let max = if limit > 0 {
        limit as usize
    } else if large {
        5000
    } else {
        usize::MAX
    };
    let (mut total, mut count, mut more) = (0usize, 0usize, false);
    let mut out = String::new();
    lines(reader, large, |line| {
        total += 1;
        if total >= start && count < max {
            if count != 0 {
                out.push('\n');
            }
            out.push_str(&format!("{total}: {line}"));
            count += 1;
        }
        more = large && limit > 0 && total >= 10_000 && total >= start.saturating_add(max);
        !more
    })?;
    let end = start.saturating_add(count.saturating_sub(1));
    Ok(text(format!(
        "[{} — lines {start}..{end} of {total}{}]\n{out}",
        p.display(),
        if more { "+" } else { "" }
    )))
}

fn kind(m: &Metadata) -> &'static str {
    if m.is_dir() {
        "dir"
    } else if m.is_symlink() {
        "symlink"
    } else {
        "file"
    }
}
fn millis(time: SystemTime) -> i64 {
    let round = |d: Duration| ((d.as_nanos() + 500_000) / 1_000_000) as i64;
    time.duration_since(UNIX_EPOCH)
        .map(round)
        .unwrap_or_else(|e| -round(e.duration()))
}
#[cfg(unix)]
fn ctime(m: &Metadata) -> i64 {
    use std::os::unix::fs::MetadataExt;
    m.ctime() * 1000 + (m.ctime_nsec() + 500_000) / 1_000_000
}
#[cfg(windows)]
fn ctime(m: &Metadata) -> i64 {
    m.created().map(millis).unwrap_or_default()
}
fn excluded(name: &std::ffi::OsStr) -> bool {
    name == "node_modules" || name == ".git"
}
fn relative(root: &Path, p: &Path) -> String {
    p.strip_prefix(root)
        .unwrap_or(p)
        .to_string_lossy()
        .replace('\\', "/")
}
fn list(p: &Path, a: &Value) -> Result<Value> {
    let depth = if a["recursive"] == true {
        positive(&a["max_depth"], 3)
    } else {
        1
    };
    let limit = positive(&a["limit"], 500);
    let mut items = Vec::new();
    let mut it = WalkDir::new(p)
        .min_depth(1)
        .max_depth(depth)
        .sort_by_file_name()
        .into_iter();
    while let Some(item) = it.next() {
        let Ok(item) = item else { continue };
        if item.file_type().is_dir() && item.depth() < depth && excluded(item.file_name()) {
            it.skip_current_dir();
        }
        let Ok(m) = item.metadata() else { continue };
        let mut data = json!({"name": relative(p, item.path()), "type": kind(&m)});
        if m.is_file() {
            data["size"] = m.len().into();
        }
        if let Ok(t) = m.modified() {
            data["mtime"] = millis(t).into();
        }
        items.push(data);
        if items.len() >= limit {
            break;
        }
    }
    result(json!({"path": p, "count": items.len(), "items": items}))
}

// The glob crate understands **, ?, and character classes. Expand simple brace
// alternatives separately so **/*.{ts,tsx} works with no shell or rg installed.
fn globs(pattern: &str) -> Result<Vec<glob::Pattern>> {
    let mut stack = vec![pattern.replace('\\', "/")];
    let mut out = Vec::new();
    while let Some(s) = stack.pop() {
        if let Some((before, rest)) = s.split_once('{')
            && let Some((alts, after)) = rest.split_once('}')
        {
            for alt in alts.split(',') {
                ensure!(stack.len() + out.len() < 256, "Too many glob alternatives");
                stack.push(format!("{before}{alt}{after}"));
            }
            continue;
        }
        out.push(glob::Pattern::new(&s)?);
    }
    Ok(out)
}
fn search(p: &Path, a: &Value) -> Result<Value> {
    let pattern = required(a, "pattern")?;
    let limit = positive(&a["limit"], 200).min(2000);
    let files = a["mode"] == "files";
    let mode = if files { "files" } else { "content" };
    let include = if files {
        pattern
    } else {
        a["include"].as_str().unwrap_or("")
    };
    let filters = globs(if include.is_empty() { "*" } else { include })?;
    let options = glob::MatchOptions {
        case_sensitive: false,
        require_literal_separator: true,
        require_literal_leading_dot: false,
    };
    let re = if files {
        None
    } else {
        Some(
            RegexBuilder::new(pattern)
                .case_insensitive(!pattern.chars().any(|c| c.is_ascii_uppercase()))
                .build()
                .or_else(|_| Regex::new(&format!("(?i){}", regex::escape(pattern))))?,
        )
    };
    let mut matches = Vec::new();
    let root = fs::metadata(p)?;
    let walk = WalkDir::new(p)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|e| e.depth() == 0 || !excluded(e.file_name()));
    for item in walk.flatten() {
        if !(item.file_type().is_file() || item.depth() == 0 && root.is_file()) {
            continue;
        }
        let path = item.path();
        let name = item.file_name().to_string_lossy();
        let rel = relative(p, path);
        if !filters
            .iter()
            .any(|g| g.matches_with(&name, options) || g.matches_with(&rel, options))
        {
            continue;
        }
        if let Some(re) = &re {
            let mut scan = || -> Result<()> {
                let mut reader = BufReader::new(File::open(path)?);
                if binary(reader.fill_buf()?) {
                    return Ok(());
                }
                let mut number = 0usize;
                lines(reader, true, |line| {
                    number += 1;
                    if re.is_match(line) {
                        matches.push(format!("{}:{number}:{line}", path.display()));
                    }
                    matches.len() < limit
                })
            };
            if item.depth() == 0 {
                scan()?;
            } else {
                let _ = scan();
            }
        } else {
            matches.push(path.to_string_lossy().into_owned());
        }
        if matches.len() >= limit {
            break;
        }
    }
    result(json!({"path": p, "mode": mode, "count": matches.len(), "matches": matches}))
}

fn remove(p: &Path) -> io::Result<()> {
    let Some(m) = entry(p)? else { return Ok(()) };
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if m.file_type().is_symlink_dir() {
            return fs::remove_dir(p);
        }
    }
    if m.is_dir() {
        fs::remove_dir_all(p)
    } else {
        fs::remove_file(p)
    }
}
fn delete(p: &Path) -> Result<()> {
    for attempt in 0..=3 {
        match remove(p) {
            Ok(()) => break,
            Err(e) if e.kind() == ErrorKind::NotFound => break,
            Err(e)
                if attempt < 3
                    && matches!(
                        e.kind(),
                        ErrorKind::PermissionDenied
                            | ErrorKind::DirectoryNotEmpty
                            | ErrorKind::ResourceBusy
                    ) =>
            {
                // A failed removal must never change permissions on a retained file.
                std::thread::sleep(Duration::from_millis(100 * (attempt + 1)));
            }
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
fn copy_tree(src: &Path, dest: &Path, preserve: bool) -> Result<()> {
    let from = key(physical(src)?);
    let to = key(physical(dest)?);
    ensure!(
        !to.starts_with(&from) && !from.starts_with(&to),
        "Source and destination overlap."
    );
    for item in WalkDir::new(src).follow_root_links(false) {
        let item = item?;
        let path = item.path();
        let dst = if path == src {
            dest.to_owned()
        } else {
            dest.join(path.strip_prefix(src)?)
        };
        let m = fs::symlink_metadata(path)?;
        let existing = entry(&dst)?;
        if m.is_dir() {
            ensure!(
                existing.is_none_or(|d| d.is_dir()),
                "Cannot copy directory onto a file or link: {}",
                dst.display()
            );
            fs::create_dir_all(&dst)?;
        } else if m.is_symlink() {
            ensure!(
                !existing.is_some_and(|d| d.is_dir()),
                "Cannot replace a directory with a link."
            );
            let link = fs::read_link(path)?;
            let link = if preserve {
                link
            } else {
                parent(path).join(link)
            };
            // Stage the link beside its destination. In particular Windows may
            // deny creating symlinks; that must not remove an existing file.
            let staging = tempfile::tempdir_in(parent(&dst))?;
            let tmp = staging.path().join("link");
            #[cfg(unix)]
            std::os::unix::fs::symlink(link, &tmp)?;
            #[cfg(windows)]
            {
                use std::os::windows::fs::{FileTypeExt, symlink_dir, symlink_file};
                if m.file_type().is_symlink_dir() {
                    symlink_dir(link, &tmp)?;
                } else {
                    symlink_file(link, &tmp)?;
                }
            }
            fs::rename(tmp, &dst)?;
        } else {
            ensure!(m.is_file(), "Not a regular file: {}", path.display());
            let mut tmp = tempfile::NamedTempFile::new_in(parent(&dst))?;
            io::copy(&mut File::open(path)?, &mut tmp)?;
            if preserve {
                tmp.as_file().set_times(
                    fs::FileTimes::new()
                        .set_modified(m.modified()?)
                        .set_accessed(m.accessed()?),
                )?;
            }
            tmp.as_file().set_permissions(m.permissions())?;
            tmp.persist(&dst).map_err(|e| e.error)?;
        }
    }
    Ok(())
}
fn ops(p: &Path, a: &Value, dest: Option<&Path>) -> Result<Value> {
    let action = required(a, "action")?;
    match action {
        "stat" => {
            let m = fs::symlink_metadata(p)?;
            let mut data = json!({"path": p, "type": kind(&m), "size": m.len(), "mtime": millis(m.modified()?), "ctime": ctime(&m)});
            if m.is_file() && m.len() <= HASH_LIMIT {
                data["sha256"] = hash(p)?.into();
            }
            return result(data);
        }
        "mkdir" => fs::create_dir_all(p)?,
        "delete" => delete(p)?,
        "copy" | "move" => {
            let dest = dest.context("destination is required.")?;
            fs::create_dir_all(parent(dest))?;
            if action == "copy" {
                copy_tree(p, dest, false)?;
            } else if let Err(e) = fs::rename(p, dest) {
                if e.kind() != ErrorKind::CrossesDevices {
                    return Err(e.into());
                }
                copy_tree(p, dest, true)?;
                delete(p)?;
            }
            return result(json!({"ok": true, "action": action, "from": p, "to": dest}));
        }
        _ => bail!("Unknown fs_ops action: {action}"),
    }
    result(json!({"ok": true, "action": action, "path": p}))
}

async fn download(p: PathBuf, a: &Value) -> Result<Value> {
    let raw = required(a, "url")?.trim();
    let url = reqwest::Url::parse(raw).with_context(|| format!("Invalid URL: {raw}"))?;
    ensure!(
        matches!(url.scheme(), "http" | "https"),
        "Unsupported URL protocol: {}: (only http/https allowed)",
        url.scheme()
    );
    let version = expected(a)?.map(str::to_owned);
    let guard = reserve(vec![p.clone()]).await?;
    let target = p.clone();
    let (guard, stage, file) = spawn_blocking(move || -> Result<_> {
        check(&target, version.as_deref())?;
        let (stage, file) = Stage::new(&target, version.as_deref())?;
        Ok((guard, stage, file))
    })
    .await??;
    let mut client = reqwest::Client::builder();
    if matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
        client = client.no_proxy();
    }
    let mut response = timeout(Duration::from_secs(15), client.build()?.get(url).send())
        .await
        .context("Download connection timed out")??;
    ensure!(
        response.status().is_success(),
        "Download failed: HTTP {}",
        response.status().as_u16()
    );
    let mut file = tokio::fs::File::from_std(file);
    let mut size = 0u64;
    while let Some(chunk) = timeout(Duration::from_secs(20), response.chunk())
        .await
        .context("Download stream stalled for 20s")??
    {
        file.write_all(&chunk).await?;
        size += chunk.len() as u64;
    }
    file.flush().await?;
    drop(file);
    spawn_blocking(move || {
        let _guard = guard;
        stage.publish()
    })
    .await??;
    result(json!({"ok": true, "url": raw, "save_path": p, "size_bytes": size}))
}

pub async fn call(name: &str, args: &Value) -> Result<Value> {
    let path = match name {
        "fs_read" | "fs_write" | "fs_edit" => required(args, "file_path")?,
        "fs_list" => args["path"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("~"),
        "fs_ops" | "fs_search" => required(args, "path")?,
        "fs_download" => return download(resolve(required(args, "save_path")?)?, args).await,
        _ => bail!("Unknown file tool: {name}"),
    };
    let p = resolve(path)?;
    let dest = if name == "fs_ops" && matches!(args["action"].as_str(), Some("copy" | "move")) {
        Some(resolve(required(args, "destination")?)?)
    } else {
        None
    };
    let guard = if matches!(name, "fs_write" | "fs_edit")
        || (name == "fs_ops" && args["action"] != "stat")
    {
        let mut paths = vec![p.clone()];
        paths.extend(dest.iter().cloned());
        Some(reserve(paths).await?)
    } else {
        None
    };
    let name = name.to_owned();
    let a = args.clone();
    // The blocking task owns the reservation even if the awaiting RPC is dropped.
    spawn_blocking(move || {
        let _guard = guard;
        match name.as_str() {
            "fs_read" => read(&p, &a),
            "fs_write" => write(&p, &a),
            "fs_edit" => edit(&p, &a),
            "fs_list" => list(&p, &a),
            "fs_ops" => ops(&p, &a, dest.as_deref()),
            "fs_search" => search(&p, &a),
            _ => unreachable!(),
        }
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{io::AsyncReadExt, net::TcpListener};

    async fn data(name: &str, args: Value) -> Result<Value> {
        let r = call(name, &args).await?;
        assert_eq!(r["isError"], false);
        Ok(serde_json::from_str(
            r["content"][0]["text"].as_str().unwrap(),
        )?)
    }

    #[tokio::test]
    async fn conditional_write_and_edits() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("子目录/笔记.txt");
        let create =
            json!({"file_path":p,"content":"\u{feff}甲=0\r\n乙=0\r\n","expected_sha256":"missing"});
        data("fs_write", create.clone()).await?;
        assert!(
            call("fs_write", &create)
                .await
                .unwrap_err()
                .to_string()
                .contains("FILE_CONFLICT")
        );
        let swap = |key| {
            data(
                "fs_edit",
                json!({"file_path":p,"old_string":format!("{key}=0"),"new_string":format!("{key}=1")}),
            )
        };
        tokio::try_join!(swap("甲"), swap("乙"))?;
        assert_eq!(fs::read_to_string(&p)?, "\u{feff}甲=1\r\n乙=1\r\n");
        let stat = data("fs_ops", json!({"path":p,"action":"stat"})).await?;
        assert_eq!(stat["sha256"], hash(&p)?);
        let replace = |value| {
            data(
                "fs_write",
                json!({"file_path":p,"content":value,"expected_sha256":stat["sha256"]}),
            )
        };
        let (a, b) = tokio::join!(replace("a"), replace("b"));
        assert_ne!(a.is_ok(), b.is_ok());
        assert!(
            a.err()
                .or(b.err())
                .unwrap()
                .to_string()
                .contains("FILE_CONFLICT")
        );
        data(
            "fs_write",
            json!({"file_path":p,"append":true,"content":"!"}),
        )
        .await?;
        assert!(matches!(fs::read_to_string(&p)?.as_str(), "a!" | "b!"));
        Ok(())
    }

    #[tokio::test]
    async fn encodings_images_and_search() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("中文.txt");
        for bom in [&[255, 254][..], &[254, 255][..], &[239, 187, 191][..]] {
            fs::write(&p, encode("第一行\r\n猫🐈\r\n".into(), bom))?;
            let patch = json!({"file_path": p, "edits":[{"old_string":"行\n猫", "new_string":"行\n狗"}, {"old_string":"🐈", "new_string":"!"}]});
            assert_eq!(data("fs_edit", patch).await?["replacements"], 2);
            assert_eq!(fs::read(&p)?, encode("第一行\r\n狗!\r\n".into(), bom));
            let r = call("fs_read", &json!({"file_path":p, "offset":2, "limit":1})).await?;
            assert!(
                r["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .ends_with("lines 2..2 of 3]\n2: 狗!")
            );
        }
        fs::write(&p, [0xd6, 0xd0, 0xce, 0xc4])?;
        assert!(
            call(
                "fs_edit",
                &json!({"file_path":p,"old_string":"文","new_string":"字"})
            )
            .await
            .unwrap_err()
            .to_string()
            .contains("GB18030")
        );
        let search = data(
            "fs_search",
            json!({"path":dir.path(),"pattern":"中.","include":"**/*.{txt,rs}"}),
        )
        .await?;
        assert!(search["matches"][0].as_str().unwrap().ends_with(":1:中文"));
        let image = dir.path().join("测试.PNG");
        save_capture(image.to_str().unwrap(), vec![0, 1, 2]).await?;
        let r = call("fs_read", &json!({"file_path":image})).await?;
        assert_eq!(
            r["content"][1],
            json!({"type":"image","mimeType":"image/png","data":"AAEC"})
        );
        assert_eq!(
            data("fs_read", json!({"file_path":image,"encoding":"base64"})).await?["base64"],
            "AAEC"
        );
        Ok(())
    }

    #[tokio::test]
    async fn tree_ops_and_path_guards() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let a = root.join("a");
        let ab = root.join("ab");
        let b = root.join("b");
        data("fs_ops", json!({"action":"mkdir", "path":a})).await?;
        let guard = reserve(vec![a.clone()]).await?;
        let other = timeout(Duration::from_secs(2), reserve(vec![ab.clone()])).await??;
        assert!(
            timeout(Duration::from_millis(30), reserve(vec![a.join("new")]))
                .await
                .is_err()
        );
        drop((guard, other));
        data(
            "fs_write",
            json!({"file_path":a.join("f.bin"),"content":"AAEC","encoding":"base64"}),
        )
        .await?;
        data(
            "fs_ops",
            json!({"action":"copy", "path":a, "destination":ab}),
        )
        .await?;
        data(
            "fs_ops",
            json!({"action":"move", "path":ab, "destination":b}),
        )
        .await?;
        assert_eq!(
            data("fs_read", json!({"file_path":b.join("f.bin")})).await?["binary"],
            true
        );
        assert_eq!(
            data("fs_list", json!({"path":root,"recursive":true})).await?["count"],
            4
        );
        assert_eq!(
            data(
                "fs_search",
                json!({"path":root,"mode":"files","pattern":"*.bin"})
            )
            .await?["count"],
            2
        );
        data("fs_ops", json!({"action":"delete", "path":b})).await?;
        assert!(!b.exists());
        Ok(())
    }

    #[test]
    fn atomic_staging_detects_external_races() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("target");
        let (stage, handle) = Stage::new(&p, Some("missing"))?;
        drop(handle);
        fs::write(&p, b"first")?;
        assert!(
            stage
                .publish()
                .unwrap_err()
                .to_string()
                .contains("FILE_CONFLICT")
        );
        let (stage, handle) = Stage::new(&p, Some(&hash(&p)?))?;
        drop(handle);
        fs::write(&p, b"second")?;
        assert!(
            stage
                .publish()
                .unwrap_err()
                .to_string()
                .contains("FILE_CONFLICT")
        );
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        fs::hard_link(&p, dir.path().join("link"))?;
        assert!(
            atomic(&p, b"bad", None)
                .unwrap_err()
                .to_string()
                .contains("hard-linked")
        );
        assert_eq!(fs::read(&p)?, b"second");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn preserves_symlinks_modes_and_dangling_entries() -> Result<()> {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("target");
        let alias = dir.path().join("alias");
        fs::write(&p, "old")?;
        fs::set_permissions(&p, fs::Permissions::from_mode(0o751))?;
        symlink("target", &alias)?;
        atomic(&alias, b"new", Some(&hash(&p)?))?;
        assert_eq!(fs::read_to_string(&p)?, "new");
        assert_eq!(fs::metadata(&p)?.permissions().mode() & 0o777, 0o751);
        fs::remove_file(&p)?;
        assert!(overlaps(
            &lock_keys(&[p])?,
            &lock_keys(std::slice::from_ref(&alias))?
        ));
        assert!(atomic(&alias, b"bad", Some("missing")).is_err());
        assert!(alias.is_symlink());
        Ok(())
    }

    #[tokio::test]
    async fn loopback_download() -> Result<()> {
        crate::tls_init();
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("download");
        let server = TcpListener::bind("127.0.0.1:0").await?;
        let args = json!({"url": format!("http://{}/",server.local_addr()?), "save_path":path,"expected_sha256":"missing"});
        let serve = async {
            let (mut conn, _) = server.accept().await?;
            let mut request = [0; 2048];
            assert!(conn.read(&mut request).await? > 0);
            conn.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\nfirst",
            )
            .await?;
            assert!(!path.exists());
            conn.write_all(b"second").await?;
            Ok::<_, anyhow::Error>(())
        };
        let (_, r) = tokio::try_join!(serve, data("fs_download", args.clone()))?;
        assert_eq!(r["size_bytes"], 11);
        assert_eq!(fs::read_to_string(path)?, "firstsecond");
        assert!(
            call("fs_download", &args)
                .await
                .unwrap_err()
                .to_string()
                .contains("FILE_CONFLICT")
        );
        Ok(())
    }
}
