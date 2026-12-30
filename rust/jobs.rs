//! Shared shell jobs. The monitor owns the child independently of the HTTP/stdio
//! request; dropping a request must not kill a command or consume another read.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    env,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    sync::{Notify, mpsc},
    time::timeout,
};
use uuid::Uuid;

// Keep this guard alongside its child: dropping the guard terminates the tree.
pub(crate) use platform::{Tree as ProcessTree, spawn as spawn_tree};

const TAIL: usize = 2 * 1024 * 1024;
const MAX_FINISHED: usize = 48;
const MAX_READERS: usize = 64;
type Positions = (u64, u64);

// Protocol offsets are absolute JS string lengths, not byte or scalar counts.
#[derive(Default)]
struct Log {
    data: VecDeque<u16>,
    total: u64,
}

impl Log {
    fn append(&mut self, text: &str) {
        let n = text.encode_utf16().count();
        self.total += n as u64;
        let trim = (self.data.len() + n).saturating_sub(TAIL);
        self.data.drain(..trim.min(self.data.len()));
        self.data
            .extend(text.encode_utf16().skip(n.saturating_sub(TAIL)));
        if matches!(self.data.front(), Some(0xdc00..=0xdfff)) {
            self.data.pop_front();
        }
    }

    fn first(&self) -> u64 {
        self.total - self.data.len() as u64
    }

    fn offset(&self, args: &Value, key: &str, default: u64) -> Result<u64> {
        let Some(value) = args.get(key) else {
            return Ok(default);
        };
        let Some(n) = value.as_f64().filter(|n| {
            n.fract() == 0.0
                && *n >= 0.0
                && *n <= 9_007_199_254_740_991.0
                && *n <= self.total as f64
        }) else {
            bail!("{key} must be an integer between 0 and {}.", self.total);
        };
        let pos = n as u64;
        let i = pos.saturating_sub(self.first()) as usize;
        ensure!(
            !matches!(self.data.get(i), Some(0xdc00..=0xdfff)),
            "{key} splits a UTF-16 surrogate pair."
        );
        Ok(pos)
    }

    fn read(&mut self, from: u64) -> String {
        let i = from.saturating_sub(self.first()) as usize;
        String::from_utf16_lossy(&self.data.make_contiguous()[i..])
    }
}

// A pipe read may split a character. Prefer UTF-8; once an invalid sequence is
// seen, stream GB18030 through the end of that line (including split CP936 pairs).
#[derive(Default)]
struct Decoder {
    pending: Vec<u8>,
    gb: Option<encoding_rs::Decoder>,
    started: bool,
}

impl Decoder {
    fn decode(&mut self, bytes: &[u8], eof: bool) -> String {
        let mut out = String::with_capacity(bytes.len());
        for line in bytes
            .split_inclusive(|b| *b == b'\n')
            .chain(eof.then_some(&[][..]))
        {
            let last = eof || line.ends_with(b"\n");
            self.pending.extend_from_slice(line);
            if self.gb.is_none() {
                match std::str::from_utf8(&self.pending) {
                    Ok(s) => {
                        out.push_str(s);
                        self.pending.clear();
                        continue;
                    }
                    Err(e) if !last && e.error_len().is_none() => {
                        let end = e.valid_up_to();
                        out.push_str(std::str::from_utf8(&self.pending[..end]).unwrap());
                        self.pending.drain(..end);
                        continue;
                    }
                    Err(_) => {}
                }
            }
            let gb = self
                .gb
                .get_or_insert_with(|| encoding_rs::GB18030.new_decoder_without_bom_handling());
            out.reserve(gb.max_utf8_buffer_length(self.pending.len()).unwrap());
            let (_, used, _) = gb.decode_to_string(&self.pending, &mut out, last);
            debug_assert_eq!(used, self.pending.len());
            self.pending.clear();
            if last {
                self.gb = None;
            }
        }
        if !self.started && !out.is_empty() {
            self.started = true;
            if out.starts_with('\u{feff}') {
                out.remove(0);
            }
        }
        out
    }
}

struct Running {
    // Dropping the last job handle / process group guard terminates the tree.
    _tree: ProcessTree,
    stdin: mpsc::Sender<String>,
}

struct State {
    running: Option<Running>,
    status: &'static str,
    ended: Option<Instant>,
    exit_code: Option<i32>,
    error: Option<String>,
    out: Log,
    err: Log,
    cursors: VecDeque<(String, Positions)>,
}

impl State {
    fn positions(&self) -> Positions {
        (self.out.total, self.err.total)
    }

    fn save(&mut self, reader: &str) {
        if reader.is_empty() {
            return;
        }
        self.cursors.retain(|(id, _)| id != reader);
        self.cursors
            .push_back((reader.to_owned(), self.positions()));
        if self.cursors.len() > MAX_READERS {
            self.cursors.pop_front();
        }
    }

    fn finish(&mut self, status: &'static str) {
        self.running = None;
        self.ended = Some(Instant::now());
        self.status = status;
    }
}

struct Job {
    id: String,
    pid: Option<u32>,
    source: Value,
    command: String,
    cwd: PathBuf,
    started_at: u128,
    start: Instant,
    state: Mutex<State>,
    changed: Notify,
}

impl Job {
    fn duration(&self, state: &State) -> u128 {
        state
            .ended
            .unwrap_or_else(Instant::now)
            .duration_since(self.start)
            .as_millis()
    }

    fn summary(&self) -> Value {
        let s = self.state.lock().unwrap();
        json!({"job_id": self.id, "source": self.source, "pid": self.pid,
            "status": s.status, "command": self.command, "cwd": self.cwd.to_string_lossy(),
            "exit_code": s.exit_code, "started_at": self.started_at, "duration_ms": self.duration(&s),
            "stdout_length": s.out.data.len(), "stderr_length": s.err.data.len()})
    }

    // Some(wait) denotes shell_exec, None denotes a job_manage read.
    fn response(&self, s: &mut State, from: Positions, wait: Option<u64>) -> Value {
        let mut result = json!({"job_id": self.id, "source": self.source, "pid": self.pid,
            "duration_ms": self.duration(s), "next_offset": s.out.total, "next_stderr_offset": s.err.total,
            "earliest_offset": s.out.first(), "earliest_stderr_offset": s.err.first(),
            "stdout_truncated": from.0 < s.out.first(), "stderr_truncated": from.1 < s.err.first()});
        if wait.is_some() {
            result["cwd"] = json!(self.cwd.to_string_lossy());
        }
        if let Some(ms) = wait.filter(|_| s.running.is_some()) {
            result["status"] = json!("running_in_background");
            result["partial_stdout"] = Value::String(s.out.read(from.0));
            result["partial_stderr"] = Value::String(s.err.read(from.1));
            result["message"] = Value::String(format!(
                "Command exceeded {ms}ms wait window and is still running in the background (not killed). Poll with job_manage(action=\"output\", job_id=\"{}\").",
                self.id
            ));
        } else {
            result["status"] = json!(s.status);
            result["exit_code"] = json!(s.exit_code);
            result["stdout"] = Value::String(s.out.read(from.0));
            result["stderr"] = Value::String(s.err.read(from.1));
            if let Some(error) = &s.error {
                result["error"] = json!(error);
            }
        }
        result
    }

    async fn output(&self, args: &Value, reader: &str) -> Result<Value> {
        let explicit = args.get("offset").is_some() || args.get("stderr_offset").is_some();
        let full = !explicit && args["incremental"] == false;
        let track = !explicit && !full && !reader.is_empty();
        let wait = wait_ms(args, 0, 25_000);
        // Register and snapshot under the same lock. Concurrent long polls for
        // the same session each read from their own original positions.
        let (from, pending) = {
            let s = self.state.lock().unwrap();
            let cursor = s
                .cursors
                .iter()
                .find(|(id, _)| track && id == reader)
                .map_or((0, 0), |(_, p)| *p);
            let from = (
                s.out.offset(args, "offset", cursor.0)?,
                s.err.offset(args, "stderr_offset", cursor.1)?,
            );
            let poll = wait > 0 && s.running.is_some() && (full || from == s.positions());
            (from, poll.then(|| self.changed.notified()))
        };
        if let Some(notified) = pending {
            let _ = timeout(Duration::from_millis(wait), notified).await;
        }
        let mut s = self.state.lock().unwrap();
        if track {
            s.save(reader);
        }
        Ok(self.response(&mut s, from, None))
    }

    fn input(&self, args: &Value) -> Result<Value> {
        let text = args["input"].as_str().unwrap_or_default();
        let s = self.state.lock().unwrap();
        let msg = || format!("Job {} is not running or stdin is closed.", self.id);
        let running = s.running.as_ref().with_context(msg)?;
        match running.stdin.try_send(text.to_owned()) {
            Ok(()) => Ok(json!({"job_id": self.id, "written_bytes": text.len()})),
            Err(mpsc::error::TrySendError::Closed(_)) => bail!(msg()),
            Err(mpsc::error::TrySendError::Full(_)) => {
                bail!("Job {} stdin buffer is full.", self.id)
            }
        }
    }

    fn kill(&self) -> Value {
        let mut s = self.state.lock().unwrap();
        if s.running.is_some() {
            s.finish("killed");
            self.changed.notify_waiters();
        }
        json!({"job_id": self.id, "status": s.status, "pid": self.pid})
    }

    async fn pump(&self, mut pipe: impl AsyncRead + Unpin, stderr: bool) {
        let mut decoder = Decoder::default();
        let mut bytes = vec![0; 16 * 1024];
        loop {
            let n = match pipe.read(&mut bytes).await {
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    self.state.lock().unwrap().error = Some(e.to_string());
                    0
                }
            };
            let text = decoder.decode(&bytes[..n], n == 0);
            if !text.is_empty() {
                let mut s = self.state.lock().unwrap();
                if stderr {
                    s.err.append(&text);
                } else {
                    s.out.append(&text);
                }
                self.changed.notify_waiters();
            }
            if n == 0 {
                break;
            }
        }
    }

    async fn monitor(&self, mut child: Child) {
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        // Drain both pipes before publishing a terminal status. Keeping the
        // leader unreaped until EOF also pins the process group during reads.
        tokio::join!(self.pump(stdout, false), self.pump(stderr, true));
        let result = child.wait().await;
        let mut s = self.state.lock().unwrap();
        match result {
            Ok(exit) => s.exit_code = exit.code(),
            Err(e) => s.error = Some(e.to_string()),
        }
        if s.running.is_some() {
            let ok = s.exit_code == Some(0) && s.error.is_none();
            s.finish(if ok { "completed" } else { "failed" });
        }
        self.changed.notify_waiters();
    }
}

#[derive(Default)]
struct Registry {
    jobs: Vec<Arc<Job>>,
    stopped: bool,
}

impl Registry {
    fn prune(&mut self) {
        if self.jobs.len() <= MAX_FINISHED {
            return;
        }
        let mut ended: Vec<_> = self
            .jobs
            .iter()
            .filter_map(|job| job.state.lock().unwrap().ended.map(|t| (t, job.id.clone())))
            .collect();
        if ended.len() > MAX_FINISHED {
            ended.sort_by_key(|(t, _)| *t);
            ended.truncate(ended.len() - MAX_FINISHED);
            self.jobs
                .retain(|job| !ended.iter().any(|(_, id)| *id == job.id));
        }
    }
}

#[derive(Default)]
pub struct Jobs {
    registry: Arc<Mutex<Registry>>,
}

impl Jobs {
    pub fn has_running(&self) -> bool {
        self.registry
            .lock()
            .unwrap()
            .jobs
            .iter()
            .any(|j| j.state.lock().unwrap().running.is_some())
    }

    pub fn new() -> Self {
        Self::default()
    }

    pub async fn call(
        &self,
        name: &str,
        args: &Value,
        source: &Value,
        default_wait_ms: u64,
    ) -> Result<Value> {
        let reader = source["session"].as_str().unwrap_or_default();
        if name == "shell_exec" {
            let ms = if args["background"] == true {
                0
            } else {
                wait_ms(args, default_wait_ms, 55_000)
            };
            return self.exec(args, source, reader, ms).await;
        }
        ensure!(name == "job_manage", "Unknown tool: {name}");
        let action = args["action"].as_str().unwrap_or("undefined");
        match action {
            "list" => {
                let jobs = self.registry.lock().unwrap().jobs.clone();
                return Ok(json!({"jobs": jobs.iter().map(|j| j.summary()).collect::<Vec<_>>()}));
            }
            "output" | "stdin" | "kill" => {}
            _ => bail!("Unknown job_manage action: {action}"),
        }
        let id = args["job_id"].as_str().unwrap_or("undefined");
        let job = self
            .registry
            .lock()
            .unwrap()
            .jobs
            .iter()
            .find(|job| job.id == id)
            .cloned()
            .with_context(|| format!("Job not found: {id}"))?;
        match action {
            "output" => job.output(args, reader).await,
            "stdin" => job.input(args),
            _ => {
                let result = job.kill();
                self.registry.lock().unwrap().prune();
                Ok(result)
            }
        }
    }

    async fn exec(&self, args: &Value, source: &Value, reader: &str, ms: u64) -> Result<Value> {
        ensure!(
            !self.registry.lock().unwrap().stopped,
            "Job manager has shut down."
        );
        let command = args["command"].as_str().context("command is required.")?;
        let cwd = workdir(args)?;
        let shell = args["shell"]
            .as_str()
            .unwrap_or("auto")
            .to_ascii_lowercase();
        let mut cmd = platform::command(&shell, command);
        cmd.current_dir(&cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if env::var_os("PYTHONIOENCODING").is_none() {
            cmd.env("PYTHONIOENCODING", "utf-8");
        }
        let start = Instant::now();
        let started_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let (tx, mut rx) = mpsc::channel::<String>(64);
        let (child, running, error) = match spawn_tree(cmd) {
            Ok((child, tree)) => (
                Some(child),
                Some(Running {
                    _tree: tree,
                    stdin: tx,
                }),
                None,
            ),
            Err(e) => (None, None, Some(format!("{e:#}"))),
        };
        let job = Arc::new(Job {
            id: format!("job_{}", &Uuid::new_v4().simple().to_string()[..10]),
            pid: child.as_ref().and_then(Child::id),
            source: source.clone(),
            command: String::from_utf16_lossy(
                &command.encode_utf16().take(300).collect::<Vec<_>>(),
            ),
            cwd,
            start,
            started_at,
            changed: Notify::new(),
            state: Mutex::new(State {
                running,
                status: if child.is_some() { "running" } else { "failed" },
                ended: None,
                exit_code: None,
                error,
                out: Log::default(),
                err: Log::default(),
                cursors: VecDeque::new(),
            }),
        });
        let Some(mut child) = child else {
            return Ok(job.response(&mut job.state.lock().unwrap(), (0, 0), Some(ms)));
        };
        // A zero-window handoff is always a background job, even when an
        // extremely short command finishes before the caller is scheduled again.
        let immediate = (ms == 0).then(|| {
            let mut s = job.state.lock().unwrap();
            s.save(reader);
            job.response(&mut s, (0, 0), Some(ms))
        });
        {
            let mut registry = self.registry.lock().unwrap();
            ensure!(!registry.stopped, "Job manager has shut down.");
            registry.jobs.push(job.clone());
        }
        let mut stdin = child.stdin.take().unwrap();
        tokio::spawn(async move {
            while let Some(input) = rx.recv().await {
                if stdin.write_all(input.as_bytes()).await.is_err() || stdin.flush().await.is_err()
                {
                    break;
                }
            }
        });
        let registry = self.registry.clone();
        let monitor = job.clone();
        tokio::spawn(async move {
            monitor.monitor(child).await;
            registry.lock().unwrap().prune();
        });
        if let Some(result) = immediate {
            return Ok(result);
        }
        let _ = timeout(Duration::from_millis(ms), async {
            loop {
                let changed = job.changed.notified();
                if job.state.lock().unwrap().running.is_none() {
                    break;
                }
                changed.await;
            }
        })
        .await;
        let result = {
            let mut s = job.state.lock().unwrap();
            if s.running.is_some() {
                s.save(reader);
            }
            job.response(&mut s, (0, 0), Some(ms))
        };
        if result["status"] != "running_in_background" {
            self.registry
                .lock()
                .unwrap()
                .jobs
                .retain(|j| j.id != job.id);
        }
        Ok(result)
    }

    pub fn shutdown(&self) {
        let jobs = {
            let mut registry = self.registry.lock().unwrap();
            registry.stopped = true;
            std::mem::take(&mut registry.jobs)
        };
        for job in jobs {
            job.kill();
        }
    }
}

impl Drop for Jobs {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn wait_ms(args: &Value, default: u64, max: u64) -> u64 {
    args["wait_ms"]
        .as_f64()
        .map_or(default, |n| n as u64)
        .min(max)
}

fn workdir(args: &Value) -> Result<PathBuf> {
    let home = || env::home_dir().context("Cannot determine user home directory.");
    ensure!(
        args["cwd"].is_null() || args["cwd"].is_string(),
        "Path is required."
    );
    let cwd = match args["cwd"].as_str().unwrap_or_default().trim() {
        "" | "~" => home()?,
        p if p.starts_with("~/") || p.starts_with("~\\") => {
            home()?.join(p[2..].trim_start_matches(['/', '\\']))
        }
        p if cfg!(windows)
            && p.len() == 2
            && p.as_bytes()[0].is_ascii_alphabetic()
            && p.ends_with(':') =>
        {
            PathBuf::from(format!("{p}\\"))
        }
        p => PathBuf::from(p),
    };
    let path = std::path::absolute(cwd)?;
    ensure!(
        path.exists(),
        "Working directory does not exist: {}",
        path.display()
    );
    ensure!(
        path.is_dir(),
        "Working directory path is not a directory: {}",
        path.display()
    );
    Ok(path)
}

#[cfg(unix)]
mod platform {
    use super::*;

    pub fn command(shell: &str, script: &str) -> Command {
        if shell == "pwsh" {
            let mut cmd = Command::new("pwsh");
            cmd.args(["-NoLogo", "-NoProfile", "-Command", script]);
            return cmd;
        }
        let bin = if std::path::Path::new("/bin/bash").exists() {
            "/bin/bash".into()
        } else {
            env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())
        };
        let mut cmd = Command::new(&bin);
        cmd.args(["-c", script]);
        cmd
    }

    pub struct Tree(libc::pid_t);

    pub fn spawn(mut cmd: Command) -> Result<(Child, Tree)> {
        let child = cmd.kill_on_drop(true).process_group(0).spawn()?;
        let pid = child.id().context("Missing process id")? as libc::pid_t;
        ensure!(pid > 1, "Invalid process group");
        Ok((child, Tree(pid)))
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            // SAFETY: the negative id refers only to the group created above.
            unsafe {
                libc::kill(-self.0, libc::SIGKILL);
            }
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        io,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        ptr::null,
    };
    use windows_sys::Win32::{
        Foundation::{HANDLE, INVALID_HANDLE_VALUE},
        System::{Diagnostics::ToolHelp::*, JobObjects::*, Threading::*},
    };

    pub fn command(shell: &str, script: &str) -> Command {
        if shell == "cmd" {
            let mut cmd = Command::new(env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into()));
            cmd.raw_arg(format!(r#"/d /s /c "chcp 65001 >nul & {script}""#));
            return cmd;
        }
        if shell == "bash" {
            let mut cmd = Command::new("bash");
            cmd.args(["-lc", script]);
            return cmd;
        }
        let mut bin = PathBuf::from("powershell.exe");
        if shell != "powershell"
            && let Some(pwsh) = env::split_paths(&env::var_os("PATH").unwrap_or_default())
                .map(|dir| dir.join("pwsh.exe"))
                .find(|p| p.is_file())
        {
            bin = pwsh;
        }
        let prelude = "$__enc = [System.Text.UTF8Encoding]::new($false); try { chcp 65001 >$null; [Console]::InputEncoding = $__enc; [Console]::OutputEncoding = $__enc } catch {}; $OutputEncoding = $__enc";
        let mut cmd = Command::new(bin);
        cmd.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
            .arg(format!("{prelude}\n{script}"));
        cmd
    }

    pub type Tree = OwnedHandle;

    fn owned(handle: HANDLE) -> io::Result<OwnedHandle> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: callers transfer a newly created, CloseHandle-compatible handle.
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }

    pub fn spawn(mut cmd: Command) -> Result<(Child, Tree)> {
        // Assign while suspended: even the first grandchild must inherit the job.
        // SAFETY: all handles stay owned for the calls; the information struct is
        // initialized, passed by address with its exact byte size, and not retained.
        unsafe {
            let tree = owned(CreateJobObjectW(null(), null())).context("CreateJobObjectW")?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                tree.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                size_of_val(&info) as u32,
            ) == 0
            {
                return Err(io::Error::last_os_error()).context("SetInformationJobObject");
            }
            let child = cmd
                .kill_on_drop(true)
                .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
                .spawn()?;
            if AssignProcessToJobObject(
                tree.as_raw_handle(),
                child.raw_handle().context("Missing process handle")?,
            ) == 0
            {
                return Err(io::Error::last_os_error()).context("AssignProcessToJobObject");
            }
            resume(child.id().context("Missing process id")?)?;
            Ok((child, tree))
        }
    }

    fn resume(pid: u32) -> Result<()> {
        // Stable std/tokio do not expose the primary thread handle. At this point
        // the suspended child has not run user code and has one startup thread.
        // SAFETY: thread ids are validated against the owned child before resume.
        unsafe {
            let snap = owned(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0))?;
            let mut entry = THREADENTRY32 {
                dwSize: size_of::<THREADENTRY32>() as u32,
                ..Default::default()
            };
            let mut found = Thread32First(snap.as_raw_handle(), &mut entry);
            while found != 0 {
                if entry.th32OwnerProcessID == pid {
                    let thread = owned(OpenThread(
                        THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION,
                        0,
                        entry.th32ThreadID,
                    ))?;
                    ensure!(
                        GetProcessIdOfThread(thread.as_raw_handle()) == pid,
                        "Startup thread changed"
                    );
                    if ResumeThread(thread.as_raw_handle()) == u32::MAX {
                        return Err(io::Error::last_os_error()).context("ResumeThread");
                    }
                    return Ok(());
                }
                found = Thread32Next(snap.as_raw_handle(), &mut entry);
            }
            bail!("Cannot locate startup thread for job process {pid}")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_sequences_and_mixed_encodings() {
        let mut d = Decoder::default();
        let mut text = String::new();
        for byte in "\u{feff}🚀中\n"
            .as_bytes()
            .iter()
            .chain(b"\xd6\xd0\xce\xc4\n")
            .chain("再见".as_bytes())
        {
            text.push_str(&d.decode(&[*byte], false));
        }
        text.push_str(&d.decode(&[], true));
        assert_eq!(text, "🚀中\n中文\n再见");
    }

    #[test]
    fn absolute_utf16_positions_survive_trimming() {
        let mut log = Log::default();
        log.append("a🚀中");
        assert_eq!(log.total, 4);
        assert_eq!(log.read(3), "中");
        for pos in [
            json!(null),
            json!("0"),
            json!(false),
            json!(-1),
            json!(0.5),
            json!(2),
            json!(5),
        ] {
            assert!(log.offset(&json!({"offset": pos}), "offset", 0).is_err());
        }
        log.append(&"b".repeat(TAIL - 2));
        assert_eq!(log.first(), 3);
        assert_eq!(log.read(0).chars().next(), Some('中'));
        assert_eq!(log.read(TAIL as u64), "bb");
    }

    #[tokio::test]
    async fn foreground_exit_and_invalid_workdir() -> Result<()> {
        let jobs = Jobs::new();
        let source = json!({"session":"a"});
        let mut args =
            json!({"shell":"cmd", "command":"echo \"hello quoted world\"", "cwd":env::temp_dir()});
        let ok = jobs.call("shell_exec", &args, &source, 10_000).await?;
        assert_eq!(ok["status"], "completed", "{ok}");
        assert_eq!(ok["exit_code"], 0);
        assert!(
            ok["stdout"]
                .as_str()
                .unwrap()
                .contains("hello quoted world")
        );
        args["command"] = json!("exit 7");
        let failed = jobs.call("shell_exec", &args, &source, 10_000).await?;
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["exit_code"], 7);
        assert_eq!(
            jobs.call("job_manage", &json!({"action":"list"}), &source, 0)
                .await?["jobs"],
            json!([])
        );
        args["cwd"] = json!(env::temp_dir().join(Uuid::new_v4().to_string()));
        assert!(
            jobs.call("shell_exec", &args, &source, 10_000)
                .await
                .unwrap_err()
                .to_string()
                .contains("Working directory does not exist")
        );
        Ok(())
    }

    // stdin, not a sleep or an external network program, holds each test job open.
    fn gate() -> Value {
        #[cfg(windows)]
        let script = "[Console]::Out.WriteLine('ready'); $null = [Console]::ReadLine(); [Console]::Error.WriteLine('done')";
        #[cfg(unix)]
        let script = "echo ready; read -r line; echo done >&2";
        json!({"command":script, "cwd":env::temp_dir(), "wait_ms":25})
    }

    #[tokio::test]
    async fn handoff_concurrent_readers_and_explicit_replay() -> Result<()> {
        let jobs = Jobs::new();
        let source = json!({"session":"starter", "client":"first"});
        let other = json!({"session":"other"});
        let start = jobs.call("shell_exec", &gate(), &source, 0).await?;
        assert_eq!(start["status"], "running_in_background", "{start}");
        let id = &start["job_id"];
        let list = jobs
            .call("job_manage", &json!({"action":"list"}), &other, 0)
            .await?;
        assert_eq!(list["jobs"][0]["source"], source);
        let poll = json!({"action":"output", "job_id":id, "wait_ms":10_000});
        let now = json!({"action":"output", "job_id":id});
        let first = jobs.call("job_manage", &poll, &other, 0).await?;
        assert_eq!(first["source"], source);
        assert_eq!(first["stdout"].as_str().unwrap().trim(), "ready", "{first}");
        let rest = jobs.call("job_manage", &now, &source, 0).await?;
        assert_eq!(
            format!(
                "{}{}",
                start["partial_stdout"].as_str().unwrap(),
                rest["stdout"].as_str().unwrap()
            ),
            first["stdout"]
        );
        let input = json!({"action":"stdin", "job_id":id, "input":"go\n"});
        let full = json!({"action":"output", "job_id":id, "incremental":false, "wait_ms":10_000});
        let (a, b, c, replay_all, sent) = tokio::join!(biased;
            jobs.call("job_manage", &poll, &source, 0),
            jobs.call("job_manage", &poll, &source, 0),
            jobs.call("job_manage", &poll, &other, 0),
            jobs.call("job_manage", &full, &other, 0),
            jobs.call("job_manage", &input, &source, 0),
        );
        assert_eq!(sent?["written_bytes"], 3);
        let replay_all = replay_all?;
        assert_eq!(replay_all["stdout"], first["stdout"]);
        assert!(replay_all["stderr"].as_str().unwrap().contains("done"));
        for result in [a?, b?, c?] {
            assert_eq!(result["stdout"], "");
            assert_eq!(
                result["stderr"].as_str().unwrap().trim(),
                "done",
                "{result}"
            );
        }
        let replay = json!({"action":"output", "job_id":id, "offset":first["next_offset"]});
        let fresh = json!({"session":"fresh"});
        let explicit = jobs.call("job_manage", &replay, &fresh, 0).await?;
        assert_eq!(explicit["stdout"], "");
        assert!(explicit["stderr"].as_str().unwrap().contains("done"));
        for who in [&fresh, &Value::Null, &Value::Null] {
            assert_eq!(
                jobs.call("job_manage", &now, who, 0).await?["stdout"],
                first["stdout"]
            );
        }
        assert_eq!(
            jobs.call("job_manage", &now, &fresh, 0).await?["stdout"],
            ""
        );
        Ok(())
    }

    #[tokio::test]
    async fn kill_and_shutdown_are_idempotent() -> Result<()> {
        let jobs = Jobs::new();
        let mut args = gate();
        args["background"] = json!(true);
        let start = jobs.call("shell_exec", &args, &Value::Null, 0).await?;
        assert_eq!(start["status"], "running_in_background", "{start}");
        let kill = json!({"action":"kill", "job_id":start["job_id"]});
        for _ in 0..2 {
            assert_eq!(
                jobs.call("job_manage", &kill, &Value::Null, 0).await?["status"],
                "killed"
            );
        }
        jobs.call("shell_exec", &args, &Value::Null, 0).await?;
        jobs.shutdown();
        jobs.shutdown();
        assert!(jobs.registry.lock().unwrap().jobs.is_empty());
        assert!(
            jobs.call("shell_exec", &args, &Value::Null, 0)
                .await
                .is_err()
        );
        Ok(())
    }
}
