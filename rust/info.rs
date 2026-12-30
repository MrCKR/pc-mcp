//! pc_info returns data, not MCP content. The dispatcher supplies the configured instance name.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, env};
use sysinfo::{Disks, ProcessRefreshKind, ProcessesToUpdate, System};

pub async fn call(args: &Value) -> Result<Value> {
    let args = args.clone();
    tokio::task::spawn_blocking(move || match args["action"].as_str().unwrap_or("summary") {
        "summary" | "" => Ok(summary()),
        "processes" => Ok(processes(args["filter"].as_str().unwrap_or_default())),
        "kill_process" => kill_process(&args),
        action => bail!("Unknown pc_info action: {action}"),
    })
    .await?
}

fn gb(bytes: u64) -> f64 {
    (bytes as f64 / 1073741824.0 * 100.0).round() / 100.0
}

fn drives() -> Vec<Value> {
    let mut result = Vec::new();
    for disk in &Disks::new_with_refreshed_list() {
        let mount = disk.mount_point().to_string_lossy();
        let free = disk.available_space();
        let used = disk.total_space().saturating_sub(free);
        if cfg!(windows) {
            result.push(
                json!({"Name": mount.trim_end_matches([':', '\\']), "Root": mount,
                "UsedGB": gb(used), "FreeGB": gb(free)}),
            );
        } else {
            let fs = disk.name().to_string_lossy();
            if mount != "/"
                && matches!(
                    fs.as_ref(),
                    "tmpfs" | "devtmpfs" | "squashfs" | "udev" | "efivarfs"
                )
            {
                continue;
            }
            result.push(
                json!({"mount": mount, "filesystem": fs, "used_gb": gb(used), "free_gb": gb(free)}),
            );
        }
    }
    if !cfg!(windows) && result.is_empty() {
        result.push(json!({"mount": "/"}));
    }
    result
}

fn summary() -> Value {
    let mut system = System::new();
    system.refresh_memory();
    system.refresh_cpu_list(sysinfo::CpuRefreshKind::nothing());
    let hostname = System::host_name().unwrap_or_default();
    let mut addresses = Vec::new();
    for interface in if_addrs::get_if_addrs().unwrap_or_default() {
        let ip = interface.ip();
        if ip.is_ipv4() && !ip.is_loopback() {
            addresses.push(json!({"interface": interface.name, "address": ip.to_string()}));
        }
    }
    let mut result = json!({
        "instance_name": hostname, "hostname": hostname,
        "platform": if cfg!(windows) { "win32" } else { env::consts::OS },
        "release": System::kernel_version().unwrap_or_default(),
        "user": env::var(if cfg!(windows) {"USERNAME"} else {"USER"}).or_else(|_| env::var("LOGNAME")).unwrap_or_default(),
        "home_dir": env::home_dir().unwrap_or_default().to_string_lossy(),
        "cpu_cores": system.cpus().len(),
        "cpu_model": system.cpus().first().map(|cpu| cpu.brand()).unwrap_or_default(),
        "total_ram_gb": gb(system.total_memory()), "free_ram_gb": gb(system.free_memory()),
        "uptime_hours": (System::uptime() as f64 / 36.0).round() / 100.0,
        "ipv4": addresses, "drives": drives(),
    });
    #[cfg(windows)]
    {
        result["screensaverActive"] = screensaver_active();
    }
    #[cfg(not(windows))]
    {
        result["screensaverActive"] = Value::Null;
    }
    result
}

#[cfg(windows)]
fn screensaver_active() -> Value {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SPI_GETSCREENSAVERRUNNING, SystemParametersInfoW,
    };
    let mut active = 0u32;
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_GETSCREENSAVERRUNNING,
            0,
            &mut active as *mut u32 as *mut _,
            0,
        )
    } != 0;
    if ok { json!(active != 0) } else { Value::Null }
}

#[cfg(windows)]
fn window_titles() -> HashMap<u32, String> {
    use windows_sys::Win32::{Foundation::HWND, UI::WindowsAndMessaging::*};
    unsafe extern "system" fn visit(hwnd: HWND, context: isize) -> i32 {
        // EnumWindows invokes this callback synchronously, with our exclusive map borrow.
        unsafe {
            if IsWindowVisible(hwnd) == 0 || !GetWindow(hwnd, GW_OWNER).is_null() {
                return 1;
            }
            let mut pid = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            let titles = &mut *(context as *mut HashMap<u32, String>);
            if let std::collections::hash_map::Entry::Vacant(entry) = titles.entry(pid) {
                let mut text = [0u16; 4096];
                let n = GetWindowTextW(hwnd, text.as_mut_ptr(), text.len() as i32);
                if n > 0 {
                    entry.insert(String::from_utf16_lossy(&text[..n as usize]));
                }
            }
        }
        1
    }
    let mut titles = HashMap::new();
    unsafe {
        EnumWindows(
            Some(visit),
            (&mut titles as *mut HashMap<u32, String>) as isize,
        );
    }
    titles
}

fn process_snapshot(kind: ProcessRefreshKind) -> System {
    let mut system = System::new();
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, kind.without_tasks());
    system
}

fn display_name(name: &str) -> &str {
    if cfg!(windows) && name.to_ascii_lowercase().ends_with(".exe") {
        &name[..name.len() - 4]
    } else {
        name
    }
}

fn processes(filter: &str) -> Value {
    let filter = filter.trim().to_lowercase();
    let kind = ProcessRefreshKind::nothing().with_memory();
    #[cfg(not(windows))]
    let kind = kind.with_cmd(sysinfo::UpdateKind::Always);
    let system = process_snapshot(kind);
    #[cfg(windows)]
    let titles = window_titles();
    #[cfg(not(windows))]
    let titles = HashMap::<u32, String>::new();
    let mut processes: Vec<_> = system.processes().values().collect();
    processes.sort_unstable_by_key(|p| (std::cmp::Reverse(p.memory()), p.pid()));
    let mut result = Vec::new();
    for p in processes {
        let id = p.pid().as_u32();
        let name = p.name().to_string_lossy();
        let title = titles.get(&id).map(String::as_str).unwrap_or_default();
        let command = p.cmd().join(std::ffi::OsStr::new(" "));
        let command = command.to_string_lossy();
        if !filter.is_empty()
            && ![name.as_ref(), title, command.as_ref()]
                .iter()
                .any(|s| s.to_lowercase().contains(&filter))
        {
            continue;
        }
        let mut row = json!({"Id": id, "ProcessName": display_name(&name),
            "MemoryMB": (p.memory() as f64 / 1048576.0 * 10.0).round() / 10.0,
            "MainWindowTitle": title});
        if !cfg!(windows) {
            row["Command"] = json!(command);
        }
        result.push(row);
        if result.len() == 80 {
            break;
        }
    }
    Value::Array(result)
}

enum Target<'a> {
    Pid(u32),
    Name(&'a str),
}

fn target(args: &Value) -> Result<Target<'_>> {
    if let Some(value) = args.get("pid") {
        let pid = value
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .context("Invalid pid")?;
        // Never pass 0 or a negative value to kill(2): those signal entire process groups.
        ensure!(
            pid > 0 && (cfg!(windows) || pid <= i32::MAX as u32),
            "Invalid pid"
        );
        return Ok(Target::Pid(pid));
    }
    let name = args["process_name"]
        .as_str()
        .context("Provide pid or process_name for kill_process.")?
        .trim();
    ensure!(!name.is_empty(), "process_name cannot be empty.");
    Ok(Target::Name(name))
}

fn kill_process(args: &Value) -> Result<Value> {
    let target = target(args)?;
    let system = process_snapshot(ProcessRefreshKind::nothing());
    let mut selected = Vec::new();
    for p in system.processes().values() {
        let matches = match target {
            Target::Pid(pid) => p.pid().as_u32() == pid,
            Target::Name(name) if cfg!(windows) => {
                display_name(&p.name().to_string_lossy()).eq_ignore_ascii_case(display_name(name))
            }
            Target::Name(name) => p.name() == std::ffi::OsStr::new(name),
        };
        if matches && p.pid().as_u32() != 0 {
            selected.push(p);
        }
    }
    #[cfg(windows)]
    let killed = kill_trees(&system, selected);
    #[cfg(not(windows))]
    let killed = selected.into_iter().filter(|p| p.kill()).count();
    match target {
        Target::Pid(pid) => {
            ensure!(killed != 0, "Failed to kill PID {pid}");
            Ok(json!({"killed": true, "pid": pid}))
        }
        Target::Name(name) => {
            ensure!(killed != 0, "No matching process killed for \"{name}\"");
            Ok(json!({"killed": true, "process_name": name}))
        }
    }
}

#[cfg(windows)]
fn kill_trees<'a>(system: &'a System, mut targets: Vec<&'a sysinfo::Process>) -> usize {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenProcess, PROCESS_TERMINATE, TerminateProcess},
    };
    // Match taskkill /T without spawning taskkill.exe. Ignore stale parent IDs reused by newer processes.
    let mut children: HashMap<_, Vec<_>> = HashMap::new();
    for p in system.processes().values() {
        if let Some(parent) = p.parent() {
            children.entry(parent).or_default().push(p);
        }
    }
    let mut roots: std::collections::HashSet<_> = targets.iter().map(|p| p.pid()).collect();
    let mut seen = std::collections::HashSet::new();
    let mut killed = 0;
    while let Some(p) = targets.pop() {
        if !seen.insert(p.pid()) {
            continue;
        }
        if let Some(group) = children.remove(&p.pid()) {
            targets.extend(
                group
                    .into_iter()
                    .filter(|child| child.start_time() >= p.start_time()),
            );
        }
        // The handle is owned here and closed on either TerminateProcess result.
        unsafe {
            let handle = OpenProcess(PROCESS_TERMINATE, 0, p.pid().as_u32());
            if !handle.is_null() {
                if TerminateProcess(handle, 1) != 0 && roots.remove(&p.pid()) {
                    killed += 1;
                }
                CloseHandle(handle);
            }
        }
    }
    killed
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invalid_pids_never_fall_back_to_name_or_group_signals() {
        for pid in [
            json!(0),
            json!(-1),
            json!(4294967296u64),
            json!(1.5),
            json!("0"),
            Value::Null,
        ] {
            assert!(target(&json!({"pid":pid, "process_name":"demo"})).is_err());
        }
        assert!(target(&json!({"process_name":"   "})).is_err());
        assert!(matches!(
            target(&json!({"process_name":" demo "})).unwrap(),
            Target::Name("demo")
        ));
    }
    #[tokio::test]
    async fn invalid_action_is_an_error() {
        assert!(call(&json!({"action":"no_such_action"})).await.is_err());
    }
    #[test]
    fn gib_rounded_to_two_places() {
        assert_eq!(gb(1100 * 1024 * 1024), 1.07);
    }
}
