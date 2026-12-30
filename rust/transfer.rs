//! Authenticated MCP control plane. Only a per-transfer bearer grants byte
//! access; the data plane never accepts a filename or the MCP access key.
use super::*;
use crate::files::transfer_io::{self, Download, Upload};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::{sync::Semaphore, task::spawn_blocking};
mod http;

const CHUNK: u64 = 4 * 1024 * 1024;
const TTL: Duration = Duration::from_secs(600);
const RETAIN: Duration = Duration::from_secs(1800);
const MAX_ACTIVE: usize = 16;
const MAX_HISTORY: usize = 128;

// Never put this context in the public audit `source`, which includes
// user-controlled client names and can be returned by the admin API.
#[derive(Clone)]
pub(crate) struct Scope {
    base: String,
    generation: u64,
    closing: CancellationToken,
    session: CancellationToken,
}
impl Scope {
    pub fn for_session(mut self, session: CancellationToken) -> Self {
        self.session = session;
        self
    }
}
tokio::task_local! { pub(crate) static SCOPE:Scope; }

#[derive(Clone, Default)]
pub(crate) struct Transfers(Arc<Registry>);
struct Registry {
    generation: AtomicU64,
    jobs: Mutex<VecDeque<Arc<Job>>>,
    slots: Arc<Semaphore>,
}
impl Default for Registry {
    fn default() -> Self {
        Self {
            generation: AtomicU64::new(0),
            jobs: Mutex::default(),
            slots: Arc::new(Semaphore::new(2)),
        }
    }
}
enum FileTask {
    Upload(Box<Upload>),
    Download(Download),
}
struct Job {
    id: String,
    owner: String,
    scope: Scope,
    filename: String,
    upload: bool,
    size: u64,
    digest: String,
    created: Instant,
    gate: Arc<AsyncMutex<()>>,
    state: Mutex<State>,
}
type FileSlot = Arc<Mutex<Option<FileTask>>>;
struct State {
    phase: &'static str,
    error: Option<&'static str>,
    touched: Instant,
    token: [u8; 32],
    offset: u64,
    last: Option<(u64, u64, String)>,
    file: Option<FileSlot>,
}
impl State {
    fn active(&self) -> bool {
        matches!(self.phase, "waiting" | "transferring")
    }
    fn terminal(&self) -> bool {
        matches!(self.phase, "failed" | "completed" | "cancelled" | "expired")
    }
    fn end(&mut self, phase: &'static str, error: Option<&'static str>) {
        self.phase = phase;
        self.error = error;
        self.touched = Instant::now();
        self.token = [0; 32];
        self.file = None;
    }
    fn rotate(&mut self) -> String {
        let token = format!("tf_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        self.token = Sha256::digest(token.as_bytes()).into();
        self.touched = Instant::now();
        token
    }
    fn accepts(&self, token: &str) -> bool {
        self.active()
            && self.touched.elapsed() < TTL
            && token.len() == 67
            && bool::from(
                self.token
                    .as_slice()
                    .ct_eq(&Sha256::digest(token.as_bytes())),
            )
    }
}
impl Job {
    fn view(&self, st: &State) -> V {
        let elapsed = if st.terminal() {
            st.touched.duration_since(self.created)
        } else {
            self.created.elapsed()
        }
        .as_secs_f64();
        let speed = (st.offset as f64 / elapsed.max(0.001)) as u64;
        let progress = if st.phase == "completed" {
            100.0
        } else if self.size == 0 {
            0.0
        } else {
            (st.offset as f64 * 10000.0 / self.size as f64).floor() / 100.0
        };
        json!({
            "transfer_id": self.id, "action": if self.upload {"upload"} else {"download"},
            "file_name": self.filename, "size": self.size, "sha256": self.digest,
            "chunk_size": CHUNK, "offset": st.offset, "transferred_bytes": st.offset,
            "progress": progress, "bytes_per_second": speed, "status": st.phase,
            "error": st.error, "sha256_verified": st.phase=="completed",
            "expires_in": if st.active(){TTL.saturating_sub(st.touched.elapsed()).as_secs()}else{0},
            "resumable": st.active() && st.touched.elapsed()<RETAIN
        })
    }
    fn ticket(&self, st: &mut State) -> V {
        let token = st.rotate();
        let mut v = self.view(st);
        v["url"] = json!(format!("{}/transfer/{}", self.scope.base, self.id));
        v["method"] = json!(if self.upload { "PUT" } else { "GET" });
        v["token"] = json!(token);
        v["expires_in"] = json!(TTL.as_secs());
        v["protocol"] = json!("pc-mcp-transfer/1");
        v["instructions"] = json!(
            "Use local HTTP, verify this origin, disable redirects. Bearer token in Authorization only. HEAD gives Upload-Offset. PUT raw bytes with Upload-Offset and X-Chunk-SHA256; GET Range: bytes=start-end. Verify total size and SHA-256, then POST JSON {sha256} to url + /finish. Never echo secrets."
        );
        v
    }
    fn revoke(&self) {
        let mut st = self.state.lock().unwrap();
        if !st.terminal() && st.phase != "committing" {
            st.end("cancelled", None);
        }
    }
}

fn hash_value(v: &V) -> Result<String> {
    let h = s(v);
    ensure!(
        h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()),
        "Expected a 64-character SHA-256 value"
    );
    Ok(h.to_ascii_lowercase())
}
fn error_code(e: &anyhow::Error) -> &'static str {
    let msg = e.to_string();
    for code in [
        "FILE_CONFLICT",
        "HASH_MISMATCH",
        "SOURCE_CHANGED",
        "INSUFFICIENT_SPACE",
        "CANCELLED",
    ] {
        if msg.starts_with(code) {
            return code;
        }
    }
    if msg.starts_with("Source file not found") {
        return "SOURCE_NOT_FOUND";
    }
    if msg.starts_with("Invalid") {
        return "INVALID_PATH";
    }
    "TRANSFER_IO_ERROR"
}
impl Transfers {
    pub fn has_active(&self) -> bool {
        self.sweep();
        self.0
            .jobs
            .lock()
            .unwrap()
            .iter()
            .any(|job| !job.state.lock().unwrap().terminal())
    }

    pub fn scope(&self, base: String, closing: CancellationToken) -> Scope {
        Scope {
            base,
            generation: self.0.generation.load(Ordering::SeqCst),
            closing,
            session: CancellationToken::new(),
        }
    }
    fn valid(&self, ctx: &Scope) -> bool {
        !ctx.base.is_empty()
            && !ctx.closing.is_cancelled()
            && !ctx.session.is_cancelled()
            && ctx.generation == self.0.generation.load(Ordering::SeqCst)
    }
    pub fn reset(&self) {
        self.0.generation.fetch_add(1, Ordering::SeqCst);
        let old = std::mem::take(&mut *self.0.jobs.lock().unwrap());
        for job in old {
            job.revoke();
        }
    }
    pub fn disconnect(&self, owner: &str) {
        self.0.jobs.lock().unwrap().retain(|job| {
            if job.owner == owner {
                job.revoke();
                false
            } else {
                true
            }
        });
    }
    pub fn sweep(&self) {
        self.0.jobs.lock().unwrap().retain(|job| {
            if !self.valid(&job.scope) {
                job.revoke();
                return false;
            }
            let mut st = job.state.lock().unwrap();
            if st.active() && st.touched.elapsed() >= RETAIN {
                st.end("expired", None);
            }
            !st.terminal() || st.touched.elapsed() < TTL
        });
    }
    fn lookup(&self, id: &str, base: &str) -> Option<Arc<Job>> {
        self.0
            .jobs
            .lock()
            .unwrap()
            .iter()
            .find(|j| j.id == id && j.scope.base == base && self.valid(&j.scope))
            .cloned()
    }
    pub async fn control(&self, args: &V, owner: &str) -> Result<V> {
        let ctx = SCOPE.try_with(Clone::clone).ok()
            .filter(|c| self.valid(c) && !owner.is_empty())
            .context("TRANSFER_REQUIRES_HTTP: initialize and use the same MCP HTTP or SSE session on a configured endpoint")?;
        self.sweep();
        let action = s(&args["action"]);
        let fields: &[&str] = match action {
            "upload" => &["path", "size", "sha256", "expected_sha256"],
            "download" => &["path"],
            "list" => &[],
            "status" | "cancel" | "resume" => &["transfer_id"],
            _ => bail!("Unsupported transfer action"),
        };
        ensure!(
            args.as_object().is_some_and(|m| m
                .keys()
                .all(|k| k == "action" || fields.contains(&k.as_str()))),
            "Unexpected transfer arguments"
        );
        if matches!(action, "upload" | "download") {
            return self.prepare(args, owner, ctx, action == "upload").await;
        }
        if action == "list" {
            let jobs = self.0.jobs.lock().unwrap();
            let rows: Vec<_> = jobs
                .iter()
                .filter(|j| j.owner == owner && j.scope.base == ctx.base)
                .map(|j| j.view(&j.state.lock().unwrap()))
                .collect();
            return Ok(json!({"transfers":rows}));
        }
        let job = self
            .lookup(s(&args["transfer_id"]), &ctx.base)
            .filter(|j| j.owner == owner)
            .context("TRANSFER_NOT_FOUND")?;
        let mut st = job.state.lock().unwrap();
        match action {
            "resume" => {
                ensure!(
                    st.active() && st.touched.elapsed() < RETAIN,
                    "TRANSFER_CLOSED"
                );
                let _guard = job.gate.try_lock().context("TRANSFER_BUSY")?;
                Ok(job.ticket(&mut st))
            }
            "cancel" => {
                ensure!(
                    st.phase != "committing",
                    "TRANSFER_COMMITTING: check status"
                );
                if !st.terminal() {
                    st.end("cancelled", None);
                }
                Ok(job.view(&st))
            }
            _ => Ok(job.view(&st)),
        }
    }
    async fn prepare(&self, args: &V, owner: &str, ctx: Scope, upload: bool) -> Result<V> {
        let _permit = self
            .0
            .slots
            .clone()
            .try_acquire_owned()
            .context("TRANSFER_BUSY")?;
        let raw = s(&args["path"]).to_owned();
        ensure!(
            !raw.is_empty() && raw.len() <= 32768 && raw.trim() == raw,
            "INVALID_PATH"
        );
        let path = spawn_blocking(move || transfer_io::path(&raw))
            .await?
            .map_err(|e| anyhow::anyhow!(error_code(&e)))?;
        let filename = path
            .file_name()
            .context("INVALID_PATH")?
            .to_string_lossy()
            .into_owned();
        let (file, size, digest) = if upload {
            let size = args["size"]
                .as_u64()
                .filter(|v| *v <= i64::MAX as u64)
                .context("Upload size is required (non-negative integer)")?;
            let digest = hash_value(&args["sha256"])?;
            let expected = match args.get("expected_sha256") {
                None => "missing".into(),
                Some(v) if v == "missing" => "missing".into(),
                Some(v) => hash_value(v)?,
            };
            let file = Upload::open(path, size, expected)
                .await
                .map_err(|e| anyhow::anyhow!(error_code(&e)))?;
            (FileTask::Upload(Box::new(file)), size, digest)
        } else {
            let (file, n, d) = spawn_blocking(move || Download::open(path))
                .await?
                .map_err(|e| anyhow::anyhow!(error_code(&e)))?;
            (FileTask::Download(file), n, d)
        };
        let now = Instant::now();
        let st = State {
            phase: "waiting",
            error: None,
            touched: now,
            token: [0; 32],
            offset: 0,
            last: None,
            file: Some(Arc::new(Mutex::new(Some(file)))),
        };
        let mut jobs = self.0.jobs.lock().unwrap();
        ensure!(self.valid(&ctx), "TRANSFER_CLOSED");
        ensure!(
            jobs.iter()
                .filter(|j| !j.state.lock().unwrap().terminal())
                .count()
                < MAX_ACTIVE,
            "TRANSFER_LIMIT: cancel an unfinished task first"
        );
        if jobs.len() >= MAX_HISTORY
            && let Some(i) = jobs
                .iter()
                .rposition(|j| j.state.lock().unwrap().terminal())
        {
            jobs.remove(i);
        }
        let job = Job {
            id: Uuid::new_v4().simple().to_string(),
            owner: owner.into(),
            scope: ctx,
            filename,
            upload,
            size,
            digest,
            created: now,
            gate: Arc::default(),
            state: Mutex::new(st),
        };
        let ticket = job.ticket(&mut job.state.lock().unwrap());
        jobs.push_front(Arc::new(job));
        Ok(ticket)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn transfer_tickets_expire_rotate_and_retire_without_real_time_waits() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let hub = Transfers::default();
        let ctx = hub.scope(
            "https://example.invalid/prefix".into(),
            CancellationToken::new(),
        );
        let args = json!({"action":"upload","path":dir.path().join("target"),"size":0,"sha256":"a".repeat(64)});
        assert!(hub.control(&args, "A").await.is_err());
        SCOPE
            .scope(ctx.clone(), async {
                let ticket = hub.control(&args, "A").await?;
                let id = s(&ticket["transfer_id"]);
                let job = hub.lookup(id, &ctx.base).unwrap();
                assert!(hub.lookup(id, "https://other.invalid").is_none());
                let token = s(&ticket["token"]);
                {
                    let mut st = job.state.lock().unwrap();
                    assert!(st.accepts(token));
                    st.touched -= TTL;
                    assert!(!st.accepts(token));
                }
                let resume = json!({"action":"resume","transfer_id":id});
                let replacement = hub.control(&resume, "A").await?;
                {
                    let mut st = job.state.lock().unwrap();
                    assert!(!st.accepts(token) && st.accepts(s(&replacement["token"])));
                    st.touched -= RETAIN;
                }
                hub.sweep();
                assert_eq!(job.state.lock().unwrap().phase, "expired");
                assert!(hub.control(&resume, "A").await.is_err());
                assert_eq!(std::fs::read_dir(dir.path())?.count(), 0);
                let next = hub.control(&args, "A").await?;
                ctx.session.cancel();
                assert!(hub.lookup(s(&next["transfer_id"]), &ctx.base).is_none());
                hub.sweep();
                assert_eq!(std::fs::read_dir(dir.path())?.count(), 0);
                Ok(())
            })
            .await
    }
}
