use super::*;
use std::fs::{self, File, OpenOptions};
fn lock(dir: &Path, name: &str) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(name))?;
    fs2::FileExt::try_lock_exclusive(&file)
        .context("PC-MCP is already running with this profile")?;
    Ok(file)
}
fn flags(args: &[String], mode: &str) -> Result<V> {
    let mut opts = json!({});
    let mut a = args.iter();
    if mode == "tunnel" {
        opts["tunnelMode"] = json!(a.next().context("Expected tunnel mode")?);
    }
    while let Some(flag) = a.next() {
        let mut val = || {
            a.next()
                .with_context(|| format!("Missing value for {flag}"))
        };
        match flag.as_str() {
            "--enable" | "--disable" => opts["enabled"] = json!(flag == "--enable"),
            "--allow-query-key" | "--no-query-key" => {
                opts["allowQueryKey"] = json!(flag == "--allow-query-key")
            }
            "--port" | "--proxy-port" => {
                opts[if flag == "--port" {
                    "port"
                } else {
                    "proxyPort"
                }] = json!(val()?.parse::<u16>()?)
            }
            "--lan" => {
                let v = val()?;
                opts["lanBinding"] = if v == "off" {
                    V::Null
                } else {
                    config::interfaces()
                        .into_iter()
                        .find(|b| s(&b["address"]) == v)
                        .context("No matching private IPv4 adapter")?
                }
            }
            "--random-key" => opts["accessKey"] = json!(config::key()),
            "--force" => {}
            arg => {
                let key = match arg {
                    "--name" => "instanceName",
                    "--key" => "accessKey",
                    "--path" => "endpointPath",
                    "--bind" => "bindHost",
                    "--tunnel" => "tunnelMode",
                    "--public-url" => "publicUrl",
                    "--tunnel-name" => "tunnelName",
                    "--token" if opts["tunnelMode"] == "ngrok" => "ngrokAuthToken",
                    "--token" => "tunnelToken",
                    "--domain" => "ngrokDomain",
                    _ => bail!("Unknown argument: {arg}"),
                };
                opts[key] = json!(val()?);
            }
        }
    }
    if opts["tunnelMode"] == "custom" && opts["publicUrl"].is_string() {
        opts["customPublicUrl"] = opts.as_object_mut().unwrap().remove("publicUrl").unwrap()
    }
    Ok(opts)
}
pub async fn run(args: Vec<String>) -> Result<()> {
    let mode = args
        .first()
        .map(|s| s.trim_start_matches('-'))
        .unwrap_or(if cfg!(windows) { "tray" } else { "serve" });
    let gui = cfg!(windows) && matches!(mode, "tray" | "hidden" | "background");
    let tail = args.get(1..).unwrap_or_default();
    match mode {
        "version" | "V" => {
            println!("PC-MCP {VERSION} {PLATFORM}");
            return Ok(());
        }
        "licenses" => {
            println!("{}", platform::NOTICES);
            return Ok(());
        }
        "help" | "h" => {
            println!(
                "PC-MCP {VERSION}\n--serve [--port N] [--bind ADDRESS] [--lan PRIVATE_IP|off] [--tunnel MODE]\n--stdio | --status | --set [--enable|--disable] [--random-key] [--path PATH]\n--tunnel quick|named|custom|ngrok|tailscale|none [--public-url URL] [--proxy-port N]\n--licenses | --version\nWindows: default tray, --hidden for background tray. Uses PC_MCP_DATA_DIR when set."
            );
            return Ok(());
        }
        "serve" | "stdio" | "status" | "set" | "tunnel" => {}
        _ if gui => {}
        _ => bail!("Unsupported mode; try --help"),
    }
    let dir = config::data_dir()?;
    if !dir.exists() {
        fs::create_dir_all(&dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        }
    }
    let _single = if !matches!(mode, "stdio" | "status") {
        match lock(&dir, "native.lock") {
            Ok(f) => Some(f),
            Err(err) => {
                #[cfg(windows)]
                if gui {
                    platform::show_existing();
                    return Ok(());
                }
                return Err(err);
            }
        }
    } else {
        None
    };
    let mut cfg = {
        let _init = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("config.lock"))?;
        fs2::FileExt::lock_exclusive(&_init)?;
        config::load(&dir, true)?
    };
    if !gui && mode != "stdio" && mode != "status" {
        let patch = flags(tail, mode)?;
        if patch != json!({}) {
            cfg = config::patch(&cfg, &patch)?;
            atomic_json(&dir.join("settings.json"), &cfg)?;
        }
    }
    if matches!(mode, "status" | "set" | "tunnel") {
        println!(
            "PC-MCP {VERSION} · {}\nWeb Console: http://127.0.0.1:{}/__admin/\nAccess Key: {}\nEnabled: {} · Tunnel: {}",
            s(&cfg["instanceName"]),
            cfg["port"],
            s(&cfg["accessKey"]),
            cfg["enabled"],
            s(&cfg["tunnelMode"])
        );
        return Ok(());
    }
    let app = App::open(dir, cfg.clone())?;
    if cfg["enabled"] == true {
        app.hub.configure(&cfg["externalMcps"]).await;
    }
    if mode == "stdio" {
        let r = protocol::stdio(&app).await;
        app.shutdown().await;
        return r;
    }
    let mut ack = app.applied.subscribe();
    let supervisor = tokio::spawn(server::supervise(app.clone()));
    tokio::time::timeout(Duration::from_secs(10), ack.wait_for(|v| *v >= 1)).await??;
    let net = app.network.read().unwrap().clone();
    #[cfg(all(windows, target_arch = "x86_64"))]
    if update::awaiting_startup() {
        ensure!(net["listening"] == true, "Updated service could not start");
    }
    if net["listening"] == true {
        app.tunnels.sync(&cfg, false).await?
    } else if !gui {
        bail!("Bind: {}", s(&net["serverError"]))
    }
    if !gui {
        println!(
            "PC-MCP {VERSION}\nWeb Console: http://127.0.0.1:{}/__admin/\nUse pc-mcp status locally to view the access key.",
            cfg["port"]
        );
    }
    #[cfg(all(windows, target_arch = "x86_64"))]
    if !gui {
        update::startup_ready(&app.dir)?;
    }
    #[cfg(windows)]
    platform::start_display_monitor(app.clone());
    #[cfg(windows)]
    let result = if gui {
        platform::tray(&app)
    } else {
        #[cfg(target_arch = "x86_64")]
        tokio::select! {
            stop=tokio::signal::ctrl_c()=>stop.map_err(Into::into),
            _=app.restart.cancelled()=>Ok(()),
        }
        #[cfg(not(target_arch = "x86_64"))]
        tokio::signal::ctrl_c().await.map_err(Into::into)
    };
    #[cfg(unix)]
    let result: Result<()> = {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
        Ok(())
    };
    app.shutdown().await;
    let _ = supervisor.await;
    result
}
