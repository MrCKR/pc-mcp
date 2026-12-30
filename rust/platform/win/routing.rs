//! Plan each screenshot from a fresh, same-session probe. Waiting for Windows
//! to enumerate an existing output never creates a device or asks for consent.
use super::*;

#[derive(Debug, PartialEq, Eq)]
enum Plan {
    Window,
    RemoteSession,
    Local,
    WaitForOutput,
}

fn validate(args: &V) -> Result<bool> {
    frames::encoding(args)?;
    let targets = ["region", "display_index", "hwnd", "window_title", "title"];
    ensure!(
        targets.iter().filter(|k| !args[**k].is_null()).count() <= 1,
        "Choose only one screenshot target: region, display_index, hwnd or window_title."
    );
    if let Some(limit) = args.get("max_width") {
        ensure!(
            limit.as_u64().is_some_and(|v| v <= i32::MAX as u64),
            "Invalid max_width"
        );
    }
    if !args["display_index"].is_null() {
        ensure!(
            args["display_index"]
                .as_u64()
                .is_some_and(|i| i <= i32::MAX as u64),
            "Invalid display_index"
        )
    }
    let r = &args["region"];
    if !r.is_null() {
        let int = |k: &str| {
            r[k].as_i64()
                .and_then(|v| i32::try_from(v).ok())
                .context("INVALID_CAPTURE_BOUNDS")
        };
        let (x, y, w, h) = (int("x")?, int("y")?, int("width")?, int("height")?);
        ensure!(
            (1..=32767).contains(&w)
                && (1..=32767).contains(&h)
                && w * h <= 64 * 1024 * 1024
                && x.checked_add(w).is_some()
                && y.checked_add(h).is_some(),
            "INVALID_CAPTURE_BOUNDS"
        );
    }
    Ok(!args["hwnd"].is_null() || !args["window_title"].is_null() || !args["title"].is_null())
}

fn reconnecting(status: &V) -> bool {
    status["known"] == true
        && status["unlocked"] == true
        && status["remote"] == true
        && status["active"] == false
}

fn plan(status: &V, window: bool) -> Result<Plan> {
    ensure!(
        status["session"].as_u64().is_some_and(|v| v > 0),
        "NO_INTERACTIVE_SESSION"
    );
    ensure!(status["known"] == true, "SESSION_STATE_UNKNOWN");
    ensure!(
        status["active"] == true,
        "SESSION_DISCONNECTED: 当前会话 {} 未激活，本地控制台为 {}。虚拟屏不能跨会话提供画面。请在目标桌面恢复连接或在已解锁的本地控制台运行 PC-MCP。",
        status["session"],
        status["console"]
    );
    ensure!(
        status["unlocked"] == true,
        "SESSION_LOCKED: 请先解锁目标桌面。"
    );
    if window {
        return Ok(Plan::Window);
    }
    if status["remote"] == true {
        // This describes the transport only. Display selection happens from
        // the current desktop's actual monitors, which may include a VDD.
        return Ok(Plan::RemoteSession);
    }
    ensure!(
        status["remote"] == false && status["console"] == status["session"],
        "SESSION_STATE_UNKNOWN: 非当前控制台"
    );
    // Unknown topology is not permission to change it. Try already enumerable
    // monitors only; the native worker still checks the default input desktop.
    if status["localOutputs"] == 0 {
        Ok(Plan::WaitForOutput)
    } else {
        Ok(Plan::Local)
    }
}

pub(super) fn backends(route: &str, window: bool) -> Result<&'static [&'static str]> {
    ensure!(window == (route == "window"), "CAPTURE_TARGET_CHANGED");
    match route {
        "window" => Ok(&["printwindow", "wgc"]),
        "desktop" => Ok(&["dxgi", "wgc", "gdi"]),
        "rdp" => Ok(&["wgc", "gdi", "dxgi", "repaint"]),
        "virtual" | "mixed" | "unknown" => Ok(&["wgc", "dxgi", "gdi"]),
        _ => bail!("CAPTURE_TARGET_UNKNOWN"),
    }
}

pub(super) fn check_enabled(app: &App) -> Result<()> {
    ensure!(
        !app.stop.is_cancelled() && app.settings.read().unwrap()["enabled"] == true,
        "PC-MCP paused"
    );
    Ok(())
}

async fn probe() -> Result<V> {
    Ok(serde_json::from_slice(
        &invoke(&["--display-helper", "--capture-status"], None, 3).await?,
    )?)
}

pub(super) fn is_mutation(name: &str, args: &V) -> bool {
    !matches!(
        (name, s(&args["action"])),
        ("screen_capture", _)
            | ("gui_action", "ui_tree")
            | ("window_app", "list")
            | ("clipboard", "get_text" | "get_image")
    )
}

pub(super) fn control_action(name: &str, args: &V) -> Result<bool> {
    ensure!(
        args.get("_frame_window").is_none()
            && (args.get("frame_id").is_none() || name == "gui_action"),
        "Unexpected frame arguments"
    );
    if name != "gui_action" {
        return Ok(false);
    }
    let action = s(&args["action"]);
    if !matches!(action, "invoke" | "set_value") {
        ensure!(
            args.get("element_id").is_none() && args.get("_observed").is_none(),
            "element_id requires invoke or set_value; never substitute coordinates"
        );
        return Ok(false);
    }
    ensure!(
        args["hwnd"]
            .as_u64()
            .is_some_and(|h| h > 0 && h <= u32::MAX as u64)
            && args["element_id"]
                .as_str()
                .is_some_and(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit())),
        "Expected hwnd and element_id from a fresh ui_tree"
    );
    ensure!(
        args.as_object()
            .is_some_and(|obj| obj
                .keys()
                .all(|k| matches!(k.as_str(), "hwnd" | "action" | "element_id")
                    || (k == "text" && action == "set_value"))),
        "Unexpected control action arguments"
    );
    ensure!(
        action != "set_value"
            || args["text"]
                .as_str()
                .is_some_and(|v| v.len() <= 65536 && !v.contains('\0')),
        "set_value needs text up to 64 KiB"
    );
    Ok(true)
}

fn reject_stale_input(action: &Plan, changing: bool, mutating: bool) -> Result<()> {
    if mutating && (*action == Plan::WaitForOutput || changing) {
        bail!("DISPLAY_PENDING: 显示输出正在变化，未执行操作。请先重新观察桌面，再决定是否操作。")
    }
    Ok(())
}

// Observations can wait for a desktop. Never replay an input or a mutation
// requested before login, reconnect, consent, or a change in display geometry.
async fn ready(app: &App, independent: bool, mutating: bool) -> Result<(V, Plan, bool)> {
    let first = probe().await?;
    let session = first["session"].clone();
    let mut state = first;
    let mut waited = false;
    let mut checked_device = false;
    // Briefly recheck a reconnect in progress. No input, screen read, UAC, or
    // session transfer is permitted while that session remains disconnected.
    for _ in 0..2 {
        if mutating || !reconnecting(&state) {
            break;
        }
        waited = true;
        tokio::select! {
            _=app.stop.cancelled()=>bail!("PC-MCP stopped"),
            _=tokio::time::sleep(Duration::from_millis(350))=>{},
        }
        state = probe().await?;
        ensure!(state["session"] == session, "SESSION_CHANGED");
    }
    let mut start = Instant::now();
    loop {
        check_enabled(app)?;
        ensure!(state["session"] == session, "SESSION_CHANGED");
        let action = plan(&state, independent)?;
        let changing = matches!(action, Plan::Local | Plan::WaitForOutput) && changing_device();
        reject_stale_input(&action, changing, mutating)?;
        if action != Plan::WaitForOutput && !changing {
            return Ok((state, action, waited));
        }
        if action == Plan::WaitForOutput && !checked_device && !changing {
            let details = app.display.lock().await.sample().await;
            ensure!(
                details["session"] == session
                    && details["remote"] == false
                    && details["active"] == true
                    && details["unlocked"] == true,
                "SESSION_CHANGED"
            );
            if details["localOutputs"] == 0 {
                if let Some(reason) = details["driver_error"]["message"].as_str() {
                    bail!("VIRTUAL_DISPLAY_FAILED: {reason}");
                }
                ensure!(
                    details["state"] != "conflict",
                    "VIRTUAL_DISPLAY_BUSY: 驱动已被占用，但没有活动显示输出。"
                );
                ensure!(
                    details["deviceOwned"] == true && details["devicePresent"] == true,
                    "NO_DISPLAY: 当前没有活动显示输出或已确认的虚拟显示设备。"
                );
                ensure!(
                    details["otherMonitorPresent"] != true,
                    "NO_DISPLAY: 检测到其他显示器设备，不开启虚拟显示器。"
                );
                if automatic::can_activate_on_demand(&details) {
                    activate_virtual_display(app).await?;
                    checked_device = true;
                    waited = true;
                    start = Instant::now();
                    state = probe().await?;
                    continue;
                }
            }
            checked_device = true;
        }
        ensure!(
            start.elapsed() < Duration::from_secs(12),
            "DISPLAY_PENDING: 显示输出尚未就绪，请稍后重新观察桌面。"
        );
        waited = true;
        tokio::select! {
            _=app.stop.cancelled()=>bail!("PC-MCP stopped"),
            _=tokio::time::sleep(Duration::from_millis(500))=>{},
        }
        state = probe().await?;
    }
}

fn compatible_route(plan: &Plan, route: &str, preferred: bool) -> bool {
    if preferred {
        return *plan == Plan::RemoteSession && route == "virtual";
    }
    match plan {
        Plan::Window => route == "window",
        Plan::RemoteSession => matches!(route, "virtual" | "mixed" | "rdp"),
        Plan::Local => matches!(route, "virtual" | "mixed" | "desktop" | "unknown"),
        Plan::WaitForOutput => false,
    }
}

pub(super) async fn resolve(app: &App, args: &V) -> Result<V> {
    let window = validate(args)?;
    let (state, action, waited) = ready(app, window, false).await?;
    let mut t = automation("capture_target", args).await?;
    ensure!(t["remote_session"] == state["remote"], "SESSION_CHANGED");
    ensure!(
        window == (t["route"] == "window") && window == t["hwnd"].as_u64().is_some_and(|h| h > 0),
        "CAPTURE_TARGET_CHANGED"
    );
    ensure!(
        compatible_route(&action, s(&t["route"]), t["virtual_preferred"] == true),
        "SESSION_CHANGED"
    );
    ensure!(!s(&t["identity"]).is_empty(), "CAPTURE_TARGET_UNKNOWN");
    t["session_id"] = state["session"].clone();
    t["waited_for_output"] = json!(waited);
    Ok(t)
}

pub(super) async fn context(app: &App, name: &str, args: &V, mutating: bool) -> Result<V> {
    // Clipboard is session-bound, not tied to a monitor or a specific HWND.
    let independent = matches!(
        (name, s(&args["action"])),
        ("clipboard", _)
            | ("gui_action", "ui_tree" | "invoke" | "set_value")
            | ("window_app", "list")
    );
    // Window observations and UIA never request a display device.
    let (state, _, waited) = ready(app, independent, mutating).await?;
    if mutating && independent && name == "gui_action" {
        ensure!(!changing_device(), "DISPLAY_PENDING: read ui_tree again");
    }
    let mut target = json!({"tool":name,"action":args["action"],"hwnd":args["hwnd"],"title":args["title"],"window_title":args["window_title"],"x":args["x"],"y":args["y"],"from_x":args["from_x"],"from_y":args["from_y"]});
    if let Some(window) = args.get("_frame_window") {
        target["_frame_window"] = window.clone();
    }
    let mut guard = automation("pc_use_context", &target).await?;
    ensure!(
        guard["session_id"] == state["session"] && guard["remote_session"] == state["remote"],
        "SESSION_CHANGED"
    );
    guard["waited_for_output"] = json!(waited);
    Ok(guard)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local() -> V {
        json!({"session":2,"console":2,"active":true,"known":true,"remote":false,
               "unlocked":true,"localOutputs":1,"staged":true})
    }

    #[test]
    fn remote_or_unattended_sessions_never_wait_for_local_output() {
        let mut status = local();
        status["localOutputs"] = json!(0);
        status["remote"] = json!(true);
        assert_eq!(plan(&status, false).unwrap(), Plan::RemoteSession);
        status["active"] = json!(false);
        assert!(plan(&status, false).is_err());
        status["remote"] = json!(false);
        status["session"] = json!(0);
        assert!(plan(&status, false).is_err());
    }

    #[test]
    fn control_actions_never_accept_mouse_fallback_or_injected_identity() {
        let mut req = json!({"action":"invoke","hwnd":1,"element_id":"a".repeat(32)});
        assert!(control_action("gui_action", &req).unwrap());
        for k in ["x", "keys", "window_title", "_observed", "text"] {
            let mut bad = req.clone();
            bad[k] = json!(1);
            assert!(control_action("gui_action", &bad).is_err());
        }
        req["action"] = json!("click");
        assert!(control_action("gui_action", &req).is_err());
        req["action"] = json!("set_value");
        assert!(control_action("gui_action", &req).is_err());
        req["text"] = json!("测试");
        assert!(control_action("gui_action", &req).unwrap());
    }

    #[test]
    fn distinguish_session_from_output_and_preserve_explicit_window() -> Result<()> {
        let mut state = local();
        assert_eq!(plan(&state, false)?, Plan::Local);
        assert_eq!(backends("desktop", false)?[0], "dxgi");
        state["localOutputs"] = json!(0);
        assert_eq!(plan(&state, false)?, Plan::WaitForOutput);
        assert_eq!(plan(&state, true)?, Plan::Window);
        assert_eq!(backends("window", true)?, ["printwindow", "wgc"]);
        assert!(backends("desktop", true).is_err());
        assert!(backends("window", false).is_err());
        state["localOutputs"] = json!(1);
        assert_eq!(plan(&state, false)?, Plan::Local);
        for path in ["virtual", "mixed"] {
            assert_eq!(backends(path, false)?, ["wgc", "dxgi", "gdi"]);
        }
        state["localOutputs"] = json!(-1);
        assert_eq!(plan(&state, false)?, Plan::Local);
        state["remote"] = json!(true);
        state["console"] = json!(1);
        assert_eq!(plan(&state, false)?, Plan::RemoteSession);
        assert_eq!(backends("rdp", false)?, ["wgc", "gdi", "dxgi", "repaint"]);
        for route in ["desktop", "mixed", "virtual", "unknown", "window"] {
            assert!(!backends(route, route == "window")?.contains(&"repaint"));
        }
        Ok(())
    }

    #[test]
    fn disconnected_rdp_with_staged_driver_is_not_an_active_monitor() {
        let mut state = json!({"session":2,"console":1,"known":true,"active":false,"unlocked":true,
            "remote":true,"staged":true,"busy":false,"localOutputs":-1,"monitors":1});
        assert!(reconnecting(&state));
        for window in [true, false] {
            assert!(
                plan(&state, window)
                    .unwrap_err()
                    .to_string()
                    .starts_with("SESSION_DISCONNECTED")
            );
        }
        state["active"] = json!(true);
        assert!(!reconnecting(&state));
        assert_eq!(plan(&state, false).unwrap(), Plan::RemoteSession);
        state["unlocked"] = json!(false);
        assert!(!reconnecting(&state));
        for window in [true, false] {
            assert!(
                plan(&state, window)
                    .unwrap_err()
                    .to_string()
                    .starts_with("SESSION_LOCKED")
            );
        }
        state["known"] = json!(false);
        assert!(plan(&state, false).is_err());
    }

    #[test]
    fn invalid_requests_are_rejected_before_display_probe() {
        for invalid in [
            json!({"hwnd":1,"display_index":0}),
            json!({"region":{"x":0,"y":0,"width":-1,"height":5}}),
            json!({"display_index":-1}),
            json!({"max_width":-1}),
            json!({"window_title":"x","region":{}}),
        ] {
            assert!(validate(&invalid).is_err());
        }
    }

    #[test]
    fn pc_use_only_retries_observations() {
        for (name, action) in [
            ("window_app", "list"),
            ("gui_action", "ui_tree"),
            ("clipboard", "get_image"),
            ("clipboard", "get_text"),
        ] {
            assert!(!is_mutation(name, &json!({"action":action})));
        }
        for (name, action) in [
            ("window_app", "launch"),
            ("window_app", "focus"),
            ("window_app", "close"),
            ("gui_action", "click"),
            ("gui_action", "drag"),
            ("gui_action", "hotkey"),
            ("gui_action", "type"),
            ("gui_action", "invoke"),
            ("gui_action", "set_value"),
            ("clipboard", "set_text"),
        ] {
            assert!(is_mutation(name, &json!({"action":action})));
        }
        assert!(reject_stale_input(&Plan::WaitForOutput, false, true).is_err());
        assert!(reject_stale_input(&Plan::Local, true, true).is_err());
        assert!(reject_stale_input(&Plan::RemoteSession, false, true).is_ok());
        assert!(reject_stale_input(&Plan::WaitForOutput, false, false).is_ok());
    }

    #[test]
    fn rdp_transport_accepts_virtual_target_without_overriding_explicit_requests() {
        assert!(compatible_route(&Plan::Local, "virtual", false));
        assert!(compatible_route(&Plan::RemoteSession, "virtual", true));
        assert!(!compatible_route(&Plan::RemoteSession, "rdp", true));
        assert!(compatible_route(&Plan::RemoteSession, "rdp", false));
        assert!(compatible_route(&Plan::RemoteSession, "mixed", false));
        assert!(compatible_route(&Plan::Window, "window", false));
        assert!(!compatible_route(&Plan::Window, "virtual", true));
        assert!(!compatible_route(&Plan::Local, "rdp", false));
    }
}
