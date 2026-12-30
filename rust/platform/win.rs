use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    ffi::{CStr, CString, OsStr, c_char},
    os::windows::ffi::OsStrExt,
    process::Stdio,
    sync::OnceLock,
};
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};
use windows_sys::Win32::{
    Foundation::INVALID_HANDLE_VALUE,
    Storage::FileSystem::WriteFile,
    System::Console::{ATTACH_PARENT_PROCESS, AttachConsole, GetStdHandle, STD_OUTPUT_HANDLE},
    UI::{
        Shell::ShellExecuteW,
        WindowsAndMessaging::{FindWindowW, PostMessageW, SW_SHOWNORMAL, WM_APP},
    },
};

unsafe extern "C" {
    fn pcmcp_tray() -> i32;
    fn pcmcp_capture(argc: i32, argv: *const *const c_char) -> i32;
    fn pcmcp_display(argc: i32, argv: *const *const u16, dir: *const u16) -> i32;
    fn pcmcp_driver_staged() -> i32;
    fn pcmcp_check_display_folder(path: *const u16) -> i32;
    fn pcmcp_automation() -> i32;
    fn pcmcp_desktop_worker() -> i32;
    fn pcmcp_virtual_check() -> i32;
}
static TRAY: OnceLock<(std::sync::Weak<App>, tokio::runtime::Handle)> = OnceLock::new();

fn wide(v: impl AsRef<OsStr>) -> Vec<u16> {
    v.as_ref().encode_wide().chain([0]).collect()
}

fn driver_directory(temp: &Path, fallback: Option<&Path>) -> std::io::Result<tempfile::TempDir> {
    let create = |root: &Path| {
        tempfile::Builder::new()
            .prefix("PC-MCP-VDD-")
            .tempdir_in(root)
    };
    match create(temp) {
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::NotFound
            ) =>
        {
            // Use only an existing application profile. No ACL changes and
            // no retries after a trust check fails.
            match fallback.filter(|p| *p != temp && p.is_dir()) {
                Some(profile) => create(profile),
                None => Err(e),
            }
        }
        result => result,
    }
}

fn driver_io_error(step: &str, error: &std::io::Error) -> i32 {
    let code = error.raw_os_error().unwrap_or(match error.kind() {
        std::io::ErrorKind::PermissionDenied => 5,
        std::io::ErrorKind::NotFound => 3,
        _ => 0,
    });
    eprintln!("{step}=0x{code:08X}");
    15
}

const LICENSE: &[u8] = include_bytes!("../../native/vendor/amyuni/License.txt");
const DRIVER_FILES: [(&str, &[u8]); 4] = [
    (
        "usbmmIdd.inf",
        include_bytes!("../../native/vendor/amyuni/usbmmIdd.inf"),
    ),
    (
        "usbmmidd.cat",
        include_bytes!("../../native/vendor/amyuni/usbmmidd.cat"),
    ),
    (
        "x64/usbmmIdd.dll",
        include_bytes!("../../native/vendor/amyuni/x64/usbmmIdd.dll"),
    ),
    ("License.txt", LICENSE),
];

fn extract_driver(root: &Path) -> std::result::Result<(), i32> {
    let check = |path: &Path| match unsafe { pcmcp_check_display_folder(wide(path).as_ptr()) } {
        0 => Ok(()),
        code => Err(code),
    };
    check(root)?;
    let arch = root.join("x64");
    std::fs::create_dir(&arch).map_err(|e| driver_io_error("CreateDirectory", &e))?;
    check(&arch)?;
    // Never reuse an existing subdirectory or file. The native verifier pins
    // both directories and validates the exact four files again before staging.
    for (name, data) in DRIVER_FILES {
        std::fs::File::create_new(root.join(name))
            .and_then(|mut f| f.write_all(data))
            .map_err(|e| driver_io_error("WriteDriver", &e))?;
    }
    Ok(())
}

fn print_license() -> i32 {
    // GUI-subsystem workers have no guaranteed CRT stdout. Write the original
    // bytes to the inherited handle, without attaching or replacing a pipe.
    let out = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    if out.is_null() || out == INVALID_HANDLE_VALUE {
        return 9;
    }
    let mut bytes = LICENSE;
    while !bytes.is_empty() {
        let mut written = 0;
        let ok = unsafe {
            WriteFile(
                out,
                bytes.as_ptr(),
                bytes.len().min(65536) as u32,
                &mut written,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || written == 0 {
            return 9;
        }
        bytes = &bytes[written as usize..];
    }
    0
}

pub fn helper(args: &[String]) -> Option<i32> {
    match args.first().map(String::as_str) {
        Some("--desktop-worker") if args.len() == 1 => Some(unsafe { pcmcp_desktop_worker() }),
        Some("--capture") => {
            let a = args
                .iter()
                .map(|i| CString::new(i.as_bytes()).unwrap())
                .collect::<Vec<_>>();
            let ptrs: Vec<_> = a.iter().map(|c| c.as_ptr()).collect();
            Some(unsafe { pcmcp_capture(ptrs.len() as i32, ptrs.as_ptr()) })
        }
        Some("--automation") => Some(unsafe { pcmcp_automation() }),
        Some("--verify-virtual-display") if args.len() == 1 => {
            Some(unsafe { pcmcp_virtual_check() })
        }
        Some("--display-helper") => {
            if args.len() != 2
                || !matches!(
                    args[1].as_str(),
                    "--status"
                        | "--capture-status"
                        | "--verify-driver"
                        | "--license"
                        | "--resume-monitor"
                        | "--close-monitor"
                        | "--install-driver"
                        | "--install-elevated"
                        | "--remove-device"
                        | "--remove-elevated"
                )
            {
                return Some(1);
            }
            if args[1] == "--license" {
                return Some(print_license());
            }
            let a: Vec<_> = args.iter().map(wide).collect();
            let ptrs: Vec<_> = a.iter().map(|c| c.as_ptr()).collect();
            // Verification always checks the embedded package. Reusing the
            // trusted staged driver requires neither TEMP nor a user profile.
            let folder = if args[1] == "--verify-driver"
                || (args[1] == "--install-elevated" && unsafe { pcmcp_driver_staged() } != 1)
            {
                let profile = config::data_dir().ok();
                let dir = match driver_directory(&std::env::temp_dir(), profile.as_deref()) {
                    Ok(dir) => dir,
                    Err(e) => return Some(driver_io_error("CreateDirectory", &e)),
                };
                if let Err(code) = extract_driver(dir.path()) {
                    return Some(code);
                }
                Some(dir)
            } else {
                None
            };
            let dir = folder.as_ref().map(|f| wide(f.path()));
            let result = unsafe {
                pcmcp_display(
                    ptrs.len() as i32,
                    ptrs.as_ptr(),
                    dir.as_ref().map_or(std::ptr::null(), |x| x.as_ptr()),
                )
            };
            drop(folder);
            Some(result)
        }
        Some(x) if !matches!(x, "--stdio" | "stdio" | "--hidden" | "--background") => {
            unsafe {
                AttachConsole(ATTACH_PARENT_PROCESS);
            };
            None
        }
        _ => None,
    }
}

pub fn show_existing() {
    unsafe {
        let hwnd = FindWindowW(wide("PC-MCP.Native.Tray").as_ptr(), std::ptr::null());
        if !hwnd.is_null() {
            PostMessageW(hwnd, WM_APP + 42, 0, 0);
        }
    }
}
pub fn tray(app: &Arc<App>) -> Result<()> {
    TRAY.set((Arc::downgrade(app), tokio::runtime::Handle::current()))
        .map_err(|_| anyhow::anyhow!("Tray already running"))?;
    let code = unsafe { pcmcp_tray() };
    app.stop.cancel();
    ensure!(code == 0, "Cannot start Windows tray: {code}");
    Ok(())
}

#[unsafe(no_mangle)]
pub extern "C" fn pcmcp_tray_ready() -> i32 {
    #[cfg(target_arch = "x86_64")]
    {
        let Some(app) = TRAY.get().and_then(|(app, _)| app.upgrade()) else {
            return 0;
        };
        if update::startup_ready(&app.dir).is_err() {
            return 0;
        }
    }
    1
}

#[unsafe(no_mangle)]
pub extern "C" fn pcmcp_restart_pending() -> i32 {
    #[cfg(target_arch = "x86_64")]
    if TRAY
        .get()
        .and_then(|(app, _)| app.upgrade())
        .is_some_and(|app| app.restart.is_cancelled())
    {
        return 1;
    }
    0
}
#[unsafe(no_mangle)]
unsafe extern "C" fn pcmcp_action(raw: *const c_char) -> *mut c_char {
    let call = || -> Result<V> {
        let (app, rt) = TRAY.get().context("Tray inactive")?;
        let app = app.upgrade().context("Exiting")?;
        ensure!(!raw.is_null(), "Empty request");
        let request: V = serde_json::from_slice(unsafe { CStr::from_ptr(raw) }.to_bytes())?;
        rt.block_on(app.action(&request, true))
    };
    let value = call().unwrap_or_else(|e| json!({"error":e.to_string()}));
    CString::new(value.to_string()).unwrap().into_raw()
}
#[unsafe(no_mangle)]
unsafe extern "C" fn pcmcp_free(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(unsafe { CString::from_raw(ptr) })
    }
}

pub fn autostart(enable: bool) -> Result<()> {
    let root = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
    let (run, _) = root.create_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run")?;
    if enable {
        run.set_value(
            "PC-MCP",
            &format!("\"{}\" --hidden", std::env::current_exe()?.display()),
        )?
    } else if let Err(e) = run.delete_value("PC-MCP")
        && e.kind() != std::io::ErrorKind::NotFound
    {
        return Err(e.into());
    }
    Ok(())
}

pub fn screensaver_dismiss() -> Result<V> {
    use windows_sys::Win32::UI::{
        Input::KeyboardAndMouse::{MOUSEEVENTF_MOVE, mouse_event},
        WindowsAndMessaging::{SPI_GETSCREENSAVERRUNNING, SystemParametersInfoW},
    };
    let mut before = 0u32;
    ensure!(
        unsafe {
            SystemParametersInfoW(
                SPI_GETSCREENSAVERRUNNING,
                0,
                &mut before as *mut u32 as *mut _,
                0,
            )
        } != 0,
        "无法读取屏保状态"
    );
    if before == 0 {
        return Ok(json!({"status":"already_clear","screensaverActive":false}));
    }
    // This is deliberately one relative pixel move: it can dismiss a normal
    // screen saver but cannot enter a password or cross the secure desktop.
    unsafe {
        mouse_event(MOUSEEVENTF_MOVE, 1, 0, 0, 0);
    }
    std::thread::sleep(std::time::Duration::from_millis(100));
    let mut after = 0u32;
    ensure!(
        unsafe {
            SystemParametersInfoW(
                SPI_GETSCREENSAVERRUNNING,
                0,
                &mut after as *mut u32 as *mut _,
                0,
            )
        } != 0,
        "无法复查屏保状态"
    );
    Ok(json!({"status":if after==0{"dismissed"}else{"still_active"},"screensaverActive":after!=0}))
}
fn worker() -> Result<Command> {
    let mut c = Command::new(std::env::current_exe()?);
    c.creation_flags(0x08000000)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(c)
}
mod engine;
mod frames;

pub async fn shutdown_desktop() {
    engine::shutdown().await;
}

async fn invoke(args: &[&str], body: Option<Vec<u8>>, secs: u64) -> Result<Vec<u8>> {
    if matches!(
        args,
        ["--automation"] | ["--capture", ..] | ["--display-helper", "--capture-status"]
    ) {
        return engine::invoke(args, body, secs).await;
    }
    one_shot(args, body, secs).await
}

async fn one_shot(args: &[&str], body: Option<Vec<u8>>, secs: u64) -> Result<Vec<u8>> {
    let mut cmd = worker()?;
    cmd.args(args);
    if body.is_some() {
        cmd.stdin(Stdio::piped());
    }
    let mut child = cmd.spawn()?;
    let out = timeout(Duration::from_secs(secs), async move {
        if let Some(bytes) = body {
            let mut pipe = child.stdin.take().context("Missing stdin")?;
            pipe.write_all(&bytes).await?;
            pipe.shutdown().await?;
        }
        Ok::<_, anyhow::Error>(child.wait_with_output().await?)
    })
    .await
    .context("Native helper timeout")??;
    if !out.status.success() {
        let e = String::from_utf8_lossy(&out.stderr);
        bail!(
            "{}",
            if e.trim().is_empty() {
                format!("Helper exited: {}", out.status)
            } else {
                e.trim().chars().take(300).collect()
            }
        )
    }
    Ok(out.stdout)
}
mod routing;

async fn automation(name: &str, args: &V) -> Result<V> {
    guarded_automation(name, args, &V::Null).await
}
async fn guarded_automation(name: &str, args: &V, guard: &V) -> Result<V> {
    let body = serde_json::to_vec(&json!({"name":name,"arguments":args,"guard":guard}))?;
    let bytes = if name == "window_app" && args["action"] == "launch" {
        one_shot(&["--automation"], Some(body), 15).await?
    } else {
        invoke(&["--automation"], Some(body), 15).await?
    };
    let v: V = serde_json::from_slice(&bytes)?;
    if let Some(err) = v["error"].as_str() {
        bail!("{err}")
    }
    Ok(v)
}

// A remote observation can outlive a monitor unplug or an RDP reconnect.
// Keep internal layouts by diagnostic session tag, never in wire responses.
struct ObservedControls {
    client: String,
    epoch: u64,
    guard: V,
    created: Instant,
    limit: V,
    depth: V,
    elements: HashMap<String, V>,
}

#[derive(Default)]
pub struct DesktopHistory {
    layouts: VecDeque<(String, String, bool)>,
    controls: VecDeque<ObservedControls>,
    unverified: VecDeque<String>,
    frames: frames::Book,
}
impl DesktopHistory {
    fn record_frame(&mut self, client: &str, meta: &V) {
        if client.is_empty() {
            return;
        }
        self.unverified.retain(|id| id != client);
        if meta["backend"] == "repaint" || (meta["route"] == "rdp" && meta["uniform"] == true) {
            self.unverified.push_front(client.to_owned());
            self.unverified.truncate(1024);
        }
    }
    fn allow_pixel_input(&self, client: &str) -> Result<()> {
        ensure!(
            !self.unverified.iter().any(|id| id == client),
            "FRAME_UNVERIFIED: 不能根据重绘或纯色画面发送输入。请先读取 ui_tree 并使用控件操作，或取得真实窗口画面。"
        );
        Ok(())
    }
    fn forget_controls(&mut self, client: &str) {
        self.controls.retain(|snapshot| snapshot.client != client);
    }
    fn issue_controls(&mut self, client: &str, epoch: u64, guard: &V, args: &V, tree: &mut V) {
        self.forget_controls(client);
        let mut snapshot = ObservedControls {
            client: client.into(),
            epoch,
            guard: guard.clone(),
            created: Instant::now(),
            limit: args["max_items"].clone(),
            depth: args["max_depth"].clone(),
            elements: HashMap::new(),
        };
        if let Some(items) = tree["elements"].as_array_mut() {
            for item in items {
                let Some(id) = item.as_object_mut().and_then(|obj| obj.remove("_identity")) else {
                    continue;
                };
                if !client.is_empty() && snapshot.elements.len() < 500 {
                    let key = Uuid::new_v4().simple().to_string();
                    item["element_id"] = json!(key);
                    snapshot.elements.insert(key, id);
                }
            }
        }
        if !snapshot.elements.is_empty() {
            self.controls.push_front(snapshot);
            self.controls.truncate(32);
            tree["element_ttl_seconds"] = json!(30);
        }
    }
    fn consume_control(&mut self, client: &str, epoch: u64, guard: &V, args: &V) -> Result<V> {
        let index = self
            .controls
            .iter()
            .position(|s| s.client == client)
            .context("ELEMENT_STALE: read ui_tree in this MCP session first")?;
        let snap = self.controls.remove(index).unwrap();
        ensure!(
            snap.epoch == epoch
                && snap.created.elapsed() < Duration::from_secs(30)
                && snap.guard == *guard,
            "ELEMENT_STALE: window or desktop changed; read ui_tree again"
        );
        let id = snap
            .elements
            .get(s(&args["element_id"]))
            .context("ELEMENT_STALE: unknown control; read ui_tree again")?;
        ensure!(
            id["actions"]
                .as_array()
                .is_some_and(|a| a.contains(&args["action"])),
            "ELEMENT_UNSUPPORTED"
        );
        Ok(
            json!({"action":args["action"],"hwnd":guard["hwnd"],"text":args["text"],"_observed":id,
            "max_items":snap.limit,"max_depth":snap.depth}),
        )
    }
    fn observe(&mut self, session: &str, layout: String, preferred: bool) {
        if session.is_empty() {
            return;
        }
        self.layouts.retain(|(id, _, _)| id != session);
        self.layouts.push_front((session.into(), layout, preferred));
        self.layouts.truncate(1024);
    }
    fn validate(&self, session: &str, layout: &str) -> Result<Option<bool>> {
        if let Some((_, old, preferred)) = self.layouts.iter().find(|(id, _, _)| id == session) {
            ensure!(
                old == layout,
                "DESKTOP_CHANGED: 显示布局已变化，未执行输入。请重新截图或读取控件树。"
            );
            return Ok(Some(*preferred));
        }
        Ok(None)
    }
}

fn guard_virtual_input(guard: &V, args: &V) -> Result<()> {
    let bounds = &guard["preferred_bounds"];
    ensure!(
        guard["route"] == "virtual" && bounds.is_object(),
        "DESKTOP_CHANGED: 虚拟屏已不可用，请重新截图。"
    );
    if matches!(s(&args["action"]), "type" | "hotkey") {
        ensure!(
            guard["on_preferred"] == true,
            "FOREGROUND_CHANGED: 前台窗口不在虚拟屏上，未发送按键。"
        );
        return Ok(());
    }
    let inside = |x: &V, y: &V| -> bool {
        let (Some(x), Some(y), Some(left), Some(top), Some(w), Some(h)) = (
            x.as_i64(),
            y.as_i64(),
            bounds["x"].as_i64(),
            bounds["y"].as_i64(),
            bounds["width"].as_i64(),
            bounds["height"].as_i64(),
        ) else {
            return false;
        };
        (left..left.saturating_add(w)).contains(&x) && (top..top.saturating_add(h)).contains(&y)
    };
    ensure!(
        inside(&guard["pointer"][0], &guard["pointer"][1])
            && (args["action"] != "drag" || inside(&args["x"], &args["y"])),
        "OUTSIDE_VIRTUAL_DISPLAY: 坐标不在上次截图的虚拟屏内。请用 origin_x/y 加上图中坐标除以 scale_x/y，或先明确指定其他屏幕截图。"
    );
    Ok(())
}
fn layout_key(info: &V, field: &str) -> String {
    format!(
        "{}:{}:{}",
        info["session_id"],
        info["remote_session"],
        s(&info[field])
    )
}

pub async fn desktop(app: &App, name: &str, args: &V, session: &str) -> Result<V> {
    let epoch = app.auth_epoch.load(Ordering::SeqCst);
    let control = routing::control_action(name, args)?;
    let mutating = routing::is_mutation(name, args);
    let framed = args.get("frame_id").is_some();
    let before = if mutating && !framed {
        Some(routing::context(app, name, args, true).await?)
    } else {
        None
    };
    // Frame-bound operations never sit behind another desktop mutation.
    let mut history = if framed {
        app.desktop
            .try_lock()
            .context("DESKTOP_BUSY: refresh before using frame coordinates")?
    } else {
        timeout(
            Duration::from_secs(if mutating { 2 } else { 20 }),
            app.desktop.lock(),
        )
        .await
        .context("DESKTOP_BUSY: queued operation expired without running")?
    };
    routing::check_enabled(app)?;
    if !control && (mutating || name == "gui_action" || name == "screen_capture") {
        history.forget_controls(session);
    }
    ensure!(
        epoch == app.auth_epoch.load(Ordering::SeqCst),
        "SESSION_CHANGED: authorization changed"
    );
    if name == "screen_capture" {
        // Capture never requests a change to machine-wide display devices.
        history.frames.forget(session);
        let target = routing::resolve(app, args).await?;
        ensure!(
            epoch == app.auth_epoch.load(Ordering::SeqCst),
            "SESSION_CHANGED: authorization changed"
        );
        let layout = layout_key(&target, "layout");
        let preferred = target["virtual_preferred"] == true;
        let (mut meta, encoded) = capture(app, &target, args).await?;
        ensure!(
            epoch == app.auth_epoch.load(Ordering::SeqCst),
            "SESSION_CHANGED"
        );
        history.record_frame(session, &meta);
        history.frames.issue(session, epoch, &target, &mut meta)?;
        history.observe(session, layout, preferred);
        touch_display_activity(app).await;
        return Ok(image(meta, encoded));
    }
    let frame = if framed {
        Some(history.frames.consume(session, epoch, args)?)
    } else {
        None
    };
    let args = frame.as_ref().map_or(args, |f| &f.args);
    let mut guard = match before {
        Some(guard) => guard,
        None => routing::context(app, name, args, mutating).await?,
    };
    let waited = guard
        .as_object_mut()
        .context("Invalid desktop context")?
        .remove("waited_for_output")
        .unwrap_or(V::Bool(false));
    routing::check_enabled(app)?;
    ensure!(
        epoch == app.auth_epoch.load(Ordering::SeqCst),
        "SESSION_CHANGED: authorization changed"
    );
    let layout = layout_key(&guard, "identity");
    if let Some(f) = &frame {
        f.check(&layout)?;
    }
    if mutating && name != "clipboard" {
        if name == "gui_action" && !control {
            history.allow_pixel_input(session)?;
        }
        // Clients without a previous observation (including stateless HTTP)
        // use the live default, never an implicit fall-through to RDP.
        let observed = history.validate(session, &layout)?;
        let preferred = frame.as_ref().is_some_and(|f| f.preferred)
            || observed.unwrap_or_else(|| guard["preferred_bounds"].is_object());
        if preferred && name == "gui_action" && !control {
            guard_virtual_input(&guard, args)?;
        }
        if preferred && control {
            ensure!(
                guard["on_preferred"] == true,
                "DESKTOP_CHANGED: control is outside the observed virtual display"
            );
        }
    }
    let bound;
    let request = if control {
        bound = history.consume_control(session, epoch, &guard, args)?;
        &bound
    } else {
        args
    };
    if mutating && name != "clipboard" {
        history.frames.clear();
    }
    let mut v = guarded_automation(name, request, &guard).await?;
    if framed && v.is_object() {
        v["frame_bound"] = json!(true);
    }
    if name == "gui_action" && args["action"] == "ui_tree" {
        history.issue_controls(session, epoch, &guard, args, &mut v);
    }
    if !mutating && name != "clipboard" {
        let preferred = guard["preferred_bounds"].is_object()
            && (name == "window_app"
                || (name == "gui_action"
                    && args["hwnd"].is_null()
                    && args["window_title"].is_null()
                    && args["title"].is_null()));
        history.observe(session, layout, preferred);
    }
    if let Some(result) = v.as_object_mut() {
        for key in ["route", "session_id", "remote_session"] {
            result.insert(key.to_string(), guard[key].clone());
        }
        if let Some(bounds) = guard.get("preferred_bounds") {
            result.insert("preferred_bounds".into(), bounds.clone());
        }
        result.insert("waited_for_output".to_string(), waited);
    }
    if name != "clipboard" {
        touch_display_activity(app).await;
    }
    if name == "clipboard" && v["has_image"] == true {
        let png = v
            .as_object_mut()
            .unwrap()
            .remove("base64")
            .context("Missing clipboard image")?;
        return Ok(image(v, png));
    }
    Ok(protocol::text(v))
}
fn image(v: V, data: V) -> V {
    let mime = if v["format"] == "jpeg" {
        "image/jpeg"
    } else {
        "image/png"
    };
    json!({"isError":false,"content":[{"type":"text","text":v.to_string()},{"type":"image","mimeType":mime,"data":data}]})
}

fn unavailable(route: &str, attempts: &[String], details: Option<&V>) -> String {
    let mut message = format!("CAPTURE_UNAVAILABLE: {}", attempts.join("; "));
    if route == "rdp" {
        if let Some(error) = details {
            message.push_str(&format!("; {}", s(&error["message"])));
        }
        message.push_str("; RDP 当前没有可读画面。可使用 window_app.list 和 gui_action.ui_tree，随后用 hwnd + element_id 执行控件支持的 invoke / set_value；不要盲点或重复操作。");
    }
    message
}
async fn capture(app: &App, t: &V, args: &V) -> Result<(V, V)> {
    let (format, quality) = frames::encoding(args)?;
    let hwnd = t["hwnd"].as_u64().unwrap_or(0);
    let remote = t["remote_session"] == true;
    let limit = match args.get("max_width") {
        None => 1920,
        Some(n) => n
            .as_u64()
            .filter(|x| *x <= i32::MAX as u64)
            .context("Invalid max_width")?,
    };
    let route = s(&t["route"]);
    let methods = routing::backends(route, hwnd != 0)?;
    let mut attempts = vec![];
    let mut best = None;
    for &backend in methods {
        routing::check_enabled(app)?;
        let result = invoke(
            &[
                "--capture",
                backend,
                &t["x"].to_string(),
                &t["y"].to_string(),
                &t["width"].to_string(),
                &t["height"].to_string(),
                &hwnd.to_string(),
                &limit.to_string(),
                route,
                s(&t["identity"]),
                format,
                &quality.to_string(),
            ],
            None,
            5,
        )
        .await;
        let bytes = match result {
            Ok(b) => b,
            Err(e) => {
                let msg = e.to_string();
                if [
                    "SESSION_",
                    "DESKTOP_UNAVAILABLE",
                    "WINDOW_MINIMIZED",
                    "WINDOW_NOT_VISIBLE",
                    "WINDOW_UNAVAILABLE",
                    "REGION_OUTSIDE_DESKTOP",
                    "INVALID_CAPTURE",
                    "DISPLAY_CHANGED",
                ]
                .iter()
                .any(|m| msg.contains(m))
                {
                    bail!("{msg}")
                }
                attempts.push(format!("{backend}: {msg}"));
                continue;
            }
        };
        let n = bytes
            .iter()
            .position(|b| *b == b'\n')
            .filter(|n| *n < 128)
            .context("Invalid capture header")?;
        let parts = std::str::from_utf8(&bytes[..n])?
            .split_whitespace()
            .map(str::parse::<i64>)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let [x, y, w, h, iw, ih, flat, rdp]: [i64; 8] =
            parts.try_into().ok().context("Invalid capture fields")?;
        ensure!((rdp != 0) == remote, "SESSION_CHANGED");
        let data = &bytes[n + 1..];
        ensure!(
            w >= iw
                && h >= ih
                && w <= 32767
                && h <= 32767
                && frames::valid_image(format, data, iw, ih),
            "Invalid capture image"
        );
        ensure!(
            hwnd != 0 || (t["x"] == x && t["y"] == y && t["width"] == w && t["height"] == h),
            "Capture bounds changed"
        );
        let mut meta = json!({"origin_x":x,"origin_y":y,"capture_width":w,"capture_height":h,"image_width":iw,"image_height":ih,"scale_x":iw as f64/w as f64,"scale_y":ih as f64/h as f64,"screens":t["screens"],"backend":backend,"route":route,"virtual_preferred":t["virtual_preferred"],"session_id":t["session_id"],"waited_for_output":t["waited_for_output"],"remote_session":rdp!=0,"uniform":flat!=0});
        meta["format"] = json!(format);
        if hwnd == 0 {
            meta["displays"] = t["displays"].clone();
            if let Some(index) = args["display_index"].as_u64() {
                meta["display_index"] = json!(index);
            }
        }
        meta["encoded_bytes"] = json!(data.len());
        if format == "jpeg" {
            meta["quality"] = json!(quality);
        }
        if let Some(reason) = t.get("fallback") {
            meta["fallback"] = reason.clone();
        }
        if backend == "repaint" {
            meta["source"] = json!("window_redraw");
            meta["live_monitor_frame"] = json!(false);
            meta["warning"] = json!(
                "Window redraw, not a live monitor frame. GPU content, effects or popups may differ. Verify via ui_tree before acting; do not click by image coordinates."
            );
        }
        if flat == 0 {
            best = Some((meta, data.to_vec()));
            break;
        }
        meta["warning"] = json!(
            "Uniform frame: the area may be a single color or RDP output may be suspended. Verify before acting."
        );
        attempts.push(format!("{backend}: uniform frame"));
        if best.is_none() {
            best = Some((meta, data.to_vec()))
        }
        // A flat local crop can be a missing GPU frame, not just a solid
        // background. Keep the original target and try the next backend.
    }
    let details = if remote {
        None
    } else {
        app.display
            .try_lock()
            .ok()
            .and_then(|d| d.failure)
            .map(automatic::driver_diagnostic)
    };
    let (mut meta, data) = best.with_context(|| unavailable(route, &attempts, details.as_ref()))?;
    if let Some(details) = details {
        meta["virtual_display_error"] = details;
    }
    routing::check_enabled(app)?;
    meta["attempts"] = json!(attempts);
    let encoded = STANDARD.encode(&data);
    if let Some(path) = args["save_path"].as_str().filter(|p| !p.is_empty()) {
        meta["save_path"] = json!(files::save_capture(path, data).await?)
    }
    Ok((meta, V::String(encoded)))
}

mod automatic;
pub use automatic::Display;

// Serialize tray changes (including monitor recovery) separately from status.
// In particular, never hold app.display or app.desktop over a UAC dialog.
static DEVICE_CHANGE: AsyncMutex<()> = AsyncMutex::const_new(());

fn changing_device() -> bool {
    DEVICE_CHANGE.try_lock().is_err()
}

fn display_enabled(app: &App) -> bool {
    !app.stop.is_cancelled()
        && app.settings.read().unwrap()["enabled"] == true
        && app.network.read().unwrap()["listening"] == true
}

impl Display {
    // Serialize probes with their application so an older result cannot restore
    // stale evidence. Any failed probe is an unknown (not missing) device.
    async fn sample(&mut self) -> V {
        let info = match invoke(&["--display-helper", "--status"], None, 6).await {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or(V::Null),
            Err(_) => V::Null,
        };
        self.observe(&info)
    }
}

// Public diagnostics are observations only, including in a tray-hosted server.
pub async fn display_report(app: &App) -> Result<V> {
    let mut d = app.display.lock().await;
    let mut report = d.sample().await;
    if changing_device()
        || TRAY
            .get()
            .is_none_or(|(owner, _)| !std::ptr::eq(owner.as_ptr(), app))
    {
        report["canInstallDevice"] = json!(false);
        report["canRemoveDevice"] = json!(false);
        report["canCloseMonitor"] = json!(false);
        report["canResumeMonitor"] = json!(false);
    }
    Ok(report)
}

pub fn start_display_monitor(app: Arc<App>) {
    tokio::spawn(monitor_display(app));
}

async fn touch_display_activity(app: &App) {
    let mut d = app.display.lock().await;
    if d.monitor_active {
        d.touch_activity();
    }
}

async fn activate_virtual_display(app: &App) -> Result<()> {
    let _change = DEVICE_CHANGE.lock().await;
    let before = app.display.lock().await.sample().await;
    if before["localOutputs"].as_i64().is_some_and(|n| n > 0) {
        return Ok(());
    }
    ensure!(
        before["otherMonitorPresent"] != true,
        "NO_DISPLAY: 检测到其他显示器设备，不开启虚拟显示器。"
    );
    ensure!(
        automatic::can_activate_on_demand(&before),
        "NO_DISPLAY: 当前状态不允许按需开启虚拟显示器。"
    );
    let run = async {
        worker()?
            .args(["--display-helper", "--resume-monitor"])
            .output()
            .await
            .map_err(anyhow::Error::from)
    };
    let result = tokio::select! {
        biased;
        _ = app.stop.cancelled() => bail!("PC-MCP stopped"),
        res = timeout(Duration::from_secs(30), run) => res,
    };
    let code = match result {
        Ok(Ok(out)) if out.status.success() => None,
        Ok(Ok(out)) => Some(out.status.code().unwrap_or(-1)),
        Ok(Err(_)) => Some(-1),
        Err(_) => Some(31),
    };
    let mut d = app.display.lock().await;
    let after = d.sample().await;
    if code.is_none() && after["monitorPresent"] == true {
        d.resume_error = None;
        d.touch_activity();
        drop(d);
        app.display_wake.notify_one();
        return Ok(());
    }
    if after["localOutputs"].as_i64().is_some_and(|n| n > 0) {
        d.resume_error = None;
        return Ok(());
    }
    d.resume_error = code.or(Some(29));
    bail!(
        "VIRTUAL_DISPLAY_FAILED: {}",
        display_error(d.resume_error)
    )
}

async fn close_virtual_display(app: &App) -> Result<V> {
    let _change = DEVICE_CHANGE.lock().await;
    let before = app.display.lock().await.sample().await;
    if before["monitorPresent"] != true {
        return Ok(before);
    }
    ensure!(
        automatic::known_device(&before)
            && before["deviceOwned"] == true
            && before["devicePresent"] == true
            && before["legacyDevice"] == false
            && before["driverBound"] == true
            && before["driverStarted"] == true,
        "当前虚拟显示设备状态不支持关闭监视器"
    );
    app.display.lock().await.close().await;
    let run = async {
        worker()?
            .args(["--display-helper", "--close-monitor"])
            .output()
            .await
            .map_err(anyhow::Error::from)
    };
    let output = timeout(Duration::from_secs(15), run)
        .await
        .context("关闭虚拟显示器超时")??;
    let status = app.display.lock().await.sample().await;
    confirm_change("--close-monitor", output.status.code(), &output.stderr, &status)?;
    Ok(status)
}

pub async fn shutdown_display(app: &App) {
    if !app.display.lock().await.monitor_active {
        return;
    }
    let _ = timeout(Duration::from_secs(8), close_virtual_display(app)).await;
}

async fn verify_console(app: &App, epoch: CancellationToken) {
    let Ok(_desktop) = app.desktop.try_lock() else {
        return;
    };
    if epoch.is_cancelled() || !display_enabled(app) || changing_device() {
        return;
    }
    // The native checker rechecks the sole, owned console path before drawing
    // and between frames. It never uses UIA, repaint or system input as proof.
    let Ok(mut cmd) = worker() else { return };
    cmd.arg("--verify-virtual-display");
    let result = tokio::select! {
        biased;
        _ = app.stop.cancelled() => return,
        _ = epoch.cancelled() => return,
        res = timeout(Duration::from_secs(12), cmd.output()) => res,
    };
    let proof = match result {
        Ok(Ok(out)) if out.stdout.len() < 2048 => {
            let mut value: V = serde_json::from_slice(&out.stdout).unwrap_or(V::Null);
            if !out.status.success() && value.is_object() {
                value["ok"] = json!(false);
            }
            value
        }
        _ => json!({"ok":false,"error":"CHECK_TIMEOUT_OR_FAILURE"}),
    };
    let mut d = app.display.lock().await;
    d.sample().await;
    if display_enabled(app) && !changing_device() {
        d.record(&epoch, &proof);
    }
}

// Auto-close and verification loop. Never activates a virtual display on its
// own; activation happens strictly on demand when AI calls a desktop tool with
// no physical or third-party monitor present.
async fn monitor_display(app: Arc<App>) {
    let mut initial_checked = false;
    loop {
        if app.stop.is_cancelled() {
            return;
        }
        let (active, wait) = {
            let d = app.display.lock().await;
            if d.monitor_active {
                let remaining = d
                    .last_activity
                    .map(|t| {
                        automatic::IDLE_CLOSE_TIMEOUT
                            .saturating_sub(Instant::now().saturating_duration_since(t))
                    })
                    .unwrap_or(Duration::from_secs(15));
                (true, remaining.min(Duration::from_secs(15)).max(Duration::from_secs(1)))
            } else {
                (false, Duration::from_secs(30))
            }
        };
        if !active && initial_checked {
            tokio::select! {
                _ = app.stop.cancelled() => return,
                _ = app.display_wake.notified() => {},
            }
        } else if !active {
            initial_checked = true;
            let staged = tokio::task::spawn_blocking(|| unsafe { pcmcp_driver_staged() == 1 })
                .await
                .unwrap_or(false);
            if !staged {
                continue;
            }
            if !changing_device() {
                let _ = app.display.lock().await.sample().await;
            }
            continue;
        } else {
            tokio::select! {
                _ = app.stop.cancelled() => return,
                _ = tokio::time::sleep(wait) => {},
                _ = app.display_wake.notified() => {},
            }
        }
        if app.stop.is_cancelled() || changing_device() {
            continue;
        }
        let (report, epoch, last_activity) = {
            let mut d = app.display.lock().await;
            let report = d.sample().await;
            (report, d.candidate(), d.last_activity)
        };
        let service_enabled = display_enabled(&app);
        if automatic::should_auto_close(
            &report,
            service_enabled,
            last_activity,
            Instant::now(),
            automatic::IDLE_CLOSE_TIMEOUT,
        )
        .is_some()
        {
            let _ = close_virtual_display(&app).await;
            continue;
        }
        if service_enabled && report["monitorPresent"] == true && report["localOutputs"] == 1
            && let Some(epoch) = epoch
        {
            verify_console(&app, epoch).await;
        }
    }
}

fn device_command(request: &V, status: &V) -> Result<Option<&'static str>> {
    ensure!(
        request.as_object().is_some_and(|m| m.len() == 1),
        "Unexpected display arguments"
    );
    match s(&request["action"]) {
        "display_install" if status["state"] == "standby" || status["deviceReady"] == true => {
            Ok(None)
        }
        "display_install" if status["canInstallDevice"] == true => Ok(Some("--install-driver")),
        "display_close" if status["state"] == "standby" => Ok(None),
        "display_close" if status["canCloseMonitor"] == true => Ok(Some("--close-monitor")),
        "display_remove" if status["canRemoveDevice"] == true => Ok(Some("--remove-device")),
        _ => bail!("当前设备或会话状态不允许此操作"),
    }
}

async fn change_device(app: &App, request: &V) -> Result<V> {
    ensure!(
        TRAY.get()
            .is_some_and(|(owner, _)| std::ptr::eq(owner.as_ptr(), app))
            && !app.stop.is_cancelled(),
        "仅可从原生托盘操作设备"
    );
    let change = DEVICE_CHANGE.try_lock().context("正在处理设备操作")?;
    let command = {
        let mut d = app.display.lock().await;
        let status = d.sample().await;
        let Some(command) = device_command(request, &status)? else {
            return Ok(status);
        };
        d.close().await;
        command
    };
    let result = worker()?.args(["--display-helper", command]).output().await;
    let status = app.display.lock().await.sample().await;
    drop(change);
    app.display_wake.notify_one();
    let output = result?;
    confirm_change(command, output.status.code(), &output.stderr, &status)?;
    Ok(status)
}

fn confirm_change(command: &str, code: Option<i32>, stderr: &[u8], status: &V) -> Result<()> {
    if status["restartRequired"] == true && (command == "--install-driver" || code == Some(0)) {
        bail!("{}", s(&status["driver_error"]["message"]));
    }
    if code != Some(0) {
        bail!("{}", install_error(code, stderr));
    }
    if command == "--install-driver" {
        ensure!(
            automatic::known_device(status)
                && status["deviceOwned"] == true
                && status["devicePresent"] == true
                && status["legacyDevice"] == false
                && status["driverBound"] == true
                && status["driverStarted"] == true
                && status["monitorPresent"] == false
                && status["deviceError"] == 0,
            "无法确认虚拟显示驱动已安装并处于默认关闭待命状态：{}",
            s(&status["note"])
        );
    } else if command == "--close-monitor" {
        ensure!(
            automatic::known_device(status)
                && status["deviceOwned"] == true
                && status["devicePresent"] == true
                && status["legacyDevice"] == false
                && status["driverBound"] == true
                && status["driverStarted"] == true
                && status["monitorPresent"] == false
                && status["deviceError"] == 0,
            "无法确认虚拟显示器已关闭：{}",
            s(&status["note"])
        );
    } else {
        ensure!(
            command == "--remove-device"
                && automatic::known_device(status)
                && status["deviceOwned"] == false
                && status["devicePresent"] == false
                && status["legacyDevice"] == false
                && status["driverBound"] == false
                && status["driverStarted"] == false
                && status["monitorPresent"] == false
                && status["monitorHealthy"] == false
                && status["deviceError"] == 0,
            "无法确认虚拟显示设备已移除"
        );
    }
    Ok(())
}

fn install_error(code: Option<i32>, stderr: &[u8]) -> String {
    let message = String::from_utf8_lossy(stderr);
    let Some((stage, raw)) = message.trim().split_once("=0x") else {
        return display_error(code);
    };
    let Ok(win32) = u32::from_str_radix(raw, 16) else {
        return display_error(code);
    };
    let reason = match stage {
        "CreateDirectory" => "无法创建驱动临时目录",
        "WriteDriver" => "无法写入临时驱动文件",
        "OpenFolder" | "ReadAttributes" => "无法访问驱动临时目录",
        "ExpandDirectory" | "ResolveDirectory" => "无法解析临时目录路径",
        "PathTooLong" => "驱动临时目录路径过长",
        "NotLocal" | "PackagePath" => "驱动临时目录必须位于本地固定磁盘",
        "ReparsePoint" | "RedirectedDirectory" => "临时目录被重定向，已停止安装",
        "PnPUtil" => return format!("Windows 驱动工具安装失败 (0x{win32:08X})"),
        _ => return display_error(code),
    };
    if win32 == 0 {
        reason.into()
    } else {
        format!("{reason} (Windows {win32})")
    }
}
fn display_error(code: Option<i32>) -> String {
    if let Some(detail) = code
        && matches!(detail >> 24, 0x52 | 0x53)
    {
        let win32 = if detail >> 24 == 0x53 {
            0xe0000000u32
        } else {
            0
        } | (detail as u32 & 0xffff);
        return format!("设备安装接口返回错误 0x{win32:08X}");
    }
    if let Some((problem, status)) = code.and_then(automatic::pnp_failure) {
        if problem == 14 {
            return "Windows 要求重启（Code 14），请安排维护窗口。".into();
        }
        let suffix = status.map_or_else(String::new, |v| format!(" · 0x{v:08X}"));
        return format!("虚拟显示设备启动失败 · Code {problem}{suffix}");
    }
    let reason = match code {
        Some(2 | 19) => "桌面已锁定或会话不可用",
        Some(3) => "未找到可信的虚拟显示驱动",
        Some(4) => "驱动已被其他设备占用",
        Some(5 | 12) => "Windows 授权被拒绝或已取消",
        Some(6) => "虚拟显示设备操作失败",
        Some(7) => "无法确认独立的虚拟显示器",
        Some(10) => "无法确认设备归属",
        Some(11) => "无法确认设备已移除",
        Some(13 | 14) => "驱动文件或签名校验未通过",
        Some(15) => "无法在本地临时目录准备驱动",
        Some(16 | 17) => "无法确认驱动已暂存",
        Some(18) => "系统提示需要重启，请在维护时段手动重启",
        Some(22) => "等待显示器授权超时",
        Some(25) => "虚拟显示设备需要 Windows 10 2004（内部版本 19041）或更高版本",
        Some(26) => "请先显式卸载旧版虚拟显示设备",
        Some(27) => "虚拟显示设备控制接口不可用",
        Some(28) => "添加虚拟监视器失败",
        Some(29) => "等待虚拟监视器出现超时",
        Some(30) => "虚拟监视器未正常启动",
        Some(31) => "设备操作尚未完成，请稍后检查状态",
        _ => "Windows 未完成显示器操作",
    };
    format!("{reason} ({})", code.unwrap_or(-1))
}
pub async fn local_action(app: &App, p: &V) -> Result<V> {
    match s(&p["action"]) {
        "display_status" => display_report(app).await,
        "display_install" | "display_close" | "display_remove" => change_device(app, p).await,
        "open_admin" => {
            let url = format!("http://127.0.0.1:{}/__admin/", app.get()["port"]);
            let result = unsafe {
                ShellExecuteW(
                    std::ptr::null_mut(),
                    wide("open").as_ptr(),
                    wide(url).as_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    SW_SHOWNORMAL,
                )
            };
            ensure!(result as isize > 32, "无法打开默认浏览器");
            Ok(json!({"ok":true}))
        }
        #[cfg(target_arch = "x86_64")]
        "download_update" => {
            let _exclusive = app.remote.reserve()?;
            ensure!(!app.restart.is_cancelled(), "正在重启，请稍后再试。");
            update::fetch_update(&app.dir, s(&p["version"])).await
        }
        #[cfg(target_arch = "x86_64")]
        "install_update" => {
            let _exclusive = app.remote.reserve()?;
            let _config = app.actions.lock().await;
            ensure!(!app.restart.is_cancelled(), "正在重启，请稍后再试。");
            let _idle = app.remote.idle(app)?;
            let result = update::install(&app.dir, s(&p["version"])).await?;
            app.restart.cancel();
            Ok(result)
        }
        "open_update_folder" => {
            let folder = app.dir.join("updates");
            ensure!(
                folder.is_dir() && !folder.symlink_metadata()?.is_symlink(),
                "更新目录不可用"
            );
            let result = unsafe {
                ShellExecuteW(
                    std::ptr::null_mut(),
                    wide("open").as_ptr(),
                    wide(folder).as_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    SW_SHOWNORMAL,
                )
            };
            ensure!(result as isize > 32, "无法打开更新目录");
            Ok(json!({"ok":true}))
        }
        _ => bail!("Unsupported tray action"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

    #[test]
    fn extraction_preserves_driver_layout_and_rejects_existing_subdirectories() -> Result<()> {
        let dir = tempfile::tempdir()?;
        assert_eq!(extract_driver(dir.path()), Ok(()));
        for (name, bytes) in DRIVER_FILES {
            assert_eq!(std::fs::read(dir.path().join(name))?, bytes);
        }
        assert!(dir.path().join("x64/usbmmIdd.dll").is_file());
        assert_eq!(std::fs::read(dir.path().join("License.txt"))?, LICENSE);
        let blocked = tempfile::tempdir()?;
        std::fs::create_dir(blocked.path().join("x64"))?;
        assert_eq!(extract_driver(blocked.path()), Err(15));
        assert!(!blocked.path().join("usbmmIdd.inf").exists());
        Ok(())
    }

    #[test]
    fn device_changes_use_only_fixed_explicit_commands() {
        let status = json!({"state":"failed","canInstallDevice":true,"canCloseMonitor":true,"canRemoveDevice":true});
        for (action, command) in [
            ("display_install", "--install-driver"),
            ("display_close", "--close-monitor"),
            ("display_remove", "--remove-device"),
        ] {
            let request = json!({"action":action});
            assert_eq!(device_command(&request, &status).unwrap(), Some(command));
            assert!(device_command(&request, &V::Null).is_err());
            for arg in ["url", "path", "args", "command"] {
                let mut injected = request.clone();
                injected[arg] = json!("untrusted");
                assert!(device_command(&injected, &status).is_err());
            }
        }
        for action in [
            "display_status",
            "display_resume",
            "--resume-monitor",
            "--close-monitor",
            "--install-elevated",
        ] {
            assert!(device_command(&json!({"action":action}), &status).is_err());
        }
        assert_eq!(
            helper(&[
                "--display-helper".into(),
                "--resume-monitor".into(),
                "extra".into()
            ]),
            Some(1)
        );
        assert_eq!(
            helper(&[
                "--display-helper".into(),
                "--close-monitor".into(),
                "extra".into()
            ]),
            Some(1)
        );
        assert_eq!(
            device_command(
                &json!({"action":"display_install"}),
                &json!({"state":"standby"})
            )
            .unwrap(),
            None
        );
        assert_eq!(
            device_command(
                &json!({"action":"display_close"}),
                &json!({"state":"standby"})
            )
            .unwrap(),
            None
        );
        for state in ["on", "device-ready"] {
            assert!(
                device_command(
                    &json!({"action":"display_install"}),
                    &json!({"state":state})
                )
                .is_err()
            );
            assert_eq!(
                device_command(
                    &json!({"action":"display_install"}),
                    &json!({"state":state,"deviceReady":true})
                )
                .unwrap(),
                None
            );
        }
    }

    #[test]
    fn uia_references_bound_to_client_epoch_window_and_current_tree() {
        let mut h = DesktopHistory::default();
        let guard = json!({"session_id":2,"hwnd":3,"pid":4,"identity":"layout"});
        let issue = |h: &mut DesktopHistory| {
            let mut tree =
                json!({"elements":[{"_identity":{"runtime":[42,1],"actions":["invoke"]}}]});
            h.issue_controls("client", 7, &guard, &json!({}), &mut tree);
            assert!(tree["elements"][0].get("_identity").is_none());
            json!({"action":"invoke","hwnd":3,"element_id":tree["elements"][0]["element_id"]})
        };
        let id = issue(&mut h);
        assert!(h.consume_control("other", 7, &guard, &id).is_err());
        assert!(h.consume_control("client", 7, &guard, &id).is_ok());
        assert!(h.consume_control("client", 7, &guard, &id).is_err());
        let id = issue(&mut h);
        issue(&mut h);
        assert!(h.consume_control("client", 7, &guard, &id).is_err());
        let id = issue(&mut h);
        assert!(h.consume_control("client", 8, &guard, &id).is_err());
        let id = issue(&mut h);
        let mut changed = guard.clone();
        changed["pid"] = json!(42);
        assert!(h.consume_control("client", 7, &changed, &id).is_err());
        let id = issue(&mut h);
        h.controls.front_mut().unwrap().created -= Duration::from_secs(31);
        assert!(h.consume_control("client", 7, &guard, &id).is_err());
    }

    #[test]
    fn redraw_is_not_authority_for_blind_input() {
        let mut history = DesktopHistory::default();
        let response = |backend: &str, uniform: bool| json!({"route":"rdp","backend":backend,"uniform":uniform});
        history.record_frame("a", &response("repaint", false));
        history.observe("a", "same".into(), false);
        assert!(history.allow_pixel_input("a").is_err());
        assert!(history.allow_pixel_input("b").is_ok());
        history.record_frame("a", &response("wgc", true));
        assert!(history.allow_pixel_input("a").is_err());
        history.record_frame("a", &response("wgc", false));
        assert!(history.allow_pixel_input("a").is_ok());
    }

    #[test]
    fn rdp_failure_keeps_backend_and_driver_separate() {
        let detail = automatic::driver_diagnostic(0x511f0001);
        let failed = vec!["WGC timeout".to_owned()];
        let text = unavailable("rdp", &failed, Some(&detail));
        assert!(
            text.contains("WGC timeout")
                && text.contains("Code 31")
                && text.contains("0xC0000001")
                && text.contains("ui_tree")
        );
        assert_eq!(
            unavailable("window", &failed, Some(&detail)),
            "CAPTURE_UNAVAILABLE: WGC timeout"
        );
        assert!(!unavailable("rdp", &failed, None).contains("Code 31"));
    }

    #[test]
    fn input_after_rdp_or_layout_change_needs_fresh_observation() {
        let mut h = DesktopHistory::default();
        let mut screen =
            json!({"session_id":2,"remote_session":true,"layout":"one","identity":"one"});
        h.observe("first", layout_key(&screen, "layout"), true);
        assert!(
            h.validate("first", &layout_key(&screen, "identity"))
                .is_ok()
        );
        screen["remote_session"] = json!(false);
        assert!(
            h.validate("first", &layout_key(&screen, "identity"))
                .is_err()
        );
        screen["identity"] = json!("two");
        h.observe("second", layout_key(&screen, "identity"), false);
        assert!(
            h.validate("first", &layout_key(&screen, "identity"))
                .is_err()
        );
        h.observe("first", layout_key(&screen, "identity"), false);
        assert!(
            h.validate("first", &layout_key(&screen, "identity"))
                .is_ok()
        );
    }

    #[test]
    fn virtual_guard_uses_physical_coordinates_and_checks_both_drag_ends() {
        let mut g = json!({"route":"virtual","preferred_bounds":{"x":-1920,"y":0,"width":1920,"height":1080},"pointer":[-20,50],"on_preferred":true});
        assert!(guard_virtual_input(&g, &json!({"action":"click"})).is_ok());
        assert!(guard_virtual_input(&g, &json!({"action":"drag","x":10,"y":50})).is_err());
        assert!(guard_virtual_input(&g, &json!({"action":"type"})).is_ok());
        g["on_preferred"] = json!(false);
        assert!(guard_virtual_input(&g, &json!({"action":"hotkey"})).is_err());
        g["pointer"] = json!([0, 50]);
        assert!(guard_virtual_input(&g, &json!({"action":"click"})).is_err());
        let mut h = DesktopHistory::default();
        h.observe("a", "layout".into(), true);
        assert_eq!(h.validate("a", "layout").unwrap(), Some(true));
        assert_eq!(h.validate("unobserved", "layout").unwrap(), None);
        h.observe("a", "layout".into(), false);
        assert_eq!(h.validate("a", "layout").unwrap(), Some(false));
    }

    #[test]
    fn display_accepts_real_dos_alias_without_writing_there() {
        // A volume may have 8.3 creation turned off today but still have legacy
        // aliases for the system's initial directories. Open for attributes only.
        for key in ["ProgramFiles", "ProgramFiles(x86)", "USERPROFILE"] {
            let Some(folder) = std::env::var_os(key) else {
                continue;
            };
            let mut short = [0u16; 260];
            let n = unsafe {
                GetShortPathNameW(
                    wide(&folder).as_ptr(),
                    short.as_mut_ptr(),
                    short.len() as u32,
                )
            } as usize;
            if n == 0 || n >= short.len() || !short[..n].contains(&(b'~' as u16)) {
                continue;
            }
            let alias = std::ffi::OsString::from_wide(&short[..n]);
            assert_eq!(
                std::fs::canonicalize(&folder).unwrap(),
                std::fs::canonicalize(&alias).unwrap()
            );
            assert_eq!(unsafe { pcmcp_check_display_folder(short.as_ptr()) }, 0);
            assert_eq!(
                unsafe { pcmcp_check_display_folder(wide(&folder).as_ptr()) },
                0
            );
            println!("Verified short and long spellings of {key}");
            return;
        }
        eprintln!("8.3 aliases unavailable on this Windows host");
    }

    #[test]
    fn missing_temp_uses_existing_profile_and_cleans_up() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let missing = dir.path().join("missing");
        assert!(driver_directory(&missing, None).is_err());
        let stage = driver_directory(&missing, Some(dir.path()))?;
        assert_eq!(stage.path().parent(), Some(dir.path()));
        assert_eq!(
            unsafe { pcmcp_check_display_folder(wide(stage.path()).as_ptr()) },
            0
        );
        drop(stage);
        assert_eq!(std::fs::read_dir(dir.path())?.count(), 0);
        Ok(())
    }

    #[test]
    fn driver_staging_diagnostics_do_not_forward_raw_stderr() {
        assert!(install_error(Some(15), b"CreateDirectory=0x00000005\r\n").contains("Windows 5"));
        assert!(install_error(Some(15), b"RedirectedDirectory=0x0000112B").contains("重定向"));
        assert!(!install_error(Some(15), b"sensitive unknown path").contains("sensitive"));
        assert!(install_error(Some(12), b"").contains("取消"));
    }
}
