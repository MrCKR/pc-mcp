//! One private stdio conversation per desktop worker. A request owns the child
//! until a complete reply arrives; dropping a pending request cannot leave a
//! partial frame (or a late reply) for the next caller.
use anyhow::{Context, Result, bail, ensure};
use std::{process::Stdio, sync::LazyLock, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Child,
    sync::Mutex,
    task::JoinHandle,
    time::{Instant, sleep_until, timeout, timeout_at},
};
use tokio_util::sync::CancellationToken;

const MAX_REQUEST: usize = 64 * 1024 * 1024 + 4096;
const MAX_RESPONSE: usize = 96 * 1024 * 1024;
const IDLE: Duration = Duration::from_secs(30);
const QUEUE: Duration = Duration::from_secs(2);
const BUSY: &str = "DESKTOP_BUSY: queued operation expired without running";

struct Engine {
    idle: Option<(Child, Instant)>,
    reaper: Option<JoinHandle<()>>,
}

static ENGINE: Mutex<Engine> = Mutex::const_new(Engine {
    idle: None,
    reaper: None,
});
static STOP: LazyLock<CancellationToken> = LazyLock::new(CancellationToken::new);

fn request(args: &[&str], body: Option<&[u8]>) -> Result<Vec<u8>> {
    // guarded_automation already serialized the body. Embed it as JSON, not a
    // quoted string or an array of bytes, and escape the argv independently.
    let body = body.unwrap_or(b"null");
    let mut frame = b"\0\0\0\0{\"args\":".to_vec();
    serde_json::to_writer(&mut frame, args)?;
    frame.extend_from_slice(b",\"body\":");
    let len = frame.len() - 4 + body.len() + 1;
    ensure!(len <= MAX_REQUEST, "Desktop request too large");
    frame[..4].copy_from_slice(&(len as u32).to_le_bytes());
    frame.reserve_exact(body.len() + 1);
    frame.extend_from_slice(body);
    frame.push(b'}');
    Ok(frame)
}

enum Reply {
    Output(Vec<u8>),
    Failure(String),
}

async fn response(mut pipe: impl AsyncRead + Unpin) -> Result<Reply> {
    let mut header = [0; 8];
    pipe.read_exact(&mut header).await?;
    let code = i32::from_le_bytes(header[..4].try_into().unwrap());
    let len = u32::from_le_bytes(header[4..].try_into().unwrap()) as usize;
    ensure!(
        code != 64 && code != 65,
        "Invalid desktop worker request or response"
    );
    ensure!(len <= MAX_RESPONSE, "Desktop response too large");
    let mut bytes = vec![0; len];
    pipe.read_exact(&mut bytes).await?;
    if code == 0 {
        ensure!(!bytes.is_empty(), "Empty desktop response");
        return Ok(Reply::Output(bytes));
    }
    // A framed native error (e.g. SESSION_LOCKED) is not a broken pipe.
    let text = std::str::from_utf8(&bytes)?.trim();
    Ok(Reply::Failure(if text.is_empty() {
        format!("Desktop helper failed: {code}")
    } else {
        text.chars().take(300).collect()
    }))
}

async fn retire(mut child: Child) {
    // wait closes stdin, letting the worker see EOF and clean up normally.
    if !matches!(
        timeout(Duration::from_millis(500), child.wait()).await,
        Ok(Ok(_))
    ) {
        let _ = timeout(Duration::from_secs(1), child.kill()).await;
    }
}

async fn reap_idle(mut expires: Instant) {
    loop {
        sleep_until(expires).await;
        let mut engine = ENGINE.lock().await;
        if let Some((_, next)) = &engine.idle
            && *next > Instant::now()
        {
            expires = *next;
            continue;
        }
        engine.reaper = None;
        if let Some((child, _)) = engine.idle.take() {
            retire(child).await;
        }
        return;
    }
}

async fn checkout(engine: &mut Engine) -> Result<Child> {
    if let Some((mut child, expires)) = engine.idle.take()
        && child.try_wait()?.is_none()
    {
        if expires > Instant::now() {
            return Ok(child);
        }
        retire(child).await;
    }
    // A persistent child must not pin the caller's working directory during
    // idle time (especially when a short-lived --serve process exits).
    let exe = std::env::current_exe()?;
    Ok(super::worker()?
        .current_dir(exe.parent().context("Missing worker directory")?)
        .arg("--desktop-worker")
        .stdin(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?)
}

async fn run(args: &[&str], body: Option<Vec<u8>>, dispatch_by: Instant) -> Result<Vec<u8>> {
    let mut engine = timeout_at(dispatch_by, ENGINE.lock()).await.context(BUSY)?;
    ensure!(Instant::now() < dispatch_by, "{BUSY}");
    let frame = request(args, body.as_deref())?;
    drop(body);
    // Take, don't borrow: super::worker sets kill_on_drop. On any I/O error,
    // timeout or cancellation the child and both pipes die before we unlock.
    let mut child = checkout(&mut engine).await?;
    // A ready lock or synchronous spawn can outlast a Tokio timer. Never begin
    // a new write with an expired queue budget, even on that poll.
    ensure!(Instant::now() < dispatch_by, "{BUSY}");
    ensure!(!STOP.is_cancelled(), "PC-MCP stopped");
    let input = child.stdin.as_mut().context("Missing desktop stdin")?;
    input.write_all(&frame).await?;
    input.flush().await?;
    drop(frame);
    let output = child.stdout.as_mut().context("Missing desktop stdout")?;
    let reply = response(output).await?;

    let expires = Instant::now() + IDLE;
    engine.idle = Some((child, expires));
    engine
        .reaper
        .get_or_insert_with(|| tokio::spawn(reap_idle(expires)));
    match reply {
        Reply::Output(bytes) => Ok(bytes),
        Reply::Failure(message) => bail!("{message}"),
    }
}

pub(super) async fn invoke(args: &[&str], body: Option<Vec<u8>>, secs: u64) -> Result<Vec<u8>> {
    let start = Instant::now();
    let deadline = start + Duration::from_secs(secs);
    tokio::select! {
        biased;
        _ = STOP.cancelled() => bail!("PC-MCP stopped"),
        _ = sleep_until(deadline) => bail!("Native helper timeout"),
        result = run(args, body, deadline.min(start + QUEUE)) => result,
    }
}

pub(super) async fn shutdown() {
    STOP.cancel();
    let mut engine = ENGINE.lock().await;
    if let Some(task) = engine.reaper.take() {
        task.abort();
    }
    if let Some((child, _)) = engine.idle.take() {
        retire(child).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn frames_use_byte_lengths_and_embed_the_original_object() -> Result<()> {
        let body = json!({"name":"clipboard", "arguments":{"text":"中文\n\""}});
        let bytes = serde_json::to_vec(&body)?;
        for (args, payload, expected) in [
            (vec!["--automation"], Some(bytes.as_slice()), body),
            (vec!["--capture", "a\"b\\c"], None, Value::Null),
            (
                vec!["--display-helper", "--capture-status"],
                None,
                Value::Null,
            ),
        ] {
            let frame = request(&args, payload)?;
            assert_eq!(&frame[..4], &((frame.len() - 4) as u32).to_le_bytes());
            assert_eq!(
                serde_json::from_slice::<Value>(&frame[4..])?,
                json!({"args":args,"body":expected})
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn framed_failure_does_not_consume_the_next_binary_reply() -> Result<()> {
        let mut stream: &[u8] = b"\xff\xff\xff\xff\x03\0\0\0err\0\0\0\0\x02\0\0\0\0\xff";
        assert!(matches!(response(&mut stream).await?, Reply::Failure(e) if e == "err"));
        assert!(matches!(response(&mut stream).await?, Reply::Output(b) if b == [0, 255]));
        assert!(stream.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn malformed_or_truncated_frames_are_transport_errors() {
        for frame in [
            &b"\0\0"[..],
            b"\0\0\0\0\x02\0\0\0x",
            b"\0\0\0\0\x01\0\0\x06",
            b"\0\0\0\0\0\0\0\0",
            b"\x01\0\0\0\x01\0\0\0\xff",
        ] {
            assert!(response(frame).await.is_err());
        }
    }
}
