//! Foreground-only tunnel processes. Each supervisor owns its child, session
//! credentials, download and retry timer; cancelling it drops all four together.
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::{Mutex as Gate, oneshot, watch},
    task::JoinHandle,
    time::{sleep, timeout},
};
use uuid::Uuid;

mod readiness;

const CF: &str = "cloudflared";
const NG: &str = "ngrok";
const TS: &str = "tailscale";
const SEC: fn(u64) -> Duration = Duration::from_secs;
const LIMIT: usize = 128 * 1024 * 1024;

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default().trim()
}

#[derive(PartialEq, Eq, Clone)]
struct Config {
    mode: String,
    port: u64,
    bin: String,
    name: String,
    token: String,
    domain: String,
}

impl Config {
    fn from(s: &Value) -> Option<Self> {
        let mode = text(s, "tunnelMode");
        if s["enabled"] != true
            || !matches!(mode, "quick" | "named" | "ngrok" | "tailscale" | "custom")
        {
            return None;
        }
        let mut cfg = Self {
            mode: mode.into(),
            port: s["port"].as_u64().unwrap_or_default(),
            bin: String::new(),
            name: String::new(),
            token: String::new(),
            domain: String::new(),
        };
        if matches!(mode, "named" | "quick") {
            cfg.bin = text(s, "tunnelBin").into();
        }
        if mode == "named" {
            cfg.name = text(s, "tunnelName").into();
            cfg.token = text(s, "tunnelToken").into();
            cfg.domain = text(s, "publicUrl").into();
            if cfg.token.is_empty() && cfg.name.len() > 64 && cfg.name.starts_with("eyJ") {
                cfg.token = std::mem::take(&mut cfg.name);
            }
        } else if mode == "custom" {
            cfg.domain = text(s, "customPublicUrl").into();
            cfg.port = s["proxyPort"].as_u64()?;
            if cfg.domain.is_empty() {
                return None;
            }
        } else if mode == NG {
            cfg.token = text(s, "ngrokAuthToken").into();
            cfg.domain = text(s, "ngrokDomain").into();
        }
        Some(cfg)
    }
}

#[derive(Default)]
struct Worker(Option<JoinHandle<()>>);
impl Worker {
    async fn cancel(&mut self) {
        if let Some(task) = &mut self.0 {
            task.abort();
            // Don't start another process until the old future's destructors ran.
            let _ = task.await;
        }
        self.0 = None;
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        if let Some(task) = &self.0 {
            task.abort();
        }
    }
}

struct Core {
    dir: PathBuf,
    generation: std::sync::atomic::AtomicU64,
    state: Mutex<Value>,
    downloads: Gate<()>,
    endpoint: watch::Sender<String>,
    challenge: Mutex<Option<readiness::Challenge>>,
}

pub struct Tunnels {
    core: Arc<Core>,
    run: Gate<(Option<Config>, Worker)>,
    login: Gate<Worker>,
    probe: Mutex<(Option<Instant>, Worker)>,
    closing: watch::Sender<()>,
}

impl Tunnels {
    pub fn new(data_dir: &Path) -> Self {
        let state = json!({
            "mode":"none", "status":"stopped", "error":"", "dynamicUrl":"", "quickUrl":"", "readiness":null,
            "installing":false, "installProgress":0, "installingNgrok":false, "ngrokInstallProgress":0,
            "binaryInstalled":false, "binaryPath":CF, "ngrokInstalled":false, "ngrokPath":NG,
            "authenticated":false, "loginState":"idle", "loginUrl":"", "loginError":"",
            "tailscale":{"installed":false,"running":false,"dnsName":"","url":""}
        });
        Self {
            core: Arc::new(Core {
                generation: std::sync::atomic::AtomicU64::new(0),
                dir: std::path::absolute(data_dir).unwrap_or_else(|_| data_dir.into()),
                state: Mutex::new(state),
                downloads: Gate::new(()),
                endpoint: watch::channel("/mcp".to_owned()).0,
                challenge: Mutex::new(None),
            }),
            run: Gate::default(),
            login: Gate::default(),
            probe: Mutex::default(),
            closing: watch::channel(()).0,
        }
    }

    pub fn snapshot(&self) -> Value {
        if !cfg!(test)
            && let Ok(rt) = tokio::runtime::Handle::try_current()
        {
            let mut probe = self.probe.lock().unwrap();
            if probe.0.is_none_or(|t| t.elapsed() > SEC(15)) {
                probe.0 = Some(Instant::now());
                let core = self.core.clone();
                probe.1 = Worker(Some(rt.spawn(async move {
                    core.detect(NG, "");
                    let configured = text(&core.state.lock().unwrap(), "configuredBin").to_owned();
                    core.detect(CF, &configured);
                    let authed = core.cert().is_some();
                    {
                        let mut s = core.state.lock().unwrap();
                        if s["loginState"] != "waiting" {
                            s["authenticated"] = json!(authed);
                            if authed {
                                s["loginState"] = json!("authenticated");
                            } else if s["loginState"] == "authenticated" {
                                s["loginState"] = json!("idle");
                            }
                        }
                    }
                    let _ = core.tailscale().await;
                })));
            }
        }
        let mut view = self.core.state.lock().unwrap().clone();
        view.as_object_mut().unwrap().remove("configuredBin");
        view.as_object_mut().unwrap().remove("routeOrigin");
        view
    }

    // Private routing can serve a real remote request even if this host
    // cannot yet resolve its own domain. Only advertise a verified address.
    pub fn route_origin(&self, mode: &str) -> String {
        let state = self.core.state.lock().unwrap();
        if state["mode"] == mode {
            text(&state, "routeOrigin").into()
        } else {
            String::new()
        }
    }

    #[cfg(any(all(windows, target_arch = "x86_64"), test))]
    pub fn generation(&self) -> u64 {
        self.core
            .generation
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    pub async fn sync(&self, settings: &Value, force: bool) -> Result<()> {
        let mut run = self.run.lock().await;
        let requested = Config::from(settings);
        self.core.state.lock().unwrap()["configuredBin"] = json!(text(settings, "tunnelBin"));
        let endpoint = settings["endpointPath"].as_str().unwrap_or("/mcp");
        // Editing the endpoint invalidates the probe, not the Quick Tunnel.
        self.core.endpoint.send_if_modified(|old| {
            if old == endpoint {
                return false;
            }
            *old = endpoint.to_owned();
            let mut state = self.core.state.lock().unwrap();
            if !text(&state, "routeOrigin").is_empty() {
                readiness::reset_view(&mut state);
            }
            true
        });
        if !force && run.0 == requested && run.1.0.as_ref().is_some_and(|h| !h.is_finished()) {
            return Ok(());
        }
        run.1.cancel().await;
        run.0 = requested.clone();
        if let Some(cfg) = requested {
            let core = self.core.clone();
            core.update(&cfg.mode, "starting", "", "");
            run.1.0 = Some(tokio::spawn(async move { core.supervise(&cfg).await }));
        } else {
            self.core.update("none", "stopped", "", "");
        }
        Ok(())
    }

    pub async fn action(&self, action: &str, payload: &Value, settings: &Value) -> Result<Value> {
        let mut closing = self.closing.subscribe();
        let work = async {
            let configured = text(settings, "tunnelBin");
            match action {
                "tunnel_install" | "ngrok_install" => {
                    let tool = if action == "ngrok_install" { NG } else { CF };
                    let path = self.core.prepare(tool, configured).await?;
                    Ok(json!({"installed":true,"path":path}))
                }
                "tunnel_login" => {
                    let mut login = self.login.lock().await;
                    login.cancel().await;
                    self.core.login_status("idle", "", "");
                    if payload["force"] != true && self.core.cert().is_some() {
                        self.core.login_status("authenticated", "", "");
                    } else {
                        let bin = self.core.prepare(CF, configured).await?;
                        let (tx, rx) = oneshot::channel();
                        self.core.login_status("waiting", "", "");
                        let core = self.core.clone();
                        login.0 = Some(tokio::spawn(async move {
                            let mut notify = Some(tx);
                            match core.login(&bin, &mut notify).await {
                                Ok(()) => core.login_status("authenticated", "", ""),
                                Err(e) => core.login_status("error", "", &e.to_string()),
                            }
                        }));
                        drop(login);
                        let _ = timeout(SEC(8), rx).await;
                    }
                    let s = self.core.state.lock().unwrap();
                    ensure!(s["loginState"] != "error", "{}", text(&s, "loginError"));
                    Ok(
                        json!({"loginInfo":{"authenticated":s["authenticated"], "loginUrl":s["loginUrl"]}}),
                    )
                }
                "tunnel_setup_named" => {
                    let (host, name) = named_input(payload)?;
                    ensure!(self.core.cert().is_some(), "请先完成 Cloudflare 登录授权。");
                    let bin = self.core.prepare(CF, configured).await?;
                    let created = self
                        .core
                        .setup_named(&bin, &host, &name, payload["overwriteDns"] == true)
                        .await?;
                    Ok(json!({"createdTunnel":created}))
                }
                _ => bail!("未知穿透操作"),
            }
        };
        tokio::select! { biased;
            _ = closing.changed() => bail!("操作已取消"),
            result = work => result,
        }
    }

    pub async fn stop(&self) {
        self.closing.send_replace(());
        let mut run = self.run.lock().await;
        run.1.cancel().await;
        run.0 = None;
        self.core.update("none", "stopped", "", "");
        self.login.lock().await.cancel().await;
        let mut probe = std::mem::take(&mut *self.probe.lock().unwrap());
        probe.1.cancel().await;
        self.core.login_status(
            if self.core.cert().is_some() {
                "authenticated"
            } else {
                "idle"
            },
            "",
            "",
        );
    }
}

fn command(path: &Path) -> Command {
    let mut cmd = Command::new(path);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .env_remove("TUNNEL_TOKEN")
        .env_remove("NGROK_AUTHTOKEN");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    cmd
}

fn proxy() -> Option<String> {
    for name in PROXIES {
        if let Ok(value) = env::var(name)
            && !value.trim().is_empty()
        {
            return Some(value);
        }
    }
    #[cfg(all(windows, not(test)))]
    {
        use winreg::{RegKey, enums::HKEY_CURRENT_USER};
        let key = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
            .ok()?;
        if key.get_value::<u32, _>("ProxyEnable").ok()? != 1 {
            return None;
        }
        let raw: String = key.get_value("ProxyServer").ok()?;
        let value = if raw.contains('=') {
            ["https", "http"].iter().find_map(|scheme| {
                raw.split(';')
                    .filter_map(|part| part.trim().split_once('='))
                    .find(|(k, _)| k.eq_ignore_ascii_case(scheme))
                    .map(|(_, v)| v)
            })?
        } else {
            raw.trim()
        };
        let url = if value.contains("://") {
            value.to_owned()
        } else {
            format!("http://{value}")
        };
        let parsed = url::Url::parse(&url).ok()?;
        (parsed.host().is_some() && matches!(parsed.scheme(), "http" | "https")).then_some(url)
    }
    #[cfg(any(not(windows), test))]
    None
}

fn proxied_command(path: &Path) -> Command {
    let mut cmd = command(path);
    if let Some(value) = proxy() {
        cmd.env("HTTPS_PROXY", &value)
            .env("HTTP_PROXY", value)
            .env("NO_PROXY", "127.0.0.1,localhost,::1");
    }
    cmd
}

fn exe(name: &str) -> String {
    format!("{name}{}", env::consts::EXE_SUFFIX)
}

fn lookup(name: &str) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        for k in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(p) = env::var_os(k) {
                dirs.push(PathBuf::from(p).join(name));
            }
        }
        if let Some(p) = env::var_os("SystemRoot") {
            dirs.push(PathBuf::from(p).join("System32/OpenSSH"));
        }
        if let Some(p) = env::var_os("LOCALAPPDATA") {
            dirs.push(PathBuf::from(p).join("Microsoft/WinGet/Links"));
        }
    } else {
        dirs.extend(["/usr/bin", "/usr/local/bin", "/usr/sbin", "/bin"].map(PathBuf::from));
    }
    dirs.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));
    let file = exe(name);
    dirs.into_iter()
        .filter(|d| d.is_absolute())
        .map(|d| d.join(&file))
        .find(|p| p.is_file())
}

fn system_cf() -> Option<PathBuf> {
    if cfg!(test) {
        return None;
    }
    env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(|h| PathBuf::from(h).join(".cloudflared"))
}

impl Core {
    fn update(&self, mode: &str, status: &str, url: &str, error: &str) {
        let mut s = self.state.lock().unwrap();
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        s["mode"] = json!(mode);
        s["status"] = json!(status);
        s["readiness"] = Value::Null;
        s["routeOrigin"] = json!(url);
        s["dynamicUrl"] = json!(url);
        s["quickUrl"] = json!(if mode == "quick" { url } else { "" });
        s["error"] = json!(error);
    }

    fn detect(&self, tool: &str, configured: &str) -> Option<PathBuf> {
        let managed = self.dir.join("bin").join(exe(tool));
        let found =
            if tool == CF && Path::new(configured).is_absolute() && Path::new(configured).is_file()
            {
                Some(PathBuf::from(configured))
            } else if managed.metadata().is_ok_and(|m| {
                m.is_file()
                    && m.len()
                        >= if tool == CF {
                            20 * 1024 * 1024
                        } else {
                            1_000_000
                        }
            }) {
                Some(managed)
            } else {
                lookup(tool)
            };
        let (installed, path) = if tool == CF {
            ("binaryInstalled", "binaryPath")
        } else {
            ("ngrokInstalled", "ngrokPath")
        };
        let mut s = self.state.lock().unwrap();
        s[installed] = json!(found.is_some());
        s[path] = json!(found.as_deref().unwrap_or(Path::new(tool)));
        found
    }

    fn private_cf(&self) -> PathBuf {
        self.dir.join("cf-home/.cloudflared")
    }
    fn cf_file(&self, file: &str) -> Option<PathBuf> {
        std::iter::once(self.private_cf())
            .chain(system_cf())
            .map(|d| d.join(file))
            .find(|p| p.metadata().is_ok_and(|m| m.is_file() && m.len() > 64))
    }
    fn cert(&self) -> Option<PathBuf> {
        self.cf_file("cert.pem")
    }
    fn login_status(&self, state: &str, url: &str, error: &str) {
        let mut s = self.state.lock().unwrap();
        s["loginState"] = json!(state);
        s["authenticated"] = json!(state == "authenticated");
        s["loginUrl"] = json!(url);
        s["loginError"] = json!(error);
    }
}

// Use only the vendors' own metadata and binaries. A missing digest, a
// redirect off the distribution infrastructure or a format change fails closed.
fn http() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .https_only(true)
        .user_agent("PC-MCP/1")
        .connect_timeout(SEC(12))
        .read_timeout(SEC(20))
        .timeout(SEC(180))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() < 5
                && matches!(
                    attempt.url().host_str(),
                    Some(
                        "github.com"
                            | "objects.githubusercontent.com"
                            | "release-assets.githubusercontent.com"
                            | "bin.ngrok.com"
                            | "ngrok.com"
                    )
                )
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()?)
}

async fn body(
    mut res: reqwest::Response,
    limit: usize,
    mut progress: impl FnMut(u64),
) -> Result<Vec<u8>> {
    ensure!(res.status().is_success(), "下载失败：HTTP {}", res.status());
    let total = res.content_length().unwrap_or(0);
    ensure!(total <= limit as u64, "响应过大");
    let mut bytes = Vec::with_capacity(total as usize);
    let mut pct = 0;
    while let Some(chunk) = res.chunk().await? {
        ensure!(bytes.len() + chunk.len() <= limit, "响应过大");
        bytes.extend_from_slice(&chunk);
        let next = (bytes.len() as u64 * 100 / total.max(1)).min(99);
        if total != 0 && next > pct {
            pct = next;
            progress(pct);
        }
    }
    Ok(bytes)
}

fn ngrok_release(html: &str, platform: &str) -> Result<(String, String)> {
    let re = Regex::new(&format!(
        r#"(https://bin\.ngrok\.com/a/[\w-]+/ngrok-v3-[\d.]+-{}\.zip)"#,
        regex::escape(platform)
    ))?;
    let url = re.find(html).context("未找到当前平台的 ngrok 稳定版")?;
    let row = html[url.end()..]
        .split("https://bin.ngrok.com/")
        .next()
        .unwrap_or("");
    let digest = Regex::new(r#"value=["']([a-fA-F0-9]{64})["']"#)?
        .captures(row)
        .context("ngrok 官方校验值缺失")?;
    Ok((url.as_str().to_string(), digest[1].to_string()))
}

async fn release(client: &reqwest::Client, tool: &str) -> Result<(String, String)> {
    let arch = match env::consts::ARCH {
        "aarch64" if cfg!(windows) && tool == CF => "amd64",
        "aarch64" => "arm64",
        "x86_64" => "amd64",
        "x86" => "386",
        "arm" => "arm",
        _ => bail!("请手动安装当前架构的 {tool}"),
    };
    let platform = format!("{}-{arch}", env::consts::OS);
    if tool == NG {
        let mut response = client
            .get("https://ngrok.com/download/archive/ngrok/ngrok-v3/stable/ngrok_archive")
            .send()
            .await?
            .error_for_status()?;
        // Only read enough of the (potentially very long) archive for the latest release.
        let mut bytes = Vec::new();
        while bytes.len() < 512 * 1024
            && let Some(chunk) = response.chunk().await?
        {
            bytes.extend_from_slice(&chunk);
        }
        return ngrok_release(&String::from_utf8_lossy(&bytes), &platform);
    }
    let response = client
        .get("https://api.github.com/repos/cloudflare/cloudflared/releases/latest")
        .send()
        .await?;
    let release: Value = serde_json::from_slice(&body(response, 2 * 1024 * 1024, |_| {}).await?)?;
    let file = exe(&format!("cloudflared-{platform}"));
    let asset = release["assets"]
        .as_array()
        .and_then(|a| a.iter().find(|a| a["name"] == file))
        .context("未找到 cloudflared 正式版")?;
    let url = text(asset, "browser_download_url");
    ensure!(
        url.starts_with("https://github.com/cloudflare/cloudflared/releases/download/")
            && url.ends_with(&format!("/{file}")),
        "cloudflared 来源异常"
    );
    let digest = text(asset, "digest")
        .strip_prefix("sha256:")
        .context("cloudflared 官方校验值缺失")?;
    Ok((url.into(), digest.into()))
}

fn verified_file(dir: &Path, tool: &str, bytes: Vec<u8>, digest: &str) -> Result<NamedTempFile> {
    ensure!(
        format!("{:x}", Sha256::digest(&bytes)).eq_ignore_ascii_case(digest),
        "{tool} SHA-256 校验失败"
    );
    let content = if tool == NG {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
        let file = zip.by_name(&exe(NG))?;
        ensure!(
            file.is_file() && file.size() <= LIMIT as u64,
            "ngrok 压缩包无效"
        );
        let mut data = Vec::new();
        file.take(LIMIT as u64 + 1).read_to_end(&mut data)?;
        data
    } else {
        bytes
    };
    let magic: &[u8] = if cfg!(windows) { b"MZ" } else { b"\x7fELF" };
    let min = if tool == NG {
        1_000_000
    } else {
        20 * 1024 * 1024
    };
    ensure!(
        (min..=LIMIT).contains(&content.len()) && content.starts_with(magic),
        "{tool} 可执行文件无效"
    );
    fs::create_dir_all(dir)?;
    let mut tmp = NamedTempFile::new_in(dir)?;
    tmp.write_all(&content)?;
    tmp.as_file().sync_all()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o700))?;
    }
    Ok(tmp)
}

struct Progress<'a>(&'a Core, &'static str, &'static str);
impl Drop for Progress<'_> {
    fn drop(&mut self) {
        let mut s = self.0.state.lock().unwrap();
        s[self.1] = json!(false);
        s[self.2] = json!(0);
    }
}

impl Core {
    async fn prepare(&self, tool: &'static str, configured: &str) -> Result<PathBuf> {
        let _gate = self.downloads.lock().await;
        if let Some(path) = self.detect(tool, configured) {
            return Ok(path);
        }
        let progress = if tool == NG {
            Progress(self, "installingNgrok", "ngrokInstallProgress")
        } else {
            Progress(self, "installing", "installProgress")
        };
        self.state.lock().unwrap()[progress.1] = json!(true);
        let client = http()?;
        let (url, digest) = release(&client, tool).await?;
        let response = client.get(&url).send().await.map_err(|e| e.without_url())?;
        let bytes = body(response, LIMIT, |pct| {
            self.state.lock().unwrap()[progress.2] = json!(pct)
        })
        .await?;
        let dir = self.dir.join("bin");
        let file = tokio::task::spawn_blocking(move || verified_file(&dir, tool, bytes, &digest))
            .await??;
        // Cancellation while hashing cannot publish a partial or stale executable.
        file.persist(self.dir.join("bin").join(exe(tool)))?;
        self.detect(tool, configured)
            .context("组件安装后未找到，请检查安装目录")
    }
}

fn hostname(input: &str) -> Result<String> {
    let raw = input.trim().to_ascii_lowercase();
    let host = raw
        .strip_prefix("https://")
        .or_else(|| raw.strip_prefix("http://"))
        .unwrap_or(&raw)
        .split('/')
        .next()
        .unwrap_or("")
        .trim_end_matches('.');
    ensure!(
        host.contains('.')
            && host.len() <= 253
            && host.split('.').all(|part| {
                (1..=63).contains(&part.len())
                    && !part.starts_with('-')
                    && !part.ends_with('-')
                    && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            }),
        "请填写完整域名，如 pc.example.com。"
    );
    Ok(host.into())
}

fn named_input(payload: &Value) -> Result<(String, String)> {
    let host = hostname(text(payload, "hostname"))?;
    let mut name = text(payload, "tunnelName").to_owned();
    if name.is_empty() {
        let slug = Regex::new(r"[^a-z0-9]+")?.replace_all(&host, "-");
        name = format!("pcmcp-{}", &slug[..slug.len().min(46)]);
    }
    ensure!(
        (2..=64).contains(&name.len())
            && !name.starts_with('-')
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)),
        "隧道名称需为 2–64 位字母、数字、下划线或连字符。"
    );
    Ok((host, name))
}

fn isolated(dir: &Path, data: &[u8]) -> Result<NamedTempFile> {
    fs::create_dir_all(dir)?;
    let mut f = NamedTempFile::new_in(dir)?;
    f.write_all(data)?;
    Ok(f)
}

fn set_home(cmd: &mut Command, dir: &Path) {
    cmd.env("HOME", dir)
        .env("USERPROFILE", dir)
        .env_remove("HOMEDRIVE")
        .env_remove("HOMEPATH");
}

// Read both pipes to EOF so that the last error before exit isn't lost.
// A callback returns true once the startup timeout no longer applies.
async fn stream(
    mut cmd: Command,
    login: bool,
    mut on_line: impl FnMut(&str) -> Result<bool>,
) -> Result<()> {
    // Do not put the user's login browser in the tunnel's process tree.
    let (mut child, tree) = if login {
        (cmd.spawn().context("无法启动登录组件")?, None)
    } else {
        #[cfg(target_os = "linux")]
        {
            let parent = std::process::id() as libc::pid_t;
            // SAFETY: only async-signal-safe syscalls between fork and exec.
            unsafe {
                cmd.pre_exec(move || {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::getppid() != parent {
                        return Err(std::io::Error::from_raw_os_error(libc::ESRCH));
                    }
                    Ok(())
                });
            }
        }
        let (child, guard): (_, crate::jobs::ProcessTree) =
            crate::jobs::spawn_tree(cmd).context("无法启动穿透组件")?;
        (child, Some(guard))
    };
    let mut out = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut err = BufReader::new(child.stderr.take().unwrap()).lines();
    let (mut stdout, mut stderr, mut ready) = (true, true, false);
    let deadline = sleep(SEC(if login { 300 } else { 20 }));
    tokio::pin!(deadline);
    while stdout || stderr {
        let (line, open) = tokio::select! {
            line = out.next_line(), if stdout => (line?, &mut stdout),
            line = err.next_line(), if stderr => (line?, &mut stderr),
            _ = &mut deadline, if !ready => bail!("组件连接超时，请检查网络或代理设置。"),
        };
        match line {
            Some(line) => ready |= on_line(line.trim())?,
            None => *open = false,
        }
    }
    let status = timeout(SEC(2), child.wait()).await??;
    drop(tree);
    ensure!(status.success(), "组件已退出 ({status})");
    Ok(())
}

static LOGIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"https://dash\.cloudflare\.com/argotunnel\?[^\s"'<>\x1b]+"#).unwrap()
});
static ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b").unwrap());

impl Core {
    async fn login(&self, bin: &Path, notify: &mut Option<oneshot::Sender<()>>) -> Result<()> {
        // Fresh HOME even on forced login: never delete a user's existing cert.
        fs::create_dir_all(&self.dir)?;
        let home = tempfile::tempdir_in(&self.dir)?;
        let mut cmd = proxied_command(bin);
        set_home(&mut cmd, home.path());
        cmd.args(["tunnel", "login"]).env("BROWSER", "echo");
        stream(cmd, true, |line| {
            if let Some(url) = LOGIN.find(line)
                && let Some(sender) = notify.take()
            {
                self.login_status("waiting", url.as_str(), "");
                let _ = sender.send(());
            }
            Ok(false)
        })
        .await
        .context("Cloudflare 登录授权失败或超时，请重新获取授权地址。")?;
        let cert = fs::read(home.path().join(".cloudflared/cert.pem"))
            .context("未找到新的 Cloudflare 登录证书。")?;
        ensure!(cert.len() > 64, "登录证书无效");
        let dir = self.private_cf();
        isolated(&dir, &cert)?.persist(dir.join("cert.pem"))?;
        Ok(())
    }

    fn cloud(&self, bin: &Path, config: &Path) -> Command {
        let mut cmd = proxied_command(bin);
        if let Some(cert) = self.cert() {
            if cert.starts_with(self.private_cf()) {
                set_home(&mut cmd, &self.dir.join("cf-home"));
            }
            cmd.env("TUNNEL_ORIGIN_CERT", cert);
        }
        cmd.args(["tunnel", "--config"]).arg(config);
        cmd
    }

    async fn setup_named(
        &self,
        bin: &Path,
        host: &str,
        name: &str,
        overwrite: bool,
    ) -> Result<Value> {
        let config = isolated(&self.dir, b"{}\n")?;
        let invoke = async |args: &[&str]| -> Result<std::process::Output> {
            Ok(
                timeout(SEC(30), self.cloud(bin, config.path()).args(args).output())
                    .await
                    .context("Cloudflare 操作超时")??,
            )
        };
        let created = invoke(&["create", name]).await?;
        let msg = format!(
            "{}\n{}",
            String::from_utf8_lossy(&created.stdout),
            String::from_utf8_lossy(&created.stderr)
        );
        let mut id = String::new();
        if created.status.success() {
            if let Some(m) = ID.find(&msg) {
                id = m.as_str().to_owned();
            }
        } else {
            ensure!(
                msg.to_lowercase().contains("already exists"),
                "创建隧道失败，请检查 Cloudflare 登录凭据及权限。"
            );
        }
        if id.is_empty() {
            let out = invoke(&["list", "--output", "json"]).await?;
            ensure!(out.status.success(), "获取 Cloudflare 隧道列表失败");
            let items: Vec<Value> = serde_json::from_slice(&out.stdout)?;
            let found = items
                .iter()
                .find(|v| v["name"] == name && v["deleted_at"].is_null())
                .context("未找到同名的有效隧道")?;
            id = Uuid::parse_str(text(found, "id"))?.to_string();
        }
        let mut token = String::new();
        if self.cf_file(&format!("{id}.json")).is_none() {
            let out = invoke(&["token", &id]).await?;
            token = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            ensure!(
                out.status.success() && !token.is_empty() && !token.contains(char::is_whitespace),
                "获取隧道 Token 失败"
            );
        }
        let mut args = vec!["route", "dns"];
        if overwrite {
            args.push("--overwrite-dns");
        }
        args.extend([id.as_str(), host]);
        ensure!(
            invoke(&args).await?.status.success(),
            "域名绑定失败，请检查域名所属区域、权限及已有 DNS 记录。"
        );
        Ok(
            json!({"tunnelRef":id,"tunnelToken":token,"tunnelName":name,"publicUrl":format!("https://{host}"),"hostname":host}),
        )
    }
}

struct Quick {
    issued: Instant,
    id: String,
    url: String,
    cred: NamedTempFile,
}

fn quick_reply(dir: &Path, status: u16, bytes: &[u8]) -> Result<Quick> {
    ensure!(
        status != 429 && !bytes.starts_with(b"error code: 1015"),
        "Cloudflare 临时隧道限流 (Error 1015)"
    );
    ensure!(
        (200..300).contains(&status),
        "临时隧道申请失败 (HTTP {status})"
    );
    let obj: Value = serde_json::from_slice(bytes)?;
    let data = &obj["result"];
    let id = Uuid::parse_str(text(data, "id"))?.to_string();
    let host = hostname(text(data, "hostname"))?;
    ensure!(
        obj["success"] == true
            && host.ends_with(".trycloudflare.com")
            && host != "api.trycloudflare.com"
            && !text(data, "secret").is_empty()
            && !text(data, "account_tag").is_empty(),
        "Cloudflare 返回的临时隧道凭据无效"
    );
    let creds = json!({"TunnelID":id,"TunnelName":text(data,"name"), "TunnelSecret":data["secret"], "AccountTag":data["account_tag"]});
    Ok(Quick {
        issued: Instant::now(),
        id,
        url: format!("https://{host}"),
        cred: isolated(dir, &serde_json::to_vec(&creds)?)?,
    })
}

async fn allocate(dir: &Path, direct: bool) -> Result<Quick> {
    let mut client = reqwest::Client::builder()
        .timeout(SEC(7))
        .redirect(reqwest::redirect::Policy::none());
    if direct {
        client = client.no_proxy();
    }
    let res = client
        .build()?
        .post("https://api.trycloudflare.com/tunnel")
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("User-Agent", "PC-MCP/1")
        .send()
        .await?;
    let status = res.status().as_u16();
    if !res.status().is_success() {
        return quick_reply(dir, status, &[]);
    }
    quick_reply(dir, status, &body(res, 65536, |_| {}).await?)
}

fn ts_status(bin: Option<&Path>, data: &Value) -> Value {
    let name = hostname(text(&data["Self"], "DNSName")).unwrap_or_default();
    let running = bin.is_some() && data["BackendState"] == "Running" && !name.is_empty();
    let url = if running {
        format!("https://{name}")
    } else {
        String::new()
    };
    json!({"installed":bin.is_some(),"path":bin,"running":running,"dnsName":name,"backendState":text(data,"BackendState"),"url":url})
}

static ANSI: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[[0-9;]*[a-zA-Z]").unwrap());
static WEB: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"https://[^\s\x1b"'<>|]+"#).unwrap());
static NG_HOST: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.ngrok(?:-free)?\.(app|dev|io|pizza)$").unwrap());
static NG_ERROR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"ERR_NGROK_\d+").unwrap());

// Only trust origins belonging to this provider (or the user-selected domain).
// In particular, API, dashboard and documentation links are not endpoints.
fn ready_url(provider: &str, expected: &str, line: &str) -> Option<String> {
    if provider == CF {
        let lower = line.to_ascii_lowercase();
        return (lower.contains("registered tunnel connection")
            || (lower.contains("connection ") && lower.contains(" registered")))
        .then(|| expected.to_owned());
    }
    let log = serde_json::from_str::<Value>(line).ok();
    let source = if provider == NG
        && let Some(v) = &log
    {
        if matches!(text(v, "lvl"), "eror" | "crit" | "error") {
            return None;
        }
        text(v, "url")
    } else {
        line
    };
    WEB.find_iter(source).find_map(|m| {
        let url = url::Url::parse(m.as_str()).ok()?;
        let host = url.domain()?;
        if url.path() != "/"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || url.port().is_some()
        {
            return None;
        }
        let origin = format!("https://{host}");
        let allowed = match provider {
            NG => {
                if expected.is_empty() {
                    NG_HOST.is_match(host)
                } else {
                    host == expected
                }
            }
            TS => origin == expected,
            "pinggy" => [".pinggy-free.link", ".pinggy.link", ".free.pinggy.net"]
                .iter()
                .any(|s| host.ends_with(s)),
            _ => false,
        };
        allowed.then_some(origin)
    })
}

fn diagnostic(line: &str) -> Option<String> {
    // Never echo raw provider logs (which can include tokens) into the status API.
    let lower = line.to_ascii_lowercase();
    if let Some(code) = NG_ERROR.find(line) {
        return Some(format!("ngrok 连接失败 ({})", code.as_str()));
    }
    if lower.contains("error code: 1015") {
        return Some("Cloudflare 限流 (Error 1015)".into());
    }
    if [
        "unauthorized",
        "authentication failed",
        "invalid tunnel token",
        "tunnel credentials file",
        "cannot determine default origin certificate",
        "tunnel not found",
    ]
    .iter()
    .any(|k| lower.contains(k))
    {
        return Some("隧道凭据无效，请检查名称、Token 或登录证书。".into());
    }
    if lower.contains("host key verification failed") {
        return Some("Pinggy 主机密钥验证失败。".into());
    }
    if lower.contains("unknown flag") {
        return Some("组件版本不兼容，请更新。".into());
    }
    None
}

fn fatal(message: &str) -> bool {
    [
        "凭据无效",
        "ERR_NGROK_105",
        "ERR_NGROK_106",
        "ERR_NGROK_107",
        "版本不兼容",
        "启用 Funnel",
        "主机密钥验证失败",
    ]
    .iter()
    .any(|s| message.contains(s))
}

impl Core {
    async fn tailscale(&self) -> Result<(PathBuf, String)> {
        let bin = lookup(TS);
        let mut data = Value::Null;
        if let Some(path) = &bin
            && let Ok(Ok(out)) =
                timeout(SEC(4), command(path).args(["status", "--json"]).output()).await
            && out.status.success()
        {
            data = serde_json::from_slice(&out.stdout).unwrap_or_default();
        }
        let status = ts_status(bin.as_deref(), &data);
        let url = text(&status, "url").to_owned();
        self.state.lock().unwrap()["tailscale"] = status;
        let path = bin.context("请先手动安装并登录 Tailscale 客户端。")?;
        ensure!(!url.is_empty(), "请先登录 Tailscale 并启用 MagicDNS。");
        Ok((path, url))
    }

    async fn monitor(
        &self,
        cmd: Command,
        cfg: &Config,
        provider: &str,
        expected: &str,
        running: &mut bool,
    ) -> Result<()> {
        let mut reason = None;
        // Keep draining logs during propagation. If the child exits or is
        // cancelled, a pending check is dropped before another can start.
        let (tx, rx) = oneshot::channel();
        let mut announced = Some(tx);
        let process = stream(cmd, false, |raw| {
            let line = ANSI.replace_all(raw, "");
            if provider == TS
                && let Some(url) = WEB
                    .find_iter(&line)
                    .find(|u| u.as_str().starts_with("https://login.tailscale.com/"))
            {
                bail!("请在浏览器中启用 Funnel：{}", url.as_str());
            }
            if let Some(msg) = diagnostic(&line) {
                // cloudflared can warn that cert.pem is missing even for a
                // perfectly valid token/credentials-file connection.
                if fatal(&msg) && provider != CF {
                    bail!("{msg}");
                }
                reason = Some(msg);
            } else if !*running && let Some(url) = ready_url(provider, expected, &line) {
                if let Some(tx) = announced.take() {
                    let _ = tx.send(url);
                }
                *running = true;
                reason = None;
            }
            Ok(*running)
        });
        let result = tokio::select! {
            biased;
            result=process=>result,
            _=async {
                if let Ok(url)=rx.await{self.watch_route(&cfg.mode,&url).await;}
                std::future::pending::<()>().await;
            }=>unreachable!(),
        };
        if let Some(error) = reason {
            bail!("{error}");
        }
        result?;
        bail!("{provider} 已断开连接")
    }

    async fn pinggy(&self, cfg: &Config, running: &mut bool) -> Result<()> {
        let ssh = lookup("ssh").context("未找到 OpenSSH 客户端")?;
        let keygen = lookup("ssh-keygen").context("未找到 ssh-keygen")?;
        let dir = self.dir.join("ssh");
        fs::create_dir_all(&dir)?;
        let tmp = tempfile::tempdir_in(&dir)?;
        let key = tmp.path().join("quick");
        let out = timeout(
            SEC(8),
            command(&keygen)
                .args(["-q", "-t", "ed25519", "-N", "", "-f"])
                .arg(&key)
                .output(),
        )
        .await??;
        ensure!(out.status.success(), "无法生成临时 SSH 密钥");
        let mut cmd = command(&ssh);
        cmd.current_dir(&dir)
            .args(["-F", "none", "-T", "-p", "443", "-i"])
            .arg(&key)
            .args([
                "-o",
                "IdentityAgent=none",
                "-o",
                "IdentitiesOnly=yes",
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=accept-new",
                "-o",
                "UserKnownHostsFile=pinggy_known_hosts",
                "-o",
                "ServerAliveInterval=20",
                "-o",
                "ServerAliveCountMax=3",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "ExitOnForwardFailure=yes",
                "-R",
            ])
            .arg(format!("0:127.0.0.1:{}", cfg.port))
            .arg("nokey@free.pinggy.io");
        self.monitor(cmd, cfg, "pinggy", "", running).await
    }

    async fn connect(
        &self,
        cfg: &Config,
        quick: &mut Option<Quick>,
        running: &mut bool,
        direct: bool,
    ) -> Result<()> {
        let origin = format!("http://127.0.0.1:{}", cfg.port);
        match cfg.mode.as_str() {
            TS => {
                let (path, url) = self.tailscale().await?;
                let mut cmd = command(&path);
                // A foreground session lives only as long as the CLI connection.
                // Never persist --bg or reset other applications' Serve/Funnel routes.
                cmd.args(["funnel", "--https=443", &origin]);
                self.monitor(cmd, cfg, TS, &url, running).await
            }
            NG => {
                let path = self.prepare(NG, "").await?;
                let config = isolated(&self.dir, b"version: \"2\"\nweb_addr: false\n")?;
                let mut cmd = proxied_command(&path);
                cmd.env("NGROK_AUTHTOKEN", &cfg.token)
                    .args(["http", &origin, "--config"])
                    .arg(config.path())
                    .args(["--log", "stdout", "--log-format", "json"]);
                if !cfg.domain.is_empty() {
                    cmd.arg("--url").arg(format!("https://{}", cfg.domain));
                }
                self.monitor(cmd, cfg, NG, &cfg.domain, running).await
            }
            _ => {
                let path = self.prepare(CF, &cfg.bin).await?;
                let config = isolated(&self.dir, b"{}\n")?;
                let mut cmd = self.cloud(&path, config.path());
                cmd.env("TUNNEL_NO_PRECHECKS", "true").args([
                    "--no-autoupdate",
                    "--edge-ip-version",
                    "4",
                    "--protocol",
                    "http2",
                ]);
                if direct {
                    for var in PROXIES {
                        cmd.env_remove(var);
                    }
                }
                let expected = if cfg.mode == "quick" {
                    if quick
                        .as_ref()
                        .is_none_or(|q| q.issued.elapsed() >= SEC(6 * 3600))
                    {
                        *quick = Some(allocate(&self.dir, direct).await?);
                    }
                    let session = quick.as_ref().unwrap();
                    cmd.arg("--credentials-file")
                        .arg(session.cred.path())
                        .args(["run", "--url", &origin, &session.id]);
                    &session.url
                } else {
                    if cfg.token.is_empty() {
                        if let Some(cred) = self.cf_file(&format!("{}.json", cfg.name)) {
                            cmd.arg("--credentials-file").arg(cred);
                        }
                        cmd.args(["run", "--url", &origin, &cfg.name]);
                    } else {
                        cmd.env("TUNNEL_TOKEN", &cfg.token)
                            .args(["run", "--url", &origin]);
                    }
                    &cfg.domain
                };
                self.monitor(cmd, cfg, CF, expected, running).await
            }
        }
    }

    async fn supervise(&self, cfg: &Config) {
        let mode = &cfg.mode;
        if !(1024..=65535).contains(&cfg.port) {
            self.update(mode, "error", "", "穿透端口无效。");
            return;
        }
        if mode == "custom" {
            self.watch_route(mode, &cfg.domain).await;
            return;
        }
        if mode == "named"
            && cfg.token.is_empty()
            && (cfg.name.is_empty()
                || cfg.name.starts_with('-')
                || !cfg
                    .name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)))
        {
            self.update(
                mode,
                "error",
                "",
                "请先绑定域名或填写有效的隧道名称或 Token。",
            );
            return;
        }
        if mode == NG
            && (cfg.token.is_empty()
                || !cfg.domain.is_empty()
                    && hostname(&cfg.domain).as_ref().ok() != Some(&cfg.domain))
        {
            self.update(
                mode,
                "error",
                "",
                "请先填写有效的 ngrok Authtoken 和域名（选填）。",
            );
            return;
        }
        let mut quick = None;
        let mut attempt = 0;
        let mut direct = true;
        loop {
            self.update(mode, "starting", "", "");
            let mut running = false;
            let mut error = match self.connect(cfg, &mut quick, &mut running, direct).await {
                Err(e) => e.to_string(),
                Ok(()) => "穿透连接已断开".to_owned(),
            };
            if !running
                && matches!(mode.as_str(), "quick" | "named")
                && !fatal(&error)
                && direct
                && proxy().is_some()
            {
                direct = false;
                continue;
            }
            if !running {
                direct = true;
            }
            if mode == "quick" && !running {
                if error.contains("凭据无效") {
                    quick = None;
                }
                if let Err(e) = self.pinggy(cfg, &mut running).await {
                    error = if running {
                        e.to_string()
                    } else {
                        format!("{error}；Pinggy 备用连接失败：{e}")
                    };
                }
            }
            if !running && fatal(&error) && !(mode == "quick" && error.contains("凭据无效")) {
                self.update(mode, "error", "", &error);
                return;
            }
            if running {
                attempt = 0;
            }
            let delay = if error.contains("1015") {
                45
            } else {
                [2, 5, 12, 25][attempt]
            };
            self.update(
                mode,
                "error",
                "",
                &format!("{error}（{delay} 秒后自动重连）"),
            );
            attempt = (attempt + 1).min(3);
            sleep(SEC(delay)).await;
        }
    }
}

const PROXIES: [&str; 6] = [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_logs_only_accept_expected_https_origins() {
        let url = "https://a-b.trycloudflare.com";
        assert_eq!(
            ready_url(CF, url, "INF Registered tunnel connection connIndex=0").as_deref(),
            Some(url)
        );
        assert_eq!(
            ready_url(CF, url, "ERR https://api.trycloudflare.com/tunnel"),
            None
        );
        assert_eq!(ready_url("pinggy", "", "https://dashboard.pinggy.io"), None);
        assert_eq!(
            ready_url("pinggy", "", "https://p.run.pinggy-free.link/").as_deref(),
            Some("https://p.run.pinggy-free.link")
        );
        assert_eq!(
            ready_url("pinggy", "", "https://foo.pinggy.link.attacker.org"),
            None
        );
        assert_eq!(
            ready_url(NG, "", r#"{"url":"https://ok.ngrok-free.app/"}"#).as_deref(),
            Some("https://ok.ngrok-free.app")
        );
        assert_eq!(
            ready_url(
                NG,
                "",
                r#"{"lvl":"eror","url":"https://ok.ngrok-free.app"}"#
            ),
            None
        );
        assert_eq!(
            ready_url(
                NG,
                "custom.example.org",
                r#"{"url":"https://foo.ngrok.dev"}"#
            ),
            None
        );
        let err = diagnostic("authentication failed: sensitive-value ERR_NGROK_105").unwrap();
        assert!(fatal(&err) && !err.contains("sensitive-value"));
        let ts = ts_status(
            Some(Path::new("mock")),
            &json!({"BackendState":"Running", "Self":{"DNSName":"pc.site.ts.net."}}),
        );
        assert_eq!(ts["url"], "https://pc.site.ts.net");
        assert_eq!(
            ready_url(TS, text(&ts, "url"), "https://pc.site.ts.net/").as_deref(),
            Some(text(&ts, "url"))
        );
    }

    #[test]
    fn quick_session_owns_its_mock_credentials() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let data = json!({"success":true,"result":{
            "id":"99990000-aaaa-bbbb-cccc-111122223333", "name":"test", "secret":"bW9jaw==",
            "hostname":"fixture-1.trycloudflare.com", "account_tag":"mock"
        }});
        let session = quick_reply(dir.path(), 200, &serde_json::to_vec(&data)?)?;
        let path = session.cred.path().to_owned();
        let creds: Value = serde_json::from_slice(&fs::read(&path)?)?;
        assert_eq!(creds["TunnelID"], session.id);
        assert_eq!(session.url, "https://fixture-1.trycloudflare.com");
        drop(session);
        assert!(!path.exists());
        assert!(
            quick_reply(dir.path(), 429, b"")
                .err()
                .unwrap()
                .to_string()
                .contains("1015")
        );
        Ok(())
    }

    #[test]
    fn binding_and_release_inputs_are_checked_before_use() -> Result<()> {
        let (host, name) = named_input(&json!({"hostname":"https://Pc.Example.Org/mcp"}))?;
        assert_eq!(host, "pc.example.org");
        assert_eq!(name, "pcmcp-pc-example-org");
        assert!(named_input(&json!({"hostname":"foo.example.org","tunnelName":"--help"})).is_err());
        assert!(named_input(&json!({"hostname":"https://a@b.example.org"})).is_err());
        assert!(LOGIN.is_match("https://dash.cloudflare.com/argotunnel?callback=mock"));
        assert!(!LOGIN.is_match("https://dash.cloudflare.com.invalid/argotunnel?callback=mock"));
        let url = "https://bin.ngrok.com/a/mock/ngrok-v3-3.1.2-linux-amd64.zip";
        let digest = "a".repeat(64);
        let page = format!(r#"<a href="{url}"></a><input value="{digest}">"#);
        assert_eq!(
            ngrok_release(&page, "linux-amd64")?,
            (url.to_owned(), digest.clone())
        );
        assert!(
            ngrok_release(
                &page.replace("bin.ngrok.com", "mirror.invalid"),
                "linux-amd64"
            )
            .is_err()
        );
        let dir = tempfile::tempdir()?;
        assert!(verified_file(dir.path(), NG, vec![0; 16], &digest).is_err());
        assert_eq!(fs::read_dir(dir.path())?.count(), 0);
        Ok(())
    }

    #[tokio::test]
    async fn stop_and_reconfigure_cancel_pending_start_without_external_io() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let tunnels = Tunnels::new(dir.path());
        let settings = json!({"enabled":true,"tunnelMode":"quick","port":17880});
        // Hold preparation before discovery/HTTP. No external process or network.
        let blocked = tunnels.core.downloads.lock().await;
        for off in [
            json!({"enabled":false,"tunnelMode":"quick"}),
            json!({"enabled":true,"tunnelMode":"custom"}),
            json!({"enabled":true,"tunnelMode":"none"}),
        ] {
            tunnels.sync(&settings, false).await?;
            tokio::task::yield_now().await;
            assert_eq!(tunnels.snapshot()["status"], "starting");
            tunnels.sync(&settings, true).await?;
            tunnels.sync(&off, false).await?;
            assert_eq!(tunnels.snapshot()["mode"], "none");
            assert_eq!(tunnels.snapshot()["dynamicUrl"], "");
        }
        tunnels.sync(&settings, true).await?;
        tunnels.stop().await;
        drop(blocked);
        tokio::task::yield_now().await;
        assert_eq!(tunnels.snapshot()["status"], "stopped");
        assert!(tunnels.run.lock().await.1.0.is_none());
        Ok(())
    }
}
