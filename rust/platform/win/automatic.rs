//! Interpret a machine-wide device snapshot without changing it. Only a verified
//! path on this process's current, unlocked console can carry frame evidence.
use super::*;

#[derive(PartialEq, Eq)]
struct Output {
    session: u32,
    path: String,
    width: u32,
    height: u32,
}

fn positive(n: &V) -> Option<u32> {
    u32::try_from(n.as_u64()?)
        .ok()
        .filter(|v| *v > 0 && *v < u32::MAX)
}

fn local_console(info: &V) -> bool {
    info["localConsole"] == true
        && info["remote"] == false
        && info["active"] == true
        && info["unlocked"] == true
        && positive(&info["session"]).is_some()
        && info["session"] == info["console"]
}

pub(super) fn known_device(info: &V) -> bool {
    matches!(
        (s(&info["driverProvider"]), info["legacyDevice"].as_bool()),
        ("amyuni", Some(false)) | ("mtt-legacy", Some(true))
    ) && info["deviceError"]
        .as_i64()
        .is_some_and(|n| i32::try_from(n).is_ok())
        && [
            "displaySupported",
            "canResumeMonitor",
            "deviceOwned",
            "devicePresent",
            "driverBound",
            "driverStarted",
            "monitorPresent",
            "monitorHealthy",
            "busy",
            "staged",
        ]
        .iter()
        .all(|key| info[*key].is_boolean())
}

fn amyuni_started(info: &V) -> bool {
    known_device(info)
        && info["displaySupported"] == true
        && info["legacyDevice"] == false
        && info["driverProvider"] == "amyuni"
        && info["staged"] == true
        && info["busy"] == false
        && info["devicePresent"] == true
        && info["deviceOwned"] == true
        && info["driverBound"] == true
        && info["driverStarted"] == true
        && info["deviceError"] == 0
}

pub(super) const IDLE_CLOSE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, PartialEq, Eq)]
pub(super) enum AutoCloseReason {
    ServicePaused,
    OtherDisplayPresent,
    IdleTimeout,
}

fn resumable(info: &V) -> bool {
    amyuni_started(info)
        && info["canResumeMonitor"] == true
        && info["monitorPresent"] == false
        && info["monitorHealthy"] == false
}

pub(super) fn can_activate_on_demand(report: &V) -> bool {
    local_console(report)
        && report["localOutputs"] == 0
        && report["otherMonitorPresent"] == false
        && resumable(report)
}

pub(super) fn should_auto_close(
    report: &V,
    service_enabled: bool,
    last_activity: Option<Instant>,
    now: Instant,
    idle_limit: Duration,
) -> Option<AutoCloseReason> {
    if !known_device(report)
        || report["legacyDevice"] == true
        || report["deviceOwned"] != true
        || report["devicePresent"] != true
        || report["driverBound"] != true
        || report["driverStarted"] != true
        || report["monitorPresent"] != true
    {
        return None;
    }
    if !service_enabled {
        return Some(AutoCloseReason::ServicePaused);
    }
    if report["otherMonitorPresent"] == true
        || report["localOutputs"].as_i64().is_some_and(|n| n > 1)
    {
        return Some(AutoCloseReason::OtherDisplayPresent);
    }
    if last_activity.is_some_and(|last| now.saturating_duration_since(last) >= idle_limit) {
        return Some(AutoCloseReason::IdleTimeout);
    }
    None
}

fn output(info: &V, ready: bool) -> Option<Output> {
    if !ready
        || !local_console(info)
        || info["ownedPath"] != true
        || info["localOutputs"] != 1
        || info["monitors"] != 1
    {
        return None;
    }
    Some(Output {
        session: positive(&info["session"])?,
        path: info["outputId"]
            .as_str()
            .filter(|id| !id.trim().is_empty())?
            .into(),
        width: positive(&info["width"])?,
        height: positive(&info["height"])?,
    })
}

fn valid_proof(proof: &V) -> bool {
    proof["ok"] == true
        && proof["dynamic_pixels"] == true
        && proof["control_verified"] == true
        && proof["physical_input"] == false
        && matches!(s(&proof["backend"]), "dxgi" | "wgc")
}

// See deviceProblemExit. Unexpected process failures must not masquerade as
// driver diagnostics. These are numeric Windows values, never child stderr.
pub(super) fn pnp_failure(exit: i32) -> Option<(u8, Option<u32>)> {
    let code = (exit >> 16) as u8;
    if code == 0 {
        return None;
    }
    match exit >> 24 {
        0x50 if exit & 0xffff == 0 => Some((code, None)),
        0x51 => Some((code, Some(0xc000_0000 | (exit as u32 & 0xffff)))),
        _ => None,
    }
}

fn restart(code: i32) -> bool {
    code == 18 || matches!(pnp_failure(code), Some((14, _)))
}

pub(super) fn driver_diagnostic(exit: i32) -> V {
    let mut value = json!({"message":display_error(Some(exit))});
    if restart(exit) {
        value["restart_required"] = json!(true);
    }
    if let Some((code, status)) = pnp_failure(exit) {
        value["pnp_code"] = json!(code);
        if let Some(status) = status {
            value["ntstatus"] = json!(format!("0x{status:08X}"));
        }
    }
    value
}

#[derive(Default)]
pub struct Display {
    output: Option<Output>,
    proof: Option<V>,
    epoch: CancellationToken,
    pub(super) failure: Option<i32>,
    pub(super) resume_error: Option<i32>,
    pub(super) monitor_active: bool,
    pub(super) last_activity: Option<Instant>,
}

impl Display {
    // This token belongs to the observation, never to the PnP device. Even a
    // temporary loss followed by the same path invalidates in-flight results.
    fn invalidate(&mut self) {
        self.epoch.cancel();
        self.epoch = CancellationToken::new();
        self.output = None;
        self.proof = None;
    }

    pub async fn close(&mut self) {
        self.invalidate();
        self.failure = None;
    }

    pub(super) fn touch_activity(&mut self) {
        self.last_activity = Some(Instant::now());
    }

    pub(super) fn candidate(&self) -> Option<CancellationToken> {
        (self.output.is_some() && self.proof.is_none()).then(|| self.epoch.clone())
    }

    pub(super) fn record(&mut self, epoch: &CancellationToken, proof: &V) {
        let Some(current) = &self.output else { return };
        if epoch.is_cancelled() || proof["error"] == "INPUT_BUSY" {
            return;
        }
        let mut evidence =
            json!({"ok":valid_proof(proof),"checked_at_ms":now(),"session":current.session});
        for field in [
            "backend",
            "dynamic_pixels",
            "physical_input",
            "control_verified",
            "error",
        ] {
            if let Some(value) = proof.get(field) {
                evidence[field] = value.clone();
            }
        }
        self.proof = Some(evidence);
    }

    pub(super) fn observe(&mut self, info: &V) -> V {
        let device_ready = amyuni_started(info)
            && info["monitorPresent"] == true
            && info["monitorHealthy"] == true;
        let current = output(info, device_ready);
        if self.output != current {
            self.invalidate();
            self.output = current;
        }
        let code = info["deviceError"]
            .as_i64()
            .and_then(|n| i32::try_from(n).ok());
        self.failure = code.filter(|n| *n != 0);
        let owned = info["deviceOwned"] == true;
        let present = info["devicePresent"] == true;
        let known = known_device(info);
        let legacy = info["legacyDevice"] == true && info["driverProvider"] == "mtt-legacy";
        let owned_monitor = known
            && owned
            && present
            && !legacy
            && info["driverBound"] == true
            && info["driverStarted"] == true
            && info["monitorPresent"] == true;
        self.monitor_active = owned_monitor;
        if !owned_monitor {
            self.last_activity = None;
        } else if self.last_activity.is_none() {
            self.last_activity = Some(Instant::now());
        }
        let interactive = info["active"] == true
            && info["unlocked"] == true
            && info["remote"].is_boolean()
            && info["localConsole"].is_boolean()
            && positive(&info["session"]).is_some();
        let independent = self.output.is_some();
        let verified = self.proof.as_ref().is_some_and(valid_proof);
        let (state, note) = if matches!(code.and_then(pnp_failure), Some((14, _))) {
            (
                "restart-required",
                "Windows 要求重启（Code 14），请安排维护时间。",
            )
        } else if self.failure.is_some_and(restart) {
            ("restart-required", "Windows 要求重启，请安排维护时间。")
        } else if legacy || code == Some(26) {
            ("legacy", "检测到旧版虚拟显示设备，请先显式卸载。")
        } else if info["displaySupported"] == false || code == Some(25) {
            (
                "unsupported",
                "虚拟显示设备需要 Windows 10 2004（内部版本 19041）或更高版本。",
            )
        } else if code == Some(4) || (!owned && present) || info["busy"] == true {
            ("conflict", "其他设备占用驱动，不接管。")
        } else if self.failure.is_some() {
            ("failed", "虚拟显示设备报告错误。")
        } else if !known || owned != present {
            ("waiting", "暂时无法确认设备状态。")
        } else if !present {
            ("missing", "尚未安装虚拟显示设备。")
        } else if info["staged"] != true
            || info["driverBound"] != true
            || info["driverStarted"] != true
        {
            ("waiting", "等待设备绑定并启动驱动。")
        } else if info["monitorPresent"] != true {
            (
                "standby",
                "虚拟显示器已安装，当前默认关闭；仅在无其他显示器且 AI 需要操作桌面时自动开启。",
            )
        } else if !device_ready {
            ("failed", "监视器已枚举，但未正常启动。")
        } else if !independent {
            ("device-ready", "虚拟显示器已开启，当前会话未确认独立本地输出。")
        } else if verified {
            ("on", "独立虚拟屏已开启，空闲 10 分钟或接入其他显示器后自动关闭。")
        } else if self.proof.is_some() {
            ("on", "独立虚拟屏已开启，实屏验证未通过。")
        } else {
            ("on", "独立虚拟屏已开启，空闲 10 分钟或接入其他显示器后自动关闭。")
        };
        // Mirror the native installer's two repairable unbound failures:
        // MissingDriver or CM_PROB_FAILED_INSTALL (PnP Code 28, not exit 28).
        let unbound_repair = owned
            && present
            && (code == Some(3) || matches!(code.and_then(pnp_failure), Some((28, _))));
        let can_resume = interactive && resumable(info);
        let can_install = interactive
            && known
            && !legacy
            && info["busy"] == false
            && info["displaySupported"] == true
            && info["driverBound"] == false
            && info["driverStarted"] == false
            && info["monitorPresent"] == false
            && info["monitorHealthy"] == false
            && (state == "missing" || unbound_repair);
        let can_remove = interactive && known && owned && present;
        let can_close = interactive
            && owned_monitor
            && info["busy"] == false
            && info["displaySupported"] == true
            && info["canCloseMonitor"] == true;
        // Do not infer a usable interactive desktop from a healthy PnP node.
        let desktop_state = if info["active"] == false {
            "inactive"
        } else if info["unlocked"] == false {
            "locked"
        } else if !interactive {
            "unknown"
        } else if info["remote"] == true {
            "remote"
        } else if local_console(info) {
            "local"
        } else {
            "unknown"
        };
        if device_ready || matches!(state, "legacy" | "missing") {
            self.resume_error = None;
        }
        let mut report = json!({"state":state,"note":note,"canInstallDevice":can_install,
            "deviceReady":device_ready,"desktopState":desktop_state,"restartRequired":self.failure.is_some_and(restart),
            "canRemoveDevice":can_remove,"canCloseMonitor":can_close,"independentOutput":independent,
            "verified":verified,"verification":self.proof});
        // Never expose the native path/adapter identity, even in diagnostics.
        for key in [
            "active",
            "remote",
            "unlocked",
            "console",
            "session",
            "consoleLogin",
            "localConsole",
            "localOutputs",
            "monitors",
            "ownedPath",
            "width",
            "height",
            "staged",
            "busy",
            "virtualPreferred",
            "rdpDemand",
            "devicePresent",
            "deviceOwned",
            "driverBound",
            "driverStarted",
            "displaySupported",
            "legacyDevice",
            "driverProvider",
            "canResumeMonitor",
            "monitorPresent",
            "monitorHealthy",
            "otherMonitorPresent",
            "deviceError",
        ] {
            if let Some(value) = info.get(key) {
                report[key] = value.clone();
            }
        }
        if !can_resume && report["canResumeMonitor"] == true {
            report["canResumeMonitor"] = json!(false);
        }
        if let Some(code) = self.failure {
            report["driver_error"] = driver_diagnostic(code);
        }
        if known
            && owned
            && present
            && !legacy
            && !device_ready
            && let Some(code) = self.resume_error
        {
            report["resume_error"] = driver_diagnostic(code);
            if state == "standby" {
                report["note"] = json!(format!(
                    "驱动已待命，上次按需开启虚拟屏失败：{}",
                    display_error(Some(code))
                ));
            }
        }
        report
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headless() -> V {
        // Windows can report one logical desktop on a headless machine.
        json!({"session":2,"console":2,"remote":false,"active":true,"unlocked":true,"localConsole":true,
            "monitors":1,"localOutputs":0,"staged":true,"busy":false,"ownedPath":false,"outputId":"",
            "displaySupported":true,"driverProvider":"amyuni","legacyDevice":false,"canResumeMonitor":false,
            "canCloseMonitor":false,"otherMonitorPresent":false,
            "devicePresent":false,"deviceOwned":false,"driverBound":false,"driverStarted":false,
            "monitorPresent":false,"monitorHealthy":false,"deviceError":0})
    }
    fn connected() -> V {
        let mut info = headless();
        for key in [
            "devicePresent",
            "deviceOwned",
            "driverBound",
            "driverStarted",
            "monitorPresent",
            "monitorHealthy",
            "canCloseMonitor",
            "ownedPath",
        ] {
            info[key] = json!(true);
        }
        info["width"] = json!(1280);
        info["height"] = json!(720);
        info["localOutputs"] = json!(1);
        info["outputId"] = json!("internal-id");
        info
    }
    fn evidence() -> V {
        json!({"ok":true,"dynamic_pixels":true,"backend":"dxgi","physical_input":false,"control_verified":true})
    }

    #[test]
    fn legacy_1909_device_is_removable_but_never_installable() {
        let mut d = Display::default();
        let mut info = headless();
        info["displaySupported"] = json!(false);
        let unsupported = d.observe(&info);
        assert_eq!(unsupported["state"], "unsupported");
        assert_eq!(unsupported["canInstallDevice"], false);
        assert_eq!(unsupported["canRemoveDevice"], false);
        info["devicePresent"] = json!(true);
        info["deviceOwned"] = json!(true);
        info["legacyDevice"] = json!(true);
        info["driverProvider"] = json!("mtt-legacy");
        for supported in [false, true] {
            info["displaySupported"] = json!(supported);
            for code in [0, 26, 0x511f0001, 0x500e0000] {
                info["deviceError"] = json!(code);
                let status = d.observe(&info);
                let expected = if code == 0x500e0000 {
                    "restart-required"
                } else {
                    "legacy"
                };
                assert_eq!(status["state"], expected);
                assert_eq!(status["canInstallDevice"], false);
                assert_eq!(status["canRemoveDevice"], true);
                assert_eq!(status["deviceReady"], false);
                assert_eq!(
                    device_command(&json!({"action":"display_remove"}), &status).unwrap(),
                    Some("--remove-device")
                );
                assert!(device_command(&json!({"action":"display_install"}), &status).is_err());
            }
        }
        info["deviceOwned"] = json!(false);
        assert_eq!(d.observe(&info)["canRemoveDevice"], false);
    }

    fn missing_monitor() -> V {
        let mut info = connected();
        info["canResumeMonitor"] = json!(true);
        info["canCloseMonitor"] = json!(false);
        info["localOutputs"] = json!(0);
        info["monitorPresent"] = json!(false);
        info["monitorHealthy"] = json!(false);
        info["ownedPath"] = json!(false);
        info
    }

    #[test]
    fn actions_require_complete_explicit_device_and_session_evidence() {
        let mut d = Display::default();
        for info in [headless(), missing_monitor(), connected()] {
            for key in [
                "displaySupported",
                "driverProvider",
                "legacyDevice",
                "canResumeMonitor",
                "devicePresent",
                "deviceOwned",
                "driverBound",
                "driverStarted",
                "monitorPresent",
                "monitorHealthy",
                "staged",
                "busy",
                "deviceError",
                "session",
                "active",
                "unlocked",
                "remote",
                "localConsole",
            ] {
                let mut changed = info.clone();
                changed.as_object_mut().unwrap().remove(key);
                let status = d.observe(&changed);
                assert_eq!(status["canInstallDevice"], false, "{key}");
                assert_eq!(status["canRemoveDevice"], false, "{key}");
                assert_eq!(status["canCloseMonitor"], false, "{key}");
                assert_eq!(status["independentOutput"], false, "{key}");
            }
            for provider in ["unknown", "mtt-legacy", "foreign"] {
                let mut changed = info.clone();
                changed["driverProvider"] = json!(provider);
                let status = d.observe(&changed);
                assert_eq!(status["canInstallDevice"], false);
                assert_eq!(status["canRemoveDevice"], false);
                assert_eq!(status["canCloseMonitor"], false);
                assert_eq!(status["deviceReady"], false);
            }
        }
    }

    #[test]
    fn on_demand_activation_requires_standby_amyuni_and_zero_other_displays() {
        let mut d = Display::default();
        let info = missing_monitor();
        let status = d.observe(&info);
        assert_eq!(status["state"], "standby");
        assert_eq!(status["canInstallDevice"], false);
        assert_eq!(status["canRemoveDevice"], true);
        assert_eq!(status["canCloseMonitor"], false);
        assert_eq!(status["deviceReady"], false);
        assert!(can_activate_on_demand(&status));
        for (key, val) in [
            ("displaySupported", json!(false)),
            ("legacyDevice", json!(true)),
            ("driverProvider", json!("mtt-legacy")),
            ("driverProvider", json!("unknown")),
            ("canResumeMonitor", json!(false)),
            ("otherMonitorPresent", json!(true)),
            ("busy", json!(true)),
            ("staged", json!(false)),
            ("devicePresent", json!(false)),
            ("deviceOwned", json!(false)),
            ("driverBound", json!(false)),
            ("driverStarted", json!(false)),
            ("monitorPresent", json!(true)),
            ("monitorHealthy", json!(true)),
            ("deviceError", json!(0x500e0000)),
            ("deviceError", json!(31)),
            ("localConsole", json!(false)),
            ("active", json!(false)),
            ("unlocked", json!(false)),
            ("remote", json!(true)),
            ("console", json!(1)),
            ("localOutputs", json!(1)),
            ("localOutputs", json!(-1)),
        ] {
            for invalid in [val, V::Null] {
                let mut changed = info.clone();
                changed[key] = invalid;
                let blocked = d.observe(&changed);
                assert!(!can_activate_on_demand(&blocked), "{key}");
            }
        }
    }

    #[test]
    fn auto_close_handles_idle_timeout_other_monitors_and_service_pause() {
        let mut d = Display::default();
        let standby = d.observe(&missing_monitor());
        let now = Instant::now();
        assert_eq!(
            should_auto_close(&standby, true, Some(now), now + IDLE_CLOSE_TIMEOUT, IDLE_CLOSE_TIMEOUT),
            None
        );

        let active = d.observe(&connected());
        assert_eq!(active["state"], "on");
        assert_eq!(active["canCloseMonitor"], true);
        assert_eq!(
            should_auto_close(
                &active,
                true,
                Some(now),
                now + IDLE_CLOSE_TIMEOUT - Duration::from_secs(1),
                IDLE_CLOSE_TIMEOUT,
            ),
            None
        );
        assert_eq!(
            should_auto_close(
                &active,
                true,
                Some(now),
                now + IDLE_CLOSE_TIMEOUT,
                IDLE_CLOSE_TIMEOUT,
            ),
            Some(AutoCloseReason::IdleTimeout)
        );
        assert_eq!(
            should_auto_close(&active, false, Some(now), now, IDLE_CLOSE_TIMEOUT),
            Some(AutoCloseReason::ServicePaused)
        );

        let mut with_physical = connected();
        with_physical["otherMonitorPresent"] = json!(true);
        assert_eq!(
            should_auto_close(
                &d.observe(&with_physical),
                true,
                Some(now),
                now,
                IDLE_CLOSE_TIMEOUT,
            ),
            Some(AutoCloseReason::OtherDisplayPresent)
        );

        let mut two_outputs = connected();
        two_outputs["localOutputs"] = json!(2);
        assert_eq!(
            should_auto_close(
                &d.observe(&two_outputs),
                true,
                Some(now),
                now,
                IDLE_CLOSE_TIMEOUT,
            ),
            Some(AutoCloseReason::OtherDisplayPresent)
        );

        d.resume_error = Some(27);
        let failure = d.observe(&missing_monitor());
        assert_eq!(failure["state"], "standby");
        assert_eq!(failure["resume_error"]["message"], display_error(Some(27)));
        d.observe(&connected());
        assert!(d.observe(&missing_monitor())["resume_error"].is_null());
    }

    #[test]
    fn successful_process_exit_is_not_a_device_postcondition() {
        let mut d = Display::default();
        let standby = d.observe(&missing_monitor());
        assert!(confirm_change("--install-driver", Some(0), b"", &standby).is_ok());
        assert!(confirm_change("--close-monitor", Some(0), b"", &standby).is_ok());
        assert!(confirm_change("--remove-device", Some(0), b"", &standby).is_err());
        for code in [7, 25, 26, 27, 28, 29, 30, 31] {
            assert!(confirm_change("--install-driver", Some(code), b"", &standby).is_err());
            assert!(confirm_change("--close-monitor", Some(code), b"", &standby).is_err());
        }
        let active = d.observe(&connected());
        assert!(confirm_change("--install-driver", Some(0), b"", &active).is_err());
        assert!(confirm_change("--close-monitor", Some(0), b"", &active).is_err());
        assert!(confirm_change("--remove-device", Some(0), b"", &active).is_err());

        let mut pending_info = missing_monitor();
        pending_info["deviceError"] = json!(0x500e0000);
        let pending = d.observe(&pending_info);
        assert!(
            confirm_change("--install-driver", Some(0), b"", &pending)
                .unwrap_err()
                .to_string()
                .contains("Code 14")
        );
        let removed = d.observe(&headless());
        assert!(confirm_change("--remove-device", Some(0), b"", &removed).is_ok());
        assert!(confirm_change("--remove-device", Some(11), b"", &removed).is_err());
        assert!(confirm_change("--remove-device", Some(0), b"", &V::Null).is_err());
        assert!(confirm_change("--install-driver", Some(0), b"", &removed).is_err());
        assert!(confirm_change("--close-monitor", Some(0), b"", &removed).is_err());
    }

    #[test]
    fn restart_and_code_31_are_not_a_missing_monitor() {
        let mut info = connected();
        info["remote"] = json!(true);
        let mut d = Display::default();
        for code in [0x500e0000, 18] {
            info["deviceError"] = json!(code);
            let status = d.observe(&info);
            assert_eq!(status["state"], "restart-required");
            assert_eq!(status["driver_error"]["restart_required"], true);
            assert_eq!(status["canInstallDevice"], false);
        }
        info["deviceError"] = json!(0x511f0001);
        let status = d.observe(&info);
        assert_eq!(status["state"], "failed");
        assert_eq!(status["driver_error"]["pnp_code"], 31);
        assert_eq!(status["driver_error"]["ntstatus"], "0xC0000001");
        assert_eq!(status["canInstallDevice"], false);
        assert_eq!(status["canRemoveDevice"], true);
        info["driverBound"] = json!(false);
        info["driverStarted"] = json!(false);
        info["monitorPresent"] = json!(false);
        info["monitorHealthy"] = json!(false);
        assert_eq!(d.observe(&info)["canInstallDevice"], false);
        for code in [3, 0x501c0000, 0x511c0001] {
            info["deviceError"] = json!(code);
            let repair = d.observe(&info);
            assert_eq!(repair["canInstallDevice"], true);
            assert_eq!(repair["canRemoveDevice"], true);
        }
        assert_eq!(pnp_failure(0x501f0000), Some((31, None)));
        for exit in [0, 7, 23, 31, 0x50000000, 0x501f0001, -1] {
            assert_eq!(pnp_failure(exit), None);
        }
    }

    #[test]
    fn device_lifecycle_does_not_depend_on_a_physical_display() {
        let mut d = Display::default();
        let mut info = headless();
        info["remote"] = json!(true);
        info["localConsole"] = json!(false);
        for staged in [false, true] {
            info["staged"] = json!(staged);
            let status = d.observe(&info);
            assert_eq!(status["state"], "missing");
            assert_eq!(status["canInstallDevice"], true);
            assert_eq!(status["canRemoveDevice"], false);
        }
        info["busy"] = json!(true);
        let conflict = d.observe(&info);
        assert_eq!(conflict["state"], "conflict");
        assert_eq!(conflict["canInstallDevice"], false);
        info["devicePresent"] = json!(true);
        assert_eq!(d.observe(&info)["canRemoveDevice"], false);
        info["busy"] = json!(false);
        info["deviceOwned"] = json!(true);
        assert_eq!(d.observe(&info)["state"], "waiting");
        info["driverBound"] = json!(true);
        info["driverStarted"] = json!(true);
        assert_eq!(d.observe(&info)["state"], "standby");
        info["monitorPresent"] = json!(true);
        let unhealthy = d.observe(&info);
        assert_eq!(unhealthy["state"], "failed");
        assert_eq!(unhealthy["deviceReady"], false);
        assert_eq!(unhealthy["canInstallDevice"], false);
        info["monitorHealthy"] = json!(true);
        info["virtualPreferred"] = json!(true);
        assert_eq!(d.observe(&info)["state"], "device-ready");
        assert!(d.candidate().is_none());
        let unknown = d.observe(&V::Null);
        assert_eq!(unknown["state"], "waiting");
        assert_eq!(unknown["canInstallDevice"], false);
        assert_eq!(unknown["canRemoveDevice"], false);
    }

    #[test]
    fn only_a_real_owned_local_output_can_pass() {
        let mut d = Display::default();
        let info = connected();
        for (key, val) in [
            ("localConsole", json!(false)),
            ("active", json!(false)),
            ("unlocked", json!(false)),
            ("remote", json!(true)),
            ("console", json!(1)),
            ("session", json!(0)),
            ("busy", json!(true)),
            ("staged", json!(false)),
            ("ownedPath", json!(false)),
            ("deviceOwned", json!(false)),
            ("devicePresent", json!(false)),
            ("driverBound", json!(false)),
            ("driverStarted", json!(false)),
            ("monitorPresent", json!(false)),
            ("monitorHealthy", json!(false)),
            ("displaySupported", json!(false)),
            ("legacyDevice", json!(true)),
            ("driverProvider", json!("unknown")),
            ("deviceError", json!(6)),
            ("monitors", json!(2)),
            ("localOutputs", json!(-1)),
            ("localOutputs", json!(0)),
            ("localOutputs", json!(2)),
            ("outputId", json!("")),
            ("width", json!(0)),
        ] {
            let mut changed = info.clone();
            changed[key] = val;
            assert_eq!(d.observe(&changed)["independentOutput"], false, "{key}");
            assert!(d.candidate().is_none());
        }
        let mut proof = evidence();
        for method in ["repaint", "uia", "printwindow", "gdi"] {
            proof["backend"] = json!(method);
            assert!(!valid_proof(&proof));
        }
        proof["backend"] = json!("wgc");
        assert!(valid_proof(&proof));
        for key in ["dynamic_pixels", "control_verified", "physical_input", "ok"] {
            let mut bad = proof.clone();
            bad[key] = json!(key == "physical_input");
            assert!(!valid_proof(&bad));
        }
    }

    #[tokio::test]
    async fn loss_or_replacement_clears_evidence_and_cancels_in_flight_check() {
        let mut d = Display::default();
        let info = connected();
        for (key, value) in [
            ("outputId", json!("different")),
            ("width", json!(1920)),
            ("session", json!(3)),
            ("unlocked", json!(false)),
            ("ownedPath", json!(false)),
            ("monitorHealthy", json!(false)),
        ] {
            assert_eq!(d.observe(&info)["state"], "on");
            let epoch = d.candidate().unwrap();
            d.record(&epoch, &json!({"error":"INPUT_BUSY"}));
            assert!(d.candidate().is_some());
            d.record(&epoch, &evidence());
            let status = d.observe(&info);
            assert_eq!(status["verified"], true);
            assert!(!status.to_string().contains("internal-id"));
            assert!(d.candidate().is_none());
            let mut changed = info.clone();
            changed[key] = value;
            if key == "session" {
                changed["console"] = json!(3);
            }
            assert_eq!(d.observe(&changed)["verified"], false);
            d.observe(&info);
            d.record(&epoch, &evidence());
            assert!(d.observe(&info)["verification"].is_null());
        }
        let epoch = d.candidate().unwrap();
        d.close().await;
        assert!(epoch.is_cancelled());
        assert_eq!(d.observe(&info)["verified"], false);
    }
}
