//! The release API is the only source of installer URLs and digests. Neither the
//! UI nor the updater command line can supply a file name, URL or checksum.
use anyhow::{Context, Result, ensure};
use reqwest::{Client, StatusCode, Url, redirect::Policy};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
#[cfg(windows)]
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;

#[cfg(windows)]
static PROGRESS: AtomicU8 = AtomicU8::new(0);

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

#[derive(Debug, Serialize, Deserialize)]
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
    let cached =
        win::verified_cache(dir, version, &asset).context("更新文件已变更或缺失，请重新下载。")?;
    win::prepare(version, &asset, cached).await?;
    Ok(json!({"restarting": true}))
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
            Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId},
            Threading::{
                OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
                QueryFullProcessImageNameW, WaitForSingleObject,
            },
        },
        UI::WindowsAndMessaging::{MB_ICONERROR, MessageBoxW},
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

    pub(super) async fn prepare(version: &str, asset: &Asset, mut cached: File) -> Result<()> {
        let target = image(&std::env::current_exe()?)?;
        let id = Uuid::new_v4();
        let (mut staged, mut output) = create(target.with_file_name(format!("PC-MCP-{id}.part")))?;
        ensure!(
            io::copy(&mut cached, &mut output)? == asset.size,
            "更新包复制不完整。"
        );
        output.sync_all()?;
        drop(output);
        drop(cached);

        // The byte-for-byte helper copy doubles as the retained backup. Its
        // filename supplies a rendezvous nonce, not authority to update anything.
        let (mut original, _) = locked(&target, false)?;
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
        let mut pipe = ServerOptions::new()
            .first_pipe_instance(true)
            .max_instances(1)
            .reject_remote_clients(true)
            .create(pipe_name(id))?;
        let mut child = Command::new(&backup.path)
            .arg("--updater")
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
            let msg = serde_json::to_vec(&(version, asset))?;
            pipe.write_u32(msg.len() as u32).await?;
            pipe.write_all(&msg).await?;
            let mut ack = [0; 5];
            pipe.read_exact(&mut ack).await?;
            ensure!(&ack == b"READY", "更新助手未就绪。");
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

    // Resolve the target from the kernel-reported pipe server process, not from
    // an argument, environment variable, config file or a caller-supplied PID.
    fn server(pipe: &File) -> Result<(OwnedHandle, PathBuf)> {
        let mut pid = 0;
        ensure!(unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid) } != 0);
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
        let target = image(Path::new(&OsString::from_wide(&buf[..len as usize])))?;
        Ok((process, target))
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
            if moved {
                // Roll back a failed hash check only if this is still our file.
                let (failed, id) = locked(target, true)?;
                ensure!(id == new.0, "目标已改变，拒绝覆盖，请从备份恢复。");
                rename(&failed, staged)?;
            }
            rename(&previous, target).context("未能还原旧版本，请从备份恢复。")?;
            return Err(err.context("已恢复旧版本，请重新打开 PC-MCP。"));
        }
        // The helper itself is the retained backup. Remove only the old image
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
        let (backup, _) = locked(&this, false)?;
        let (original, old_id) = locked(&target, false)?;
        let old_hash = digest(&backup)?;
        ensure!(digest(&original)? == old_hash, "父进程不是此 PC-MCP 版本。");
        product(&target, crate::VERSION)?;

        let mut len = [0; 4];
        pipe.read_exact(&mut len)?;
        let len = u32::from_be_bytes(len) as usize;
        ensure!(len <= 1024);
        let mut msg = vec![0; len];
        pipe.read_exact(&mut msg)?;
        let (version, asset): (String, Asset) = serde_json::from_slice(&msg)?;
        ensure!(newer(&version, crate::VERSION)? && asset.valid(&version));
        let staged = this.with_file_name(format!("PC-MCP-{id}.part"));
        let (download, new_id) = locked(&staged, false)?;
        ensure!(download.metadata()?.len() == asset.size && digest(&download)? == asset.sha256);
        product(&staged, &version)?;
        pipe.write_all(b"READY")?;
        let mut go = [0; 2];
        pipe.read_exact(&mut go)?;
        ensure!(&go == b"GO");
        pipe.write_all(&[1])?;
        drop(pipe);
        ensure!(unsafe { WaitForSingleObject(parent.as_raw_handle(), 60000) } == WAIT_OBJECT_0);
        drop((original, download));
        let result = replace(
            &target,
            &staged,
            (old_id, &old_hash),
            (new_id, &asset.sha256),
            |path| {
                Command::new(path)
                    .current_dir(path.parent().unwrap())
                    .spawn()?;
                Ok(())
            },
        );
        if let Err(err) = &result {
            if let Ok((file, id)) = locked(&staged, true)
                && id == new_id
            {
                discard(&file);
            }
            let message = wide(format!("更新失败：{err:#}\n旧版备份：{}", this.display()));
            unsafe {
                MessageBoxW(
                    ptr::null_mut(),
                    message.as_ptr(),
                    wide("PC-MCP").as_ptr(),
                    MB_ICONERROR,
                );
            }
        }
        result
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
