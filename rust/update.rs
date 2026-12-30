//! The release API is the only source of installer URLs and digests. Neither the
//! UI nor the updater command line can supply a file name, URL or checksum.
use anyhow::{Context, Result, ensure};
use reqwest::{Client, StatusCode, Url, redirect::Policy};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
#[cfg(all(windows, target_arch = "x86_64"))]
use std::sync::OnceLock;
#[cfg(windows)]
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::time::Duration;

#[cfg(windows)]
static PROGRESS: AtomicU8 = AtomicU8::new(0);

#[cfg(all(windows, target_arch = "x86_64"))]
static STARTUP_REPORTED: AtomicBool = AtomicBool::new(false);

#[cfg(all(windows, target_arch = "x86_64"))]
static STARTUP_NONCE: OnceLock<Option<uuid::Uuid>> = OnceLock::new();

#[cfg(windows)]
#[unsafe(no_mangle)]
pub extern "C" fn pcmcp_update_progress() -> u8 {
    PROGRESS.load(Ordering::Relaxed)
}

const API: &str = "https://api.github.com/repos/MrCKR/pc-mcp/releases/latest";
const RELEASES: &str = "https://github.com/MrCKR/pc-mcp/releases";
const MAX_SIZE: u64 = 512 * 1024 * 1024;
const SUPPORTED: bool = cfg!(all(windows, target_arch = "x86_64"));

fn numbers(version: &str) -> Result<[u32; 3]> {
    let mut parts = version.split('.');
    let mut result = [0; 3];
    for n in &mut result {
        let s = parts.next().context("无效的稳定版本号")?;
        ensure!(
            (1..=9).contains(&s.len())
                && (s == "0" || !s.starts_with('0'))
                && s.bytes().all(|b| b.is_ascii_digit()),
            "无效的稳定版本号"
        );
        *n = s.parse()?;
    }
    ensure!(parts.next().is_none(), "无效的稳定版本号");
    Ok(result)
}

fn newer(version: &str, current: &str) -> Result<bool> {
    let (base, preview) = current.split_once('-').unwrap_or((current, ""));
    let (next, installed) = (numbers(version)?, numbers(base)?);
    Ok(next > installed || (next == installed && !preview.is_empty()))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Asset {
    url: String,
    size: u64,
    sha256: String,
}

impl Asset {
    fn valid(&self, version: &str) -> bool {
        self.url == format!("{RELEASES}/download/v{version}/PC-MCP-{version}-x64.exe")
            && (1..MAX_SIZE).contains(&self.size)
            && self.sha256.len() == 64
            && self
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }

    fn from_release(release: &Value, version: &str) -> Option<Self> {
        let name = format!("PC-MCP-{version}-x64.exe");
        let asset = release["assets"]
            .as_array()?
            .iter()
            .find(|a| a["name"].as_str() == Some(&name) && a["state"] == "uploaded")?;
        let item = Self {
            url: asset["browser_download_url"].as_str()?.to_owned(),
            size: asset["size"].as_u64()?,
            sha256: asset["digest"]
                .as_str()?
                .strip_prefix("sha256:")?
                .to_owned(),
        };
        item.valid(version).then_some(item)
    }
}

fn parse_release(release: &Value) -> Result<Value> {
    for key in ["draft", "prerelease"] {
        ensure!(
            release.get(key).is_none_or(|v| v == false),
            "GitHub 未返回有效的稳定版本。"
        );
    }
    let version = release["tag_name"]
        .as_str()
        .and_then(|s| s.strip_prefix('v'))
        .context("GitHub 未返回有效的稳定版本。")?;
    let available = newer(version, crate::VERSION)?;
    let asset = if available {
        Asset::from_release(release, version)
    } else {
        None
    };
    let browser_download = if SUPPORTED {
        asset.as_ref().map(|a| a.url.clone())
    } else if available && cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        let file = format!("pc-mcp-{version}-linux-x86_64");
        let url = format!("{RELEASES}/download/v{version}/{file}");
        release["assets"]
            .as_array()
            .and_then(|assets| {
                assets.iter().find(|a| {
                    a["name"] == file
                        && a["state"] == "uploaded"
                        && a["browser_download_url"] == url
                        && a["size"]
                            .as_u64()
                            .is_some_and(|n| (1..MAX_SIZE).contains(&n))
                        && a["digest"]
                            .as_str()
                            .and_then(|d| d.strip_prefix("sha256:"))
                            .is_some_and(|d| {
                                d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit())
                            })
                })
            })
            .map(|_| url)
    } else {
        None
    };
    Ok(json!({
        "version": version, "page": format!("{RELEASES}/tag/v{version}"),
        "currentVersion":crate::VERSION,"downloadUrl":browser_download,
        "available": available, "canInstall": SUPPORTED && asset.is_some(), "portable": asset,
    }))
}

fn allowed(url: &Url, download: bool) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && match url.host_str() {
            Some("github.com") => true,
            Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com") => {
                download
            }
            _ => false,
        }
}

fn redirects(download: bool) -> Policy {
    Policy::custom(move |attempt| {
        if attempt.previous().len() <= 5 && allowed(attempt.url(), download) {
            attempt.follow()
        } else {
            attempt.error("拒绝重定向至非官方地址或过多重定向")
        }
    })
}

fn client(policy: Policy, seconds: u64) -> Result<Client> {
    Ok(Client::builder()
        .https_only(true)
        .redirect(policy)
        .user_agent(format!("PC-MCP/{}", crate::VERSION))
        .timeout(Duration::from_secs(seconds))
        .build()?)
}

pub async fn check() -> Result<Value> {
    let mut response = client(Policy::none(), 15)?
        .get(API)
        .header("Accept", "application/vnd.github+json")
        .header("Cache-Control", "no-store")
        .send()
        .await?;
    let status = response.status();
    if status == StatusCode::TOO_MANY_REQUESTS
        || (status == StatusCode::FORBIDDEN
            && response
                .headers()
                .get("x-ratelimit-remaining")
                .is_some_and(|h| h == "0"))
    {
        // Rate-limit fallback: a tag is sufficient for notification, never for installation.
        let page = client(redirects(false), 10)?
            .head(format!("{RELEASES}/latest"))
            .header("Cache-Control", "no-store")
            .send()
            .await?;
        let tag = page
            .url()
            .as_str()
            .strip_prefix(&format!("{RELEASES}/tag/"))
            .filter(|_| page.status().is_success())
            .context("GitHub 限流，请稍后重试或查看发布页。")?;
        return parse_release(&json!({ "tag_name": tag }));
    }
    ensure!(
        status == StatusCode::OK,
        "GitHub 检查失败 (HTTP {status})，请稍后重试。"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= 4 * 1024 * 1024,
            "发布信息过大。"
        );
        bytes.extend_from_slice(&chunk);
    }
    parse_release(&serde_json::from_slice(&bytes)?)
}

#[cfg(any(all(windows, target_arch = "x86_64"), test))]
async fn download(
    mut response: reqwest::Response,
    output: std::fs::File,
    asset: &Asset,
) -> Result<()> {
    use sha2::{Digest, Sha256};
    use tokio::io::AsyncWriteExt;
    ensure!(
        response.status() == StatusCode::OK && allowed(response.url(), true),
        "无法从 GitHub 下载更新 (HTTP {})。",
        response.status()
    );
    let mut out = tokio::fs::File::from_std(output);
    if let Some(declared) = response.content_length() {
        ensure!(declared == asset.size, "下载大小与发布信息不符。")
    }
    let mut sha = Sha256::new();
    let mut size = 0u64;
    while let Some(chunk) = response.chunk().await? {
        size += chunk.len() as u64;
        ensure!(size <= asset.size, "下载文件超过发布大小。");
        sha.update(&chunk);
        out.write_all(&chunk).await?;
        #[cfg(windows)]
        PROGRESS.store((size * 100 / asset.size).min(99) as u8, Ordering::Relaxed);
    }
    out.flush().await?;
    ensure!(
        size == asset.size && format!("{:x}", sha.finalize()) == asset.sha256,
        "更新包大小或 SHA-256 校验失败，已取消更新。"
    );
    out.sync_all().await?;
    Ok(())
}

#[cfg(all(windows, target_arch = "x86_64"))]
async fn confirmed_asset(version: &str) -> Result<Asset> {
    let latest = check().await?;
    ensure!(
        latest["version"] == version && latest["canInstall"] == true,
        "版本已变化或缺少可校验的更新包，请重新检查。"
    );
    Ok(serde_json::from_value(latest["portable"].clone())?)
}

#[cfg(all(windows, target_arch = "x86_64"))]
pub fn cached(dir: &std::path::Path, release: &Value) -> bool {
    let Some(version) = release["version"].as_str() else {
        return false;
    };
    let Ok(asset) = serde_json::from_value::<Asset>(release["portable"].clone()) else {
        return false;
    };
    win::verified_cache(dir, version, &asset).is_ok()
}

#[cfg(all(windows, target_arch = "x86_64"))]
pub async fn fetch_update(dir: &std::path::Path, version: &str) -> Result<Value> {
    PROGRESS.store(0, Ordering::Relaxed);
    let asset = confirmed_asset(version).await?;
    if win::verified_cache(dir, version, &asset).is_err() {
        let response = client(redirects(true), 300)?
            .get(&asset.url)
            .send()
            .await
            .map_err(|e| e.without_url())?;
        win::save_download(dir, version, &asset, response).await?;
    }
    PROGRESS.store(100, Ordering::Relaxed);
    Ok(json!({"downloaded":true,"version":version,"size":asset.size}))
}

/// Called only after the local native confirmation dialog has been accepted.
#[cfg(all(windows, target_arch = "x86_64"))]
pub async fn install(dir: &std::path::Path, version: &str) -> Result<Value> {
    let asset = confirmed_asset(version).await?;
    install_asset(dir, version, asset, || true).await
}

/// Install only the asset whose digest was shown during the confirmation step.
#[cfg(all(windows, target_arch = "x86_64"))]
pub async fn install_pinned(
    dir: &std::path::Path,
    version: &str,
    sha256: &str,
    valid: impl Fn() -> bool,
) -> Result<Value> {
    ensure!(
        sha256.len() == 64 && sha256.bytes().all(|b| b.is_ascii_hexdigit()),
        "无效的更新包摘要。"
    );
    let asset = confirmed_asset(version).await?;
    ensure!(
        asset.sha256.eq_ignore_ascii_case(sha256),
        "确认的更新包已变化。"
    );
    install_asset(dir, version, asset, valid).await
}

#[cfg(all(windows, target_arch = "x86_64"))]
async fn install_asset(
    dir: &std::path::Path,
    version: &str,
    asset: Asset,
    valid: impl Fn() -> bool,
) -> Result<Value> {
    ensure!(valid(), "CONNECTION_CHANGED");
    let cached =
        win::verified_cache(dir, version, &asset).context("更新文件已变更或缺失，请重新下载。")?;
    win::prepare(dir, version, &asset, cached, valid).await?;
    Ok(json!({"restarting": true}))
}

/// Whether this process was launched by an updater that is waiting for startup.
#[cfg(all(windows, target_arch = "x86_64"))]
pub fn awaiting_startup() -> bool {
    !STARTUP_REPORTED.load(Ordering::Acquire) && STARTUP_NONCE.get().and_then(|v| *v).is_some()
}

/// Capture the one-shot updater marker before any runtime threads start.
/// The marker is removed so it cannot leak to unrelated child processes.
#[cfg(all(windows, target_arch = "x86_64"))]
pub fn capture_startup() -> bool {
    STARTUP_NONCE
        .get_or_init(|| {
            let nonce = std::env::var_os(win::READY_ENV)
                .and_then(|v| v.to_string_lossy().parse::<uuid::Uuid>().ok());
            if nonce.is_some() {
                // Called by main before the Tokio runtime is created.
                unsafe { std::env::remove_var(win::READY_ENV) };
            }
            nonce
        })
        .as_ref()
        .is_some()
}

/// A synchronous entry point called after the new server or tray is ready.
/// Cleanup is deliberately performed on a short-lived worker so startup does
/// not wait on a named pipe or on the old executable's process lifetime.
#[cfg(all(windows, target_arch = "x86_64"))]
pub fn startup_ready(dir: &std::path::Path) -> Result<()> {
    if STARTUP_REPORTED.swap(true, Ordering::AcqRel) {
        return Ok(());
    }
    let nonce = STARTUP_NONCE.get().and_then(|value| *value);
    let dir = dir.to_owned();
    if nonce.is_none() && !dir.join("updates").is_dir() {
        return Ok(());
    }
    std::thread::Builder::new()
        .name("pc-mcp-update-cleanup".into())
        .spawn(move || {
            if let Some(nonce) = nonce {
                let _ = win::startup_ready(&dir, nonce);
            } else {
                // A 0.2.0–0.2.2 updater predates the ready handshake. Only
                // reconcile a positively identified, completed transition.
                let _ = win::legacy::reconcile(&dir);
            }
        })?;
    Ok(())
}

pub fn helper(args: &[String]) -> Option<i32> {
    if args.first().map(String::as_str) != Some("--updater") {
        return None;
    }
    #[cfg(all(windows, target_arch = "x86_64"))]
    if args.len() == 1 && win::run().is_ok() {
        return Some(0);
    }
    Some(1)
}

#[cfg(all(windows, target_arch = "x86_64"))]
mod win {
    pub(super) mod legacy;
    use super::*;
    use sha2::{Digest, Sha256};
    use std::{
        ffi::{OsStr, OsString},
        fs::{File, OpenOptions},
        io::{self, Read, Seek, Write},
        os::windows::{
            ffi::{OsStrExt, OsStringExt},
            fs::{MetadataExt, OpenOptionsExt},
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        path::{Component, Path, PathBuf, Prefix},
        process::{Command, Stdio},
        ptr,
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::windows::named_pipe::ServerOptions,
    };
    use uuid::Uuid;
    use windows_sys::Win32::{
        Foundation::WAIT_OBJECT_0,
        Storage::FileSystem::*,
        System::{
            Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId, WaitNamedPipeW},
            Threading::{
                OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
                QueryFullProcessImageNameW, WaitForSingleObject,
            },
        },
    };

    fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
        s.as_ref().encode_wide().chain(Some(0)).collect()
    }

    fn image(path: &Path) -> Result<PathBuf> {
        ensure!(
            path.is_absolute()
                && path
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
                && path
                    .file_name()
                    .is_some_and(|n| !n.encode_wide().any(|c| c == b':' as u16))
                && path.symlink_metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "不能更新此程序路径。"
        );
        let path = path.canonicalize()?;
        ensure!(
            matches!(path.components().next(), Some(Component::Prefix(p))
            if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))),
            "仅支持本机程序。"
        );
        Ok(path)
    }

    // Open the link itself, not its destination. While held, other handles cannot
    // write, unlink or rename this file. Reopening for DELETE must retain its ID.
    type Id = [u32; 3];
    fn locked(path: &Path, movable: bool) -> Result<(File, Id)> {
        let f = OpenOptions::new()
            .access_mode(FILE_GENERIC_READ | if movable { DELETE } else { 0 })
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let id = file_id(&f)?;
        Ok((f, id))
    }

    fn file_id(f: &File) -> Result<Id> {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error().into());
        }
        ensure!(
            info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) == 0
                && info.nNumberOfLinks == 1,
            "拒绝更新链接或非普通文件。"
        );
        Ok([
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
        ])
    }

    fn digest(mut file: &File) -> Result<String> {
        file.rewind()?;
        let mut hash = Sha256::new();
        io::copy(&mut file, &mut hash)?;
        Ok(format!("{:x}", hash.finalize()))
    }

    // Inspect VERSIONINFO as data, never execute code from the download to query it.
    fn product(path: &Path, version: &str) -> Result<()> {
        let path = wide(path);
        let size = unsafe { GetFileVersionInfoSizeW(path.as_ptr(), ptr::null_mut()) };
        ensure!((1..=1024 * 1024).contains(&size), "缺少 PC-MCP 版本信息。");
        let mut data = vec![0u32; (size as usize).div_ceil(4)];
        ensure!(
            unsafe { GetFileVersionInfoW(path.as_ptr(), 0, size, data.as_mut_ptr().cast()) } != 0,
            "无法读取 PC-MCP 版本信息。"
        );
        for (field, expected) in [("ProductName", "PC-MCP"), ("ProductVersion", version)] {
            let key = wide(format!(r"\StringFileInfo\040904B0\{field}"));
            let mut value = ptr::null_mut();
            let mut len = 0;
            let ok =
                unsafe { VerQueryValueW(data.as_ptr().cast(), key.as_ptr(), &mut value, &mut len) };
            let expected = wide(expected);
            ensure!(
                ok != 0
                    && !value.is_null()
                    && len as usize == expected.len()
                    && unsafe { std::slice::from_raw_parts(value.cast::<u16>(), expected.len()) }
                        == expected,
                "PC-MCP 的产品或版本信息不匹配。"
            );
        }
        Ok(())
    }

    fn pipe_name(id: Uuid) -> String {
        format!(r"\\.\pipe\PC-MCP-update-{id}")
    }

    pub(super) const READY_ENV: &str = "PC_MCP_UPDATE_READY";

    fn ready_pipe_name(id: Uuid) -> String {
        format!(r"\\.\pipe\PC-MCP-ready-{id}")
    }

    #[derive(Clone, Debug, Serialize, Deserialize)]
    struct LaunchMode(String);

    impl LaunchMode {
        fn capture() -> Self {
            let mode = std::env::args_os().nth(1);
            let mode = mode.as_deref().and_then(OsStr::to_str).unwrap_or_default();
            let mode = mode.trim_start_matches('-');
            let mode = match mode {
                "serve" => "serve",
                "hidden" => "hidden",
                "background" => "background",
                _ => "tray",
            };
            Self(mode.to_owned())
        }

        fn args(&self) -> &'static [&'static str] {
            match self.0.as_str() {
                "serve" => &["--serve"],
                "hidden" => &["--hidden"],
                "background" => &["--background"],
                _ => &[],
            }
        }

        fn valid(&self) -> bool {
            matches!(self.0.as_str(), "tray" | "serve" | "hidden" | "background")
        }
    }

    #[derive(Clone, Debug, Serialize, Deserialize)]
    struct UpdateRequest {
        version: String,
        asset: Asset,
        target: PathBuf,
        old_id: Id,
        staged_id: Id,
        backup_id: Id,
        cache_path: PathBuf,
        cache_id: Id,
        launch: LaunchMode,
    }

    #[derive(Clone, Debug, Serialize, Deserialize)]
    struct Cleanup {
        target: PathBuf,
        target_id: Id,
        target_hash: String,
        helper_id: Id,
        helper_hash: String,
        cache_path: PathBuf,
        cache_id: Id,
        cache_hash: String,
    }

    #[derive(Debug)]
    struct StartupPending;

    impl std::fmt::Display for StartupPending {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("新版仍在启动，保留回滚文件")
        }
    }

    impl std::error::Error for StartupPending {}

    fn discard(file: &File) {
        let remove = FILE_DISPOSITION_INFO { DeleteFile: true };
        unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfo,
                ptr::from_ref(&remove).cast(),
                size_of::<FILE_DISPOSITION_INFO>() as u32,
            );
        }
    }

    // A stale temporary path must never cause cleanup to delete a different file.
    struct Pending {
        path: PathBuf,
        cleanup: Option<Id>,
    }

    impl Drop for Pending {
        fn drop(&mut self) {
            if let Some(expected) = self.cleanup
                && let Ok((file, id)) = locked(&self.path, true)
                && id == expected
            {
                discard(&file);
            }
        }
    }

    fn create(path: PathBuf) -> Result<(Pending, File)> {
        let file = OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&path)?;
        Ok((
            Pending {
                path,
                cleanup: Some(file_id(&file)?),
            },
            file,
        ))
    }

    fn cache_path(dir: &Path, version: &str, asset: &Asset) -> Result<PathBuf> {
        ensure!(
            newer(version, crate::VERSION)? && asset.valid(version),
            "无效的更新来源或版本。"
        );
        let folder = dir.join("updates");
        ensure!(
            folder.symlink_metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "不允许重定向更新目录。"
        );
        Ok(folder.join(format!("PC-MCP-{version}-x64.exe")))
    }

    fn verify(path: &Path, version: &str, asset: &Asset) -> Result<(File, Id)> {
        let (mut file, id) = locked(path, false)?;
        ensure!(
            file.metadata()?.len() == asset.size && digest(&file)? == asset.sha256,
            "更新文件校验失败。"
        );
        product(path, version)?;
        file.rewind()?;
        Ok((file, id))
    }

    pub(super) fn verified_cache(dir: &Path, version: &str, asset: &Asset) -> Result<File> {
        Ok(verify(&cache_path(dir, version, asset)?, version, asset)?.0)
    }

    pub(super) async fn save_download(
        dir: &Path,
        version: &str,
        asset: &Asset,
        response: reqwest::Response,
    ) -> Result<()> {
        let folder = dir.join("updates");
        std::fs::create_dir_all(&folder)?;
        let dest = cache_path(dir, version, asset)?;
        publish_download(&dest, version, asset, response).await
    }

    async fn publish_download(
        dest: &Path,
        version: &str,
        asset: &Asset,
        response: reqwest::Response,
    ) -> Result<()> {
        let folder = dest.parent().context("无效的下载目录")?;
        ensure!(
            !dest.try_exists()?,
            "更新目录有同名文件且校验不符，请先移走该文件。"
        );
        let (mut part, out) = create(folder.join(format!("PC-MCP-{}.part", Uuid::new_v4())))?;
        download(response, out, asset).await?;
        let (guard, id) = verify(&part.path, version, asset)?;
        ensure!(Some(id) == part.cleanup, "下载文件在校验期间发生变化。");
        drop(guard);
        let file = reopen(&part.path, (id, &asset.sha256), true)?;
        rename(&file, dest)?;
        part.cleanup = None;
        Ok(())
    }

    pub(super) async fn prepare(
        dir: &Path,
        version: &str,
        asset: &Asset,
        mut cached: File,
        valid: impl Fn() -> bool,
    ) -> Result<()> {
        let target = image(&std::env::current_exe()?)?;
        let cache_path = cache_path(dir, version, asset)?;
        let cache_id = file_id(&cached)?;
        let id = Uuid::new_v4();
        let (mut staged, mut output) = create(target.with_file_name(format!("PC-MCP-{id}.part")))?;
        ensure!(
            io::copy(&mut cached, &mut output)? == asset.size,
            "更新包复制不完整。"
        );
        output.sync_all()?;
        drop(output);
        drop(cached);

        // The byte-for-byte helper copy doubles as a temporary backup. Its
        // filename supplies a rendezvous nonce, not authority to update anything.
        let (mut original, old_id) = locked(&target, false)?;
        product(&target, crate::VERSION)?;
        let (mut backup, mut copy) = create(target.with_file_name(format!("PC-MCP-{id}.bak.exe")))?;
        io::copy(&mut original, &mut copy)?;
        copy.sync_all()?;
        drop(copy);
        let (guard, backup_id) = locked(&backup.path, false)?;
        ensure!(
            Some(backup_id) == backup.cleanup && digest(&guard)? == digest(&original)?,
            "更新助手校验失败。"
        );
        let staged_id = locked(&staged.path, false)?.1;
        let request = UpdateRequest {
            version: version.to_owned(),
            asset: asset.clone(),
            target: target.clone(),
            old_id,
            staged_id,
            backup_id,
            cache_path: cache_path.clone(),
            cache_id,
            launch: LaunchMode::capture(),
        };
        ensure!(request.launch.valid(), "无效的启动模式。");
        let mut pipe = ServerOptions::new()
            .first_pipe_instance(true)
            .max_instances(1)
            .reject_remote_clients(true)
            .create(pipe_name(id))?;
        let mut child = Command::new(&backup.path)
            .arg("--updater")
            .env("PC_MCP_DATA_DIR", dir)
            .current_dir(target.parent().unwrap())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let handshake = async {
            pipe.connect().await?;
            let mut pid = 0;
            ensure!(
                unsafe { GetNamedPipeClientProcessId(pipe.as_raw_handle(), &mut pid) } != 0
                    && pid == child.id()
                    && child.try_wait()?.is_none(),
                "更新助手身份不匹配。"
            );
            let msg = serde_json::to_vec(&request)?;
            pipe.write_u32(msg.len() as u32).await?;
            pipe.write_all(&msg).await?;
            let mut ack = [0; 5];
            pipe.read_exact(&mut ack).await?;
            ensure!(&ack == b"READY", "更新助手未就绪。");
            ensure!(valid(), "CONNECTION_CHANGED");
            pipe.write_all(b"GO").await?;
            // Windows can buffer asynchronous writes. Don't drop the server or
            // exit until the helper has actually consumed the commit message.
            ensure!(pipe.read_u8().await? == 1, "未收到更新助手确认。");
            Ok::<_, anyhow::Error>(())
        };
        let result = tokio::time::timeout(Duration::from_secs(30), handshake)
            .await
            .context("更新准备超时，未退出当前版本。")
            .and_then(|r| r);
        if let Err(err) = result {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err.context("更新助手未通过校验，请从发布页手动更新。"));
        }
        backup.cleanup = None;
        staged.cleanup = None;
        Ok(())
    }

    fn process_path(pid: u32) -> Result<(OwnedHandle, PathBuf)> {
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if handle.is_null() {
            return Err(io::Error::last_os_error().into());
        }
        let process = unsafe { OwnedHandle::from_raw_handle(handle) };
        let mut buf = vec![0u16; 32768];
        let mut len = buf.len() as u32;
        ensure!(unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) } != 0);
        let path = image(Path::new(&OsString::from_wide(&buf[..len as usize])))?;
        Ok((process, path))
    }

    // Resolve the target from the kernel-reported pipe server process, not from
    // an argument, environment variable, config file or a caller-supplied PID.
    fn server(pipe: &File) -> Result<(OwnedHandle, PathBuf)> {
        let mut pid = 0;
        ensure!(unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid) } != 0);
        process_path(pid)
    }

    fn client(pipe: &impl AsRawHandle) -> Result<(u32, OwnedHandle, PathBuf)> {
        let mut pid = 0;
        ensure!(unsafe { GetNamedPipeClientProcessId(pipe.as_raw_handle(), &mut pid) } != 0);
        let (process, path) = process_path(pid)?;
        Ok((pid, process, path))
    }

    // Rename the open, verified file itself. Never use a replace-existing move:
    // even if a different file appears in the gap it must not be overwritten.
    fn rename(file: &File, to: &Path) -> Result<()> {
        let name = wide(to);
        let bytes = size_of::<FILE_RENAME_INFO>() + name.len() * 2;
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
        // Storage is aligned for FILE_RENAME_INFO; zeroed RootDirectory and
        // ReplaceIfExists mean an absolute path and no destination replacement.
        let ok = unsafe {
            (*info).FileNameLength = ((name.len() - 1) * 2) as u32;
            ptr::copy_nonoverlapping(
                name.as_ptr(),
                ptr::addr_of_mut!((*info).FileName).cast(),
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
            return Err(io::Error::last_os_error().into());
        }
        Ok(())
    }

    fn reopen(path: &Path, expected: (Id, &str), movable: bool) -> Result<File> {
        let (file, id) = locked(path, movable)?;
        ensure!(
            id == expected.0 && digest(&file)? == expected.1,
            "文件在更新过程中发生变化。"
        );
        Ok(file)
    }

    fn replace(
        target: &Path,
        staged: &Path,
        old: (Id, &str),
        new: (Id, &str),
        launch: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<()> {
        let pending = staged.with_extension("old");
        let update = reopen(staged, new, true)?;
        // The old image can stay mapped briefly after process termination.
        let mut attempts = 0;
        let previous = loop {
            match reopen(target, old, true).and_then(|file| {
                rename(&file, &pending)?;
                Ok(file)
            }) {
                Ok(file) => break file,
                Err(e)
                    if attempts < 80
                        && e.downcast_ref::<io::Error>()
                            .is_some_and(|err| matches!(err.raw_os_error(), Some(5 | 32 | 33))) =>
                {
                    attempts += 1;
                    std::thread::sleep(Duration::from_millis(250));
                }
                Err(e) => return Err(e),
            }
        };
        let mut moved = false;
        let result = (|| {
            rename(&update, target)?;
            moved = true;
            drop(update); // CreateProcess must not encounter an open DELETE handle.
            let _guard = reopen(target, new, false)?;
            launch(target)
        })();
        if let Err(err) = result {
            if err.downcast_ref::<StartupPending>().is_some() {
                // The new process is still alive but has not confirmed startup.
                // Keep both images and the .old transaction for manual recovery.
                return Err(err);
            }
            if moved {
                // Roll back a failed hash check only if this is still our file.
                let (failed, id) = locked(target, true)?;
                ensure!(id == new.0, "目标已改变，拒绝覆盖，请从备份恢复。");
                rename(&failed, staged)?;
            }
            rename(&previous, target).context("未能还原旧版本，请从备份恢复。")?;
            return Err(err.context("已恢复旧版本，请重新打开 PC-MCP。"));
        }
        // The helper is still available until the new process cleans it up.
        // Remove only the old image
        // we still own by handle, not whatever a path happens to point at.
        discard(&previous);
        Ok(())
    }

    pub(super) fn run() -> Result<()> {
        let this = image(&std::env::current_exe()?)?;
        let id: Uuid = this
            .file_name()
            .and_then(OsStr::to_str)
            .and_then(|s| s.strip_prefix("PC-MCP-"))
            .and_then(|s| s.strip_suffix(".bak.exe"))
            .context("不是更新助手。")?
            .parse()?;
        let mut pipe = OpenOptions::new()
            .read(true)
            .write(true)
            .security_qos_flags(SECURITY_IDENTIFICATION)
            .open(pipe_name(id))?;
        let (parent, target) = server(&pipe)?;
        ensure!(this == target.with_file_name(format!("PC-MCP-{id}.bak.exe")) && this != target);
        let _dir = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(target.parent().unwrap())?;
        let (backup, backup_id) = locked(&this, false)?;
        let (original, old_id) = locked(&target, false)?;
        let old_hash = digest(&backup)?;
        ensure!(digest(&original)? == old_hash, "父进程不是此 PC-MCP 版本。");
        product(&target, crate::VERSION)?;

        let mut len = [0; 4];
        pipe.read_exact(&mut len)?;
        let len = u32::from_be_bytes(len) as usize;
        ensure!((1..=1024 * 1024).contains(&len));
        let mut msg = vec![0; len];
        pipe.read_exact(&mut msg)?;
        let request: UpdateRequest = serde_json::from_slice(&msg)?;
        let UpdateRequest {
            version,
            asset,
            target: request_target,
            old_id: request_old_id,
            staged_id: request_staged_id,
            backup_id: request_backup_id,
            cache_path,
            cache_id: request_cache_id,
            launch,
        } = request;
        ensure!(
            request_target == target
                && request_old_id == old_id
                && request_backup_id == backup_id
                && launch.valid()
                && newer(&version, crate::VERSION)?
                && asset.valid(&version)
        );
        let staged = this.with_file_name(format!("PC-MCP-{id}.part"));
        let (download, new_id) = locked(&staged, false)?;
        ensure!(
            new_id == request_staged_id
                && download.metadata()?.len() == asset.size
                && digest(&download)? == asset.sha256
        );
        product(&staged, &version)?;
        ensure!(
            cache_path == self::cache_path(&crate::config::data_dir()?, &version, &asset)?,
            "更新缓存路径不匹配"
        );
        let (cache, actual_cache_id) = locked(&cache_path, false)?;
        ensure!(
            actual_cache_id == request_cache_id
                && cache.metadata()?.len() == asset.size
                && digest(&cache)? == asset.sha256
        );
        drop(cache);
        pipe.write_all(b"READY")?;
        let mut go = [0; 2];
        pipe.read_exact(&mut go)?;
        ensure!(&go == b"GO");
        pipe.write_all(&[1])?;
        drop(pipe);
        ensure!(unsafe { WaitForSingleObject(parent.as_raw_handle(), 60000) } == WAIT_OBJECT_0);
        drop((original, download));
        let pipe_runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let ready_pipe = {
            let _enter = pipe_runtime.enter();
            ServerOptions::new()
                .first_pipe_instance(true)
                .max_instances(1)
                .reject_remote_clients(true)
                .create(ready_pipe_name(id))?
        };
        let cleanup = Cleanup {
            target: target.clone(),
            target_id: new_id,
            target_hash: asset.sha256.clone(),
            helper_id: backup_id,
            helper_hash: old_hash.clone(),
            cache_path,
            cache_id: request_cache_id,
            cache_hash: asset.sha256.clone(),
        };
        let result = replace(
            &target,
            &staged,
            (old_id, &old_hash),
            (new_id, &asset.sha256),
            |path| {
                let mut command = Command::new(path);
                command
                    .args(launch.args())
                    .current_dir(path.parent().unwrap())
                    .env(READY_ENV, id.to_string());
                let mut child = command.spawn()?;
                match pipe_runtime.block_on(await_ready(ready_pipe, &cleanup, &mut child)) {
                    Ok(()) => Ok(()),
                    Err(err) if child.try_wait()?.is_none() => {
                        Err(anyhow::Error::new(StartupPending).context(err))
                    }
                    Err(err) => Err(err),
                }
            },
        );
        if let Err(err) = &result {
            if let Ok((file, id)) = locked(&staged, true)
                && id == new_id
            {
                discard(&file);
            }
            eprintln!("更新失败：{err:#}；旧版备份：{}", this.display());
            return result;
        }
        Ok(())
    }

    async fn await_ready(
        mut pipe: tokio::net::windows::named_pipe::NamedPipeServer,
        cleanup: &Cleanup,
        child: &mut std::process::Child,
    ) -> Result<()> {
        let bytes = serde_json::to_vec(&cleanup)?;
        ensure!(bytes.len() <= 1024 * 1024, "更新确认信息过大。");
        let child_id = child.id();
        let handshake = async {
            pipe.connect().await?;
            let (pid, _client_process, client_path) = client(&pipe)?;
            ensure!(pid == child_id, "新版启动进程身份不匹配。");
            ensure!(client_path == cleanup.target, "新版启动进程身份不匹配。");
            let _target = reopen(
                &cleanup.target,
                (cleanup.target_id, &cleanup.target_hash),
                false,
            )?;
            let mut ready = [0; 5];
            pipe.read_exact(&mut ready).await?;
            ensure!(&ready == b"READY", "新版启动确认无效。");
            pipe.write_u32(bytes.len() as u32).await?;
            pipe.write_all(&bytes).await?;
            pipe.flush().await?;
            let mut ack = [0; 3];
            pipe.read_exact(&mut ack).await?;
            ensure!(&ack == b"ACK", "新版未确认清理记录。");
            Ok::<_, anyhow::Error>(())
        };
        tokio::select! {
            result=tokio::time::timeout(Duration::from_secs(60),handshake)=>result.context("等待新版启动确认超时")??,
            result=async {
                loop {
                    if child.try_wait()?.is_some(){return Err::<(),_>(io::Error::other("新版未就绪就已退出"));}
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }=>result?,
        }
        ensure!(child.try_wait()?.is_none(), "新版在启动确认后退出。");
        Ok(())
    }

    fn cleanup_after_helper(dir: &Path, nonce: Uuid, mut pipe: File) -> Result<()> {
        let target = image(&std::env::current_exe()?)?;
        let (server_process, server_path) = server(&pipe)?;
        ensure!(
            server_path != target
                && server_path == target.with_file_name(format!("PC-MCP-{nonce}.bak.exe")),
            "更新助手身份不匹配。"
        );
        pipe.write_all(b"READY")?;
        let mut len = [0; 4];
        pipe.read_exact(&mut len)?;
        let len = u32::from_be_bytes(len) as usize;
        ensure!((1..=1024 * 1024).contains(&len));
        let mut bytes = vec![0; len];
        pipe.read_exact(&mut bytes)?;
        let cleanup: Cleanup = serde_json::from_slice(&bytes)?;
        ensure!(
            cleanup.target == target
                && cleanup.target_id != cleanup.helper_id
                && cleanup.target_id != cleanup.cache_id
                && cleanup.cache_id != cleanup.helper_id
                && cleanup.cache_hash == cleanup.target_hash
        );
        let _target = reopen(&target, (cleanup.target_id, &cleanup.target_hash), false)?;
        let helper_guard = reopen(
            &server_path,
            (cleanup.helper_id, &cleanup.helper_hash),
            false,
        )?;
        product(&cleanup.target, crate::VERSION)?;
        let expected_cache = dir
            .join("updates")
            .join(format!("PC-MCP-{}-x64.exe", crate::VERSION));
        ensure!(
            cleanup.cache_path == expected_cache
                && expected_cache != target
                && expected_cache != server_path
        );
        pipe.write_all(b"ACK")?;
        drop(pipe);
        ensure!(
            unsafe { WaitForSingleObject(server_process.as_raw_handle(), 60000) } == WAIT_OBJECT_0
        );
        drop(helper_guard);
        retire(&server_path, cleanup.helper_id, &cleanup.helper_hash)?;
        ensure!(
            dir.join("updates").symlink_metadata()?.file_attributes()
                & FILE_ATTRIBUTE_REPARSE_POINT
                == 0
        );
        retire(&expected_cache, cleanup.cache_id, &cleanup.cache_hash)?;
        Ok(())
    }

    // The image section can outlive the process briefly. Retry by identity,
    // never by wildcard, and only for transient Windows sharing errors.
    fn retire(path: &Path, id: Id, hash: &str) -> Result<()> {
        for attempt in 0..=25 {
            let result = reopen(path, (id, hash), true).and_then(|file| {
                let remove = FILE_DISPOSITION_INFO { DeleteFile: true };
                if unsafe {
                    SetFileInformationByHandle(
                        file.as_raw_handle(),
                        FileDispositionInfo,
                        ptr::from_ref(&remove).cast(),
                        size_of::<FILE_DISPOSITION_INFO>() as u32,
                    )
                } == 0
                {
                    return Err(io::Error::last_os_error().into());
                }
                Ok(())
            });
            match result {
                Err(e)
                    if attempt < 25
                        && e.downcast_ref::<io::Error>()
                            .is_some_and(|e| matches!(e.raw_os_error(), Some(5 | 32 | 33))) =>
                {
                    std::thread::sleep(Duration::from_millis(120))
                }
                answer => return answer,
            }
        }
        unreachable!()
    }

    pub(super) fn startup_ready(dir: &Path, nonce: Uuid) -> Result<()> {
        let name = ready_pipe_name(nonce);
        let mut pipe = None;
        for _ in 0..60 {
            let path = wide(&name);
            if unsafe { WaitNamedPipeW(path.as_ptr(), 500) } != 0 {
                pipe = Some(
                    OpenOptions::new()
                        .read(true)
                        .write(true)
                        .security_qos_flags(SECURITY_IDENTIFICATION)
                        .open(&name)?,
                );
                break;
            }
        }
        let pipe = pipe.context("更新助手未等待新版启动确认。")?;
        cleanup_after_helper(dir, nonce, pipe)
    }

    #[test]
    fn mismatched_files_are_never_replaced_or_cleaned_up() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let target = dir.path().join("original.txt");
        let staged = dir.path().join("new.part");
        std::fs::write(&target, b"before")?;
        let (pending, mut file) = create(staged.clone())?;
        file.write_all(b"after")?;
        drop(file);
        let (a, aid) = locked(&target, false)?;
        let (b, bid) = locked(&staged, false)?;
        let (old, new) = (digest(&a)?, digest(&b)?);
        drop((a, b));
        let unrelated = staged.with_extension("old");
        std::fs::write(&unrelated, b"unrelated")?;
        let result = replace(&target, &staged, (aid, &old), (bid, &new), |_| {
            panic!("must not launch")
        });
        assert!(result.is_err());
        assert_eq!(std::fs::read(&unrelated)?, b"unrelated");
        assert_eq!(std::fs::read(&target)?, b"before");
        std::fs::rename(&staged, dir.path().join("moved.txt"))?;
        std::fs::write(&staged, b"not our download")?;
        drop(pending);
        assert_eq!(std::fs::read(&staged)?, b"not our download");
        Ok(())
    }

    #[test]
    fn launch_mode_does_not_carry_sensitive_arguments() {
        for (mode, expected) in [
            ("tray", &[][..]),
            ("serve", &["--serve"][..]),
            ("hidden", &["--hidden"][..]),
            ("background", &["--background"][..]),
        ] {
            let mode = LaunchMode(mode.to_owned());
            assert!(mode.valid());
            assert_eq!(mode.args(), expected);
        }
        assert!(!LaunchMode("stdio --key secret".into()).valid());
    }

    #[tokio::test]
    async fn download_only_publishes_a_verified_pe_without_starting_it() -> Result<()> {
        use reqwest::ResponseBuilderExt;
        // Same trusted VERSIONINFO as the application. Only the response body
        // is simulated. No child process, network request, or updater launch.
        let root = tempfile::tempdir()?;
        let path = root.path().join("verified.exe");
        let data = std::fs::read(std::env::current_exe()?)?;
        let asset = Asset {
            url: format!("{RELEASES}/download/v9.0.0/PC-MCP-9.0.0-x64.exe"),
            size: data.len() as u64,
            sha256: format!("{:x}", Sha256::digest(&data)),
        };
        let response = || -> Result<reqwest::Response> {
            Ok(axum::http::Response::builder()
                .url(Url::parse(&asset.url)?)
                .body(data.clone())?
                .into())
        };
        assert!(
            save_download(root.path(), "9.0.0", &asset, response()?)
                .await
                .is_err(),
            "must reject wrong PE version"
        );
        assert_eq!(std::fs::read_dir(root.path().join("updates"))?.count(), 0);
        publish_download(&path, crate::VERSION, &asset, response()?).await?;
        assert_eq!(std::fs::read(&path)?, data);
        assert!(
            publish_download(&path, crate::VERSION, &asset, response()?)
                .await
                .is_err()
        );
        assert!(!crate::update::cached(
            root.path(),
            &json!({"version":"9.0.0","portable":asset})
        ));
        std::fs::write(&path, b"changed")?;
        assert!(verify(&path, crate::VERSION, &asset).is_err());
        Ok(())
    }

    #[test]
    fn transactional_replacement_never_launches_test_files() -> Result<()> {
        for fail in [true, false] {
            let dir = tempfile::tempdir()?;
            let target = dir.path().join("test app.txt");
            let staged = dir.path().join("test.part");
            std::fs::write(&target, b"before")?;
            std::fs::write(&staged, b"after")?;
            let (a, aid) = locked(&target, false)?;
            let (b, bid) = locked(&staged, false)?;
            let (old, new) = (digest(&a)?, digest(&b)?);
            drop((a, b));
            let result = replace(&target, &staged, (aid, &old), (bid, &new), |p| {
                assert_eq!(std::fs::read(p)?, b"after");
                ensure!(!fail, "mock launch error");
                Ok(())
            });
            assert_eq!(result.is_err(), fail);
            assert_eq!(
                std::fs::read_to_string(&target)?,
                if fail { "before" } else { "after" }
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::ResponseBuilderExt;
    use sha2::{Digest, Sha256};

    fn fixture() -> Value {
        json!({"tag_name": "v9.0.0", "assets": [{
            "name": "PC-MCP-9.0.0-x64.exe", "state": "uploaded", "size": 3,
            "browser_download_url": format!("{RELEASES}/download/v9.0.0/PC-MCP-9.0.0-x64.exe"),
            "digest": format!("sha256:{:x}", Sha256::digest(b"abc")),
        }]})
    }

    #[test]
    fn stable_only() {
        assert!(newer("0.10.0", "0.9.20").unwrap());
        assert!(newer("0.2.0", "0.2.0-rc.1").unwrap());
        assert!(!newer("0.2.0", "0.2.0").unwrap());
        assert!(!newer("0.1.9", "0.2.0-rc.1").unwrap());
        for tag in [
            "1.0.0",
            "v1.2",
            "v1.2.3-rc",
            "v1.2.3/.",
            "v01.2.3",
            "v1.2.+3",
            "v1000000000.2.3",
        ] {
            assert!(parse_release(&json!({"tag_name":tag})).is_err());
        }
        for field in ["draft", "prerelease"] {
            let mut release = fixture();
            release[field] = json!(true);
            assert!(parse_release(&release).is_err());
        }
        assert_eq!(helper(&["other".into(), "--updater".into()]), None);
        assert_eq!(helper(&["--updater".into(), "bogus".into()]), Some(1));
    }

    #[test]
    fn only_official_metadata() -> Result<()> {
        let valid = parse_release(&fixture())?;
        assert_eq!(valid["portable"]["size"], 3);
        assert_eq!(valid["canInstall"], SUPPORTED);
        if SUPPORTED {
            assert_eq!(valid["downloadUrl"], valid["portable"]["url"]);
        }
        let older = parse_release(&json!({"tag_name":"v0.1.3"}))?;
        assert!(
            older["downloadUrl"].is_null()
                && older["available"] == false
                && older["canInstall"] == false
        );
        let limited = parse_release(&json!({"tag_name":"v9.0.0"}))?;
        assert!(limited["portable"].is_null() && limited["canInstall"] == false);
        for (key, bad) in [
            ("name", json!("other.exe")),
            ("state", json!("open")),
            ("size", json!(-1)),
            ("size", json!(MAX_SIZE)),
            ("size", json!(3.5)),
            (
                "browser_download_url",
                json!("https://example.org/other.exe"),
            ),
            ("digest", json!(format!("sha256:{}", "X".repeat(64)))),
        ] {
            let mut release = fixture();
            release["assets"][0][key] = bad;
            let result = parse_release(&release)?;
            assert!(
                result["portable"].is_null()
                    && result["canInstall"] == false
                    && result["downloadUrl"].is_null()
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn mock_streams() -> Result<()> {
        let asset = Asset::from_release(&fixture(), "9.0.0").unwrap();
        for (url, body, ok) in [
            (asset.url.as_str(), "abc", true),
            (&asset.url, "abcd", false),
            (&asset.url, "xyz", false),
            (&asset.url, "ab", false),
            ("https://github.com.example.org/a", "abc", false),
            ("http://github.com/a", "abc", false),
        ] {
            let response = axum::http::Response::builder()
                .url(Url::parse(url)?)
                .body(body)?;
            let tmp = tempfile::NamedTempFile::new()?;
            let result = download(response.into(), tmp.reopen()?, &asset).await;
            assert_eq!(result.is_ok(), ok);
            if ok {
                assert_eq!(std::fs::read(tmp.path())?, b"abc");
            }
        }
        Ok(())
    }
}
