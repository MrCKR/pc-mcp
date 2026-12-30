//! A confirmation authorizes one specific stable asset on one live route.
//! Never put the capability, MCP session ID, or tunnel URL in status or audit.
use super::*;

const VALID_FOR: Duration = Duration::from_secs(300);

#[derive(Clone, PartialEq, Eq)]
struct Binding {
    session: String,
    connection: String,
    mode: String,
    dynamic_ngrok: bool,
    origin: String,
    epoch: u64,
    revision: u64,
    tunnel: u64,
    version: String,
    sha256: String,
}
impl Binding {
    fn new(app: &App, cmd: &Command, source: &V, release: &V) -> Self {
        let cfg = app.get();
        Self {
            session: cmd.session_id.clone(),
            connection: s(&source["connection"]).into(),
            mode: s(&cfg["tunnelMode"]).into(),
            dynamic_ngrok: s(&cfg["ngrokDomain"]).is_empty(),
            origin: app.origin(&cfg),
            epoch: cmd.epoch,
            revision: app.revision.load(Ordering::SeqCst),
            tunnel: app.tunnels.generation(),
            version: s(&release["version"]).into(),
            sha256: s(&release["portable"]["sha256"]).into(),
        }
    }
    fn temporary(&self) -> bool {
        // A tunnel can overwrite Host and strip forwarding headers. A main
        // listener with Quick enabled is ambiguous; a dedicated LAN is not.
        self.connection != "lan"
            && (self.mode == "quick"
                || self.mode == "ngrok" && self.dynamic_ngrok
                || url::Url::parse(&self.origin)
                    .ok()
                    .and_then(|u| u.domain().map(str::to_owned))
                    .is_some_and(|host| {
                        [
                            ".trycloudflare.com",
                            ".pinggy-free.link",
                            ".pinggy.link",
                            ".free.pinggy.net",
                        ]
                        .iter()
                        .any(|suffix| host.ends_with(suffix))
                    }))
    }
    fn current(&self, app: &App) -> bool {
        let cfg = app.get();
        cfg["enabled"] == true
            && !app.stop.is_cancelled()
            && self.origin == app.origin(&cfg)
            && self.mode == s(&cfg["tunnelMode"])
            && self.epoch == app.auth_epoch.load(Ordering::SeqCst)
            && self.revision == app.revision.load(Ordering::SeqCst)
            && self.tunnel == app.tunnels.generation()
    }
}

pub(super) struct Approval {
    id: String,
    binding: Binding,
    at: Instant,
}
impl Controls {
    fn challenge(&self, binding: Binding) -> V {
        let id = Uuid::new_v4().simple().to_string();
        let result = json!({"status":"confirmation_required","current_version":VERSION,"latest_version":binding.version,
            "sha256":binding.sha256,"confirmation_id":id,"expires_in":VALID_FOR.as_secs(),
            "warning":"当前公网地址可能在更新重启后变化，导致远程失联。请先征得用户本次明确同意，再在同一会话调用 install。"});
        *self.approval.lock().unwrap() = Some(Approval {
            id,
            binding,
            at: Instant::now(),
        });
        result
    }
    fn consume(&self, binding: &Binding, id: &str) -> Result<()> {
        let mut slot = self.approval.lock().unwrap();
        ensure!(
            slot.as_ref().is_some_and(|v| v.at.elapsed() < VALID_FOR
                && v.binding == *binding
                && config::same(&v.id, id)),
            "INVALID_CONFIRMATION: expired, used or changed session, route or package; request a new confirmation"
        );
        *slot = None;
        Ok(())
    }
}

#[cfg(all(windows, target_arch = "x86_64"))]
pub(super) async fn request(
    app: &App,
    cmd: &mut Command,
    source: &V,
    action: &str,
    confirmation: Option<&str>,
) -> Result<V> {
    let reservation = app.remote.reserve()?;
    let revision = app.revision.load(Ordering::SeqCst);
    let generation = app.tunnels.generation();
    let release = update::check().await?;
    ensure!(
        cmd.valid(app)
            && revision == app.revision.load(Ordering::SeqCst)
            && generation == app.tunnels.generation(),
        "CONNECTION_CHANGED: check again"
    );
    let mut summary = update_summary(&release);
    if release["available"] != true {
        *app.remote.update.lock().unwrap() = summary.clone();
        return Ok(summary);
    }
    ensure!(
        release["canInstall"] == true,
        "NO_VERIFIED_ASSET: use check for the official release page"
    );
    let binding = Binding::new(app, cmd, source, &release);
    ensure!(
        binding.revision == revision && binding.tunnel == generation && binding.current(app),
        "CONNECTION_CHANGED"
    );
    let cached = update::cached(&app.dir, &release);
    ensure!(
        action != "install" || cached,
        "NOT_DOWNLOADED: run download or auto first"
    );
    let download = !cached;
    let mut install = action != "download";
    let mut warning = None;
    if install && (confirmation.is_some() || !binding.temporary()) {
        drop(app.remote.idle(app)?);
    }
    if let Some(id) = confirmation {
        app.remote.consume(&binding, id)?;
    } else if install && binding.temporary() {
        // auto may prepare the package, but can never schedule a restart on
        // this route. Only a later explicit install consumes the approval.
        warning = Some(app.remote.challenge(binding.clone()));
        install = false;
    }
    summary["downloaded"] = json!(cached);
    summary["status"] = json!(if download {
        "downloading"
    } else if install {
        "scheduled"
    } else if warning.is_some() {
        "confirmation_required"
    } else {
        "downloaded"
    });
    summary["progress"] = json!(if cached { 100 } else { 0 });
    let mut reply = warning.unwrap_or_else(|| summary.clone());
    reply["downloaded"] = json!(cached);
    reply["downloading"] = json!(download);
    if !install && !download {
        *app.remote.update.lock().unwrap() = summary;
        return Ok(reply);
    }
    if install {
        reply["status"] = json!("accepted");
        reply["will_restart"] = json!(true);
        reply["delay_ms"] = json!(1000);
    }
    let wait_for_confirmation = reply["status"] == "confirmation_required";
    let weak = cmd.app.clone();
    let trace = source.clone();
    cmd.defer(async move {
        let _reserved = reservation;
        let Some(app) = weak.upgrade() else { return };
        let started = Instant::now();
        let work = async {
            ensure!(binding.current(&app), "CONNECTION_CHANGED");
            if download {
                *app.remote.update.lock().unwrap() = summary.clone();
                update::fetch_update(&app.dir, &binding.version)
                    .await
                    .context("DOWNLOAD_FAILED")?;
                ensure!(update::cached(&app.dir, &release), "PACKAGE_CHANGED");
                summary["downloaded"] = json!(true);
                summary["progress"] = json!(100);
            }
            if !install {
                summary["status"] = json!(if wait_for_confirmation {
                    "confirmation_required"
                } else {
                    "downloaded"
                });
                return Ok::<(), anyhow::Error>(());
            }
            summary["status"] = json!("scheduled");
            *app.remote.update.lock().unwrap() = summary.clone();
            tokio::time::sleep(GRACE).await;
            let _config = app.actions.lock().await;
            let idle = app.remote.idle(&app)?;
            ensure!(binding.current(&app), "CONNECTION_CHANGED");
            app.remote.update.lock().unwrap()["status"] = json!("installing");
            update::install_pinned(&app.dir, &binding.version, &binding.sha256,||binding.current(&app))
                .await
                .context("INSTALL_FAILED")?;
            summary["status"] = json!("restarting");
            app.restart.cancel();
            drop(idle);
            Ok(())
        }
        .await;
        if let Err(e) = &work {
            summary["error"] = json!(e.to_string());
            summary["status"] = json!("failed");
        }
        let mut log = app.audit.lock().unwrap();
        log.push_front(json!({"time":now(),"tool":"mcp_update","client":trace["client"],"source":trace,
            "jobId":"","summary":summary["status"],"ok":work.is_ok(),"durationMs":started.elapsed().as_millis()}));
        log.truncate(60);
        *app.remote.update.lock().unwrap() = summary;
    });
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn approval_is_short_lived_one_use_and_scoped() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let app = App::open(dir.path().into(), config::load(dir.path(), true)?)?;
        let cmd = Command::new(&app, CancellationToken::new(), 0, "test-session");
        let make = || {
            Binding::new(
                &app,
                &cmd,
                &json!({"connection":"public"}),
                &json!({"version":"9.0.0","portable":{"sha256":"b".repeat(64)}}),
            )
        };
        let mut b = make();
        assert!(b.current(&app));
        b.mode = "quick".into();
        assert!(b.temporary());
        b.connection = "lan".into();
        assert!(!b.temporary());
        b.connection = "public".into();
        b.mode = "ngrok".into();
        assert!(b.temporary());
        b.dynamic_ngrok = false;
        assert!(!b.temporary());
        b.mode = "custom".into();
        b.origin = "https://demo.pinggy-free.link".into();
        assert!(b.temporary());
        b.origin = "https://example.org".into();
        assert!(!b.temporary());
        let ask = app.remote.challenge(make());
        let id = s(&ask["confirmation_id"]);
        assert!(!app.remote.status().to_string().contains(id));
        for field in 0..7 {
            let mut other = make();
            match field {
                0 => other.session.push('1'),
                1 => other.origin.push('2'),
                2 => other.epoch += 1,
                3 => other.version.push('1'),
                4 => other.sha256 = "a".repeat(64),
                5 => other.tunnel += 1,
                _ => other.revision += 1,
            }
            assert!(app.remote.consume(&other, id).is_err());
        }
        app.remote.consume(&make(), id)?;
        assert!(app.remote.consume(&make(), id).is_err());
        let ask = app.remote.challenge(make());
        app.remote.approval.lock().unwrap().as_mut().unwrap().at -= VALID_FOR;
        assert!(
            app.remote
                .consume(&make(), s(&ask["confirmation_id"]))
                .is_err()
        );
        Ok(())
    }
}
