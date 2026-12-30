#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]
#![recursion_limit = "256"]
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value as V, json};
use std::{
    collections::{HashMap, VecDeque},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
mod app;
mod cli;
mod config;
mod external;
mod files;
mod info;
mod jobs;
mod oauth;
mod platform;
mod protocol;
mod remote;
mod server;
mod transfer;
mod tunnels;
mod update;
use app::App;
const VERSION: &str = env!("CARGO_PKG_VERSION");
const PLATFORM: &str = if cfg!(windows) { "win32" } else { "linux" };
fn s(v: &V) -> &str {
    v.as_str().unwrap_or_default()
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn atomic_json(path: &Path, v: &V) -> Result<()> {
    let dir = path.parent().context("Missing parent directory")?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer_pretty(&mut file, v)?;
    file.write_all(b"\n")?;
    file.as_file().sync_all()?;
    for n in 1..=5 {
        match file.persist(path) {
            Ok(_) => return Ok(()),
            Err(err) if n < 5 && err.error.kind() == std::io::ErrorKind::PermissionDenied => {
                file = err.file;
                std::thread::sleep(Duration::from_millis(20 * n));
            }
            Err(err) => return Err(err.error.into()),
        }
    }
    bail!("cannot persist settings")
}

#[allow(deprecated)] // Explicit ring backend for portable Win32 and static musl builds.
fn tls_init() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}
fn main() {
    #[cfg(all(windows, target_arch = "x86_64"))]
    update::capture_startup();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(code) = update::helper(&args) {
        std::process::exit(code)
    }
    #[cfg(windows)]
    if let Some(code) = platform::helper(&args) {
        std::process::exit(code)
    }
    tls_init();
    let result = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(3)
        .enable_all()
        .build()
        .map_err(anyhow::Error::from)
        .and_then(|rt| rt.block_on(cli::run(args)));
    if let Err(e) = result {
        eprintln!("PC-MCP: {e:#}");
        std::process::exit(1)
    }
}
