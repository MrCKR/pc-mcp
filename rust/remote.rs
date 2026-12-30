//! Remote lifecycle commands are not aliases for the local admin API. Only a
//! single authenticated request may attach a task to its outgoing response.
use super::*;
use std::sync::Weak;
use tokio::sync::{OwnedMutexGuard, OwnedRwLockWriteGuard};

const SUPPORTED: bool = cfg!(all(windows, target_arch = "x86_64"));
const GRACE: Duration = Duration::from_secs(1);

#[derive(Default)]
pub(crate) struct Controls {
    operation: Arc<AsyncMutex<()>>,
    pub activity: Arc<tokio::sync::RwLock<()>>,
    update: Mutex<V>,
    #[cfg(any(all(windows, target_arch = "x86_64"), test))]
    approval: Mutex<Option<Approval>>,
}

impl Controls {
    pub fn reserve(&self) -> Result<OwnedMutexGuard<()>> {
        self.operation
            .clone()
            .try_lock_owned()
            .context("CONTROL_BUSY: another close or update is pending")
    }
    pub fn idle(&self, app: &App) -> Result<OwnedRwLockWriteGuard<()>> {
        let exclusive = self
            .activity
            .clone()
            .try_write_owned()
            .context("CONTROL_BUSY: a tool is still running")?;
        ensure!(
            !app.jobs.has_running(),
            "JOBS_ACTIVE: wait for running jobs"
        );
        ensure!(
            !app.transfers.has_active(),
            "TRANSFERS_ACTIVE: finish or cancel transfers first"
        );
        Ok(exclusive)
    }
    fn status(&self) -> V {
        let mut v = self.update.lock().unwrap().clone();
        if !v.is_object() {
            v = json!({"status":"idle"});
        }
        v["current_version"] = json!(VERSION);
        v["supported"] = json!(SUPPORTED);
        #[cfg(all(windows, target_arch = "x86_64"))]
        if v["status"] == "downloading" {
            v["progress"] = json!(update::pcmcp_update_progress());
        }
        v
    }
}

// Commands waiting in the SSE queue must not keep the server alive. Dropping
// an unsent response releases the reservation and does not perform the action.
pub(crate) struct Command {
    app: Weak<App>,
    session: CancellationToken,
    #[cfg(any(all(windows, target_arch = "x86_64"), test))]
    session_id: String,
    epoch: u64,
    after: Option<tokio::sync::oneshot::Sender<()>>,
}
impl Command {
    pub fn new(app: &Arc<App>, session: CancellationToken, epoch: u64, _id: &str) -> Self {
        Self {
            app: Arc::downgrade(app),
            session,
            epoch,
            after: None,
            #[cfg(any(all(windows, target_arch = "x86_64"), test))]
            session_id: _id.to_owned(),
        }
    }
    fn valid(&self, app: &App) -> bool {
        !self.session.is_cancelled()
            && !app.stop.is_cancelled()
            && self.epoch == app.auth_epoch.load(Ordering::SeqCst)
    }
    pub fn pending(&self) -> bool {
        self.after.is_some()
    }
    // A client can stop reading its SSE stream without closing the socket.
    // Bound how long a queued response can reserve the operation and idle gates.
    fn defer(&mut self, task: impl Future<Output = ()> + Send + 'static) {
        let (send, recv) = tokio::sync::oneshot::channel();
        self.after = Some(send);
        tokio::spawn(async move {
            if let Ok(Ok(())) = tokio::time::timeout(Duration::from_secs(10), recv).await {
                task.await;
            }
        });
    }
    pub fn sent(self) {
        if !self.session.is_cancelled()
            && let Some(action) = self.after
        {
            let _ = action.send(());
        }
    }
}

fn close_patch(cfg: &V, target: &str) -> Result<Option<V>> {
    Ok(match target {
        "master" => (cfg["enabled"] == true).then(|| json!({"enabled":false})),
        "lan" => (!cfg["lanBinding"].is_null()).then(|| json!({"lanBinding":null})),
        "public" => (cfg["tunnelMode"] != "none")
            .then(|| json!({"tunnelMode":"none","preferredTunnelMode":cfg["tunnelMode"]})),
        _ => bail!("target must be master, lan or public"),
    })
}

fn close(app: &App, cmd: &mut Command, source: &V, target: &str) -> Result<V> {
    let revision = app.revision.load(Ordering::SeqCst);
    let Some(patch) = close_patch(&app.get(), target)? else {
        return Ok(json!({"status":"already_closed","target":target}));
    };
    let reserved = app.remote.reserve()?;
    let idle = app.remote.idle(app)?;
    let weak = cmd.app.clone();
    let epoch = cmd.epoch;
    let owner = source.clone();
    let switch = target.to_owned();
    cmd.defer(async move {
        let _held = (reserved, idle);
        tokio::time::sleep(GRACE).await;
        let Some(app) = weak.upgrade() else { return };
        let ok = !app.stop.is_cancelled()
            && epoch == app.auth_epoch.load(Ordering::SeqCst)
            && app.save(&patch, false, Some(revision), false).await.is_ok();
        let mut log = app.audit.lock().unwrap();
        log.push_front(json!({"time":now(),"tool":"mcp_close","client":owner["client"],"source":owner,"jobId":"","summary":format!("{switch}:{}",if ok{"applied"}else{"aborted"}),"ok":ok,"durationMs":1000}));
        log.truncate(60);
    });
    Ok(json!({"status":"accepted","target":target,"delay_ms":1000,
        "may_disconnect":target=="master" || source["connection"]==target}))
}

fn update_summary(release: &V) -> V {
    json!({"current_version":VERSION,"latest_version":release["version"],
        "available":release["available"],"page":release["page"],"download_url":release["downloadUrl"],
        "supported":SUPPORTED,"can_install":release["canInstall"],
        "status":if release["available"]==true{"available"}else{"up_to_date"}})
}

pub(crate) async fn control(
    app: &App,
    name: &str,
    args: &V,
    source: &V,
    command: Option<&mut Command>,
) -> Result<V> {
    let fields = args.as_object().context("Expected arguments object")?;
    let action = s(&args["action"]);
    if name == "mcp_update" {
        ensure!(
            matches!(action, "status" | "check" | "download" | "install" | "auto")
                && fields
                    .keys()
                    .all(|k| k == "action" || action == "install" && k == "confirmation_id"),
            "Invalid mcp_update arguments"
        );
        if let Some(code) = args.get("confirmation_id") {
            ensure!(
                s(code).len() == 32
                    && s(code)
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
                "INVALID_CONFIRMATION"
            );
        }
        match action {
            "status" => return Ok(app.remote.status()),
            "check" => {
                let release = update::check().await?;
                let summary = update_summary(&release);
                #[cfg(all(windows, target_arch = "x86_64"))]
                let summary = {
                    let mut v = summary;
                    v["downloaded"] = json!(update::cached(&app.dir, &release));
                    v
                };
                return Ok(summary);
            }
            _ => ensure!(
                SUPPORTED,
                "MANUAL_UPDATE_ONLY: use check for the official download URL"
            ),
        }
    } else {
        ensure!(
            name == "mcp_close" && fields.len() == 1 && fields.contains_key("target"),
            "mcp_close requires exactly one target"
        );
    }
    let cmd = command
        .filter(|c| c.valid(app) && !c.pending())
        .context("CONTROL_REQUIRES_SESSION: use a single initialized HTTP/SSE request")?;
    #[cfg(all(windows, target_arch = "x86_64"))]
    ensure!(!app.restart.is_cancelled(), "RESTART_PENDING");
    if name == "mcp_close" {
        return close(app, cmd, source, s(&args["target"]));
    }
    #[cfg(all(windows, target_arch = "x86_64"))]
    return windows::request(app, cmd, source, action, args.get("confirmation_id").map(s)).await;
    #[cfg(not(all(windows, target_arch = "x86_64")))]
    bail!("MANUAL_UPDATE_ONLY")
}

#[cfg(any(all(windows, target_arch = "x86_64"), test))]
mod windows;
#[cfg(any(all(windows, target_arch = "x86_64"), test))]
use windows::Approval;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn independent_and_idempotent() -> Result<()> {
        let start = json!({"enabled":true,"tunnelMode":"quick","preferredTunnelMode":"quick","lanBinding":{"name":"fixture"}});
        for (target, key, off) in [
            ("master", "enabled", json!(false)),
            ("lan", "lanBinding", V::Null),
            ("public", "tunnelMode", json!("none")),
        ] {
            let mut expect = start.clone();
            expect[key] = off;
            let mut actual = start.clone();
            actual.as_object_mut().unwrap().extend(
                close_patch(&start, target)?
                    .unwrap()
                    .as_object()
                    .unwrap()
                    .clone(),
            );
            assert_eq!(actual, expect);
            assert_eq!(close_patch(&actual, target)?, None);
        }
        for invalid in ["", "all", "enable", "quit", "master "] {
            assert!(close_patch(&start, invalid).is_err());
        }
        Ok(())
    }
    #[tokio::test]
    async fn discarded_reply_does_not_execute_or_hold_operation() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let app = App::open(dir.path().into(), config::load(dir.path(), true)?)?;
        let mut cmd = Command::new(&app, CancellationToken::new(), 0, "test");
        let reply = close(&app, &mut cmd, &json!({"connection":"public"}), "master")?;
        assert_eq!(reply["status"], "accepted");
        assert!(cmd.pending());
        assert!(app.remote.reserve().is_err());
        drop(cmd);
        tokio::task::yield_now().await;
        assert!(app.remote.reserve().is_ok());
        assert_eq!(app.get()["enabled"], true);
        Ok(())
    }
}
