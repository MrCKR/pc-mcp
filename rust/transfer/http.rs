//! Data plane: exact, bounded ranges. There is no filesystem path or long-lived
//! credential on this route. Only the authenticated control plane issues tickets.
use super::*;
use axum::{
    Json,
    body::{Body, Bytes, to_bytes},
    http::{Method, StatusCode, request::Parts},
    response::{IntoResponse, Response},
};
use tokio::{sync::OwnedSemaphorePermit, time::timeout};

fn error(code: u16, reason: &str) -> Response {
    (
        StatusCode::from_u16(code).unwrap(),
        Json(json!({"error":reason})),
    )
        .into_response()
}
fn denied() -> Response {
    error(404, "TRANSFER_NOT_FOUND")
}
fn header<'a>(req: &'a Parts, key: &str) -> Option<&'a str> {
    let mut all = req.headers.get_all(key).iter();
    let v = all.next()?.to_str().ok()?;
    all.next().is_none().then_some(v)
}
fn number(n: &str) -> Option<u64> {
    if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    n.parse().ok()
}
fn range(value: &str, size: u64) -> Option<(u64, usize)> {
    let (a, b) = value.strip_prefix("bytes=")?.split_once('-')?;
    let (a, b) = (number(a)?, number(b)?);
    if a > b || b >= size || b - a >= CHUNK {
        return None;
    }
    Some((a, (b - a + 1) as usize))
}
fn io_failure(job: &Job, e: anyhow::Error) -> Response {
    let reason = error_code(&e);
    let mut st = job.state.lock().unwrap();
    if !st.terminal() {
        st.end("failed", Some(reason));
    }
    match reason {
        "HASH_MISMATCH" => error(422, reason),
        "FILE_CONFLICT" | "SOURCE_CHANGED" | "CANCELLED" => error(409, reason),
        "INSUFFICIENT_SPACE" => error(507, reason),
        _ => error(500, reason),
    }
}

impl Transfers {
    pub async fn http(&self, base: &str, req: &Parts, body: Body, token: &str) -> Response {
        let Some(route) = req.uri.path().strip_prefix("/transfer/") else {
            return denied();
        };
        let finish = route.ends_with("/finish");
        let id = route.strip_suffix("/finish").unwrap_or(route);
        if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return denied();
        }
        let Some(job) = self.lookup(id, base) else {
            return denied();
        };
        {
            let st = job.state.lock().unwrap();
            if !st.accepts(token) {
                return denied();
            }
            if !finish && req.method == Method::HEAD {
                return (
                    [
                        ("upload-offset", st.offset.to_string()),
                        ("x-file-size", job.size.to_string()),
                        ("x-chunk-size", CHUNK.to_string()),
                    ],
                    (),
                )
                    .into_response();
            }
        }
        let allowed = if finish {
            Method::POST
        } else if job.upload {
            Method::PUT
        } else {
            Method::GET
        };
        if req.method != allowed {
            return error(405, "WRONG_DIRECTION");
        }
        if req.headers.contains_key("content-encoding") {
            return error(415, "NO_CONTENT_ENCODING");
        }
        let Ok(permit) = self.0.slots.clone().try_acquire_owned() else {
            return error(429, "TRANSFER_BUSY");
        };
        let content = if finish || job.upload {
            let cap = if finish { 1024 } else { CHUNK as usize };
            let Some(n) = header(req, "content-length").and_then(number) else {
                return error(411, "LENGTH_REQUIRED");
            };
            if n == 0 || n > cap as u64 {
                return error(413, "INVALID_LENGTH");
            }
            let expected = if finish {
                "application/json"
            } else {
                "application/octet-stream"
            };
            if !header(req, "content-type").is_some_and(|v| {
                v.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .eq_ignore_ascii_case(expected)
            }) {
                return error(415, "BAD_CONTENT_TYPE");
            }
            match timeout(Duration::from_secs(90), to_bytes(body, cap)).await {
                Ok(Ok(b)) if b.len() as u64 == n => b,
                Ok(_) => return error(400, "INVALID_LENGTH"),
                Err(_) => return error(408, "BODY_TIMEOUT"),
            }
        } else {
            Bytes::new()
        };
        // Authorize again after receiving bytes: cancellation, expiration or a
        // rotated credential while the body was in flight must take effect.
        let Ok(gate) = job.gate.clone().try_lock_owned() else {
            return error(409, "TRANSFER_BUSY");
        };
        let (file, offset) = {
            let st = job.state.lock().unwrap();
            if !self.valid(&job.scope) || !st.accepts(token) {
                return denied();
            }
            let Some(file) = st.file.clone() else {
                return denied();
            };
            (file, st.offset)
        };
        if finish {
            let Ok(v) = serde_json::from_slice::<V>(&content) else {
                return error(400, "INVALID_JSON");
            };
            if offset != job.size {
                return error(409, "INCOMPLETE");
            }
            if hash_value(&v["sha256"]).ok().as_ref() != Some(&job.digest) {
                return error(422, "HASH_MISMATCH");
            }
            // Once accepted, finish runs to a definitive result even when the
            // response connection drops. The MCP session can query status.
            let hub = self.clone();
            return tokio::spawn(async move {
                let _guard = gate;
                hub.finish(job, file, permit).await
            })
            .await
            .unwrap_or_else(|_| error(500, "TRANSFER_FAILED"));
        }
        let hub = self.clone();
        if job.upload {
            let Some(start) = header(req, "upload-offset").and_then(number) else {
                return error(400, "BAD_OFFSET");
            };
            let Some(digest) = header(req, "x-chunk-sha256")
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                .map(str::to_ascii_lowercase)
            else {
                return error(400, "CHUNK_SHA256_REQUIRED");
            };
            let Some(end) = start
                .checked_add(content.len() as u64)
                .filter(|n| *n <= job.size)
            else {
                return error(409, "INVALID_OFFSET");
            };
            // Ownership of the gate follows disk I/O. A disconnected client
            // cannot leave the bytes written but the confirmed offset stale.
            spawn_blocking(move || {
                let _guard = (gate, permit);
                if format!("{:x}", Sha256::digest(&content)) != digest {
                    return error(422, "CHUNK_HASH_MISMATCH");
                }
                {
                    let st = job.state.lock().unwrap();
                    if !hub.valid(&job.scope) || !st.active() {
                        return denied();
                    }
                    if start != offset {
                        return if st
                            .last
                            .as_ref()
                            .is_some_and(|(a, b, d)| (*a, *b, d) == (start, end, &digest))
                        {
                            Json(json!({"offset":offset,"replayed":true})).into_response()
                        } else {
                            error(409, "INVALID_OFFSET")
                        };
                    }
                }
                let result = match file.lock().unwrap().as_mut() {
                    Some(FileTask::Upload(up)) => up.write(start, &content),
                    _ => return denied(),
                };
                if let Err(e) = result {
                    return io_failure(&job, e);
                }
                let mut st = job.state.lock().unwrap();
                if !hub.valid(&job.scope) || !st.active() {
                    return denied();
                }
                st.last = Some((start, end, digest));
                st.offset = end;
                st.phase = "transferring";
                st.touched = Instant::now();
                Json(json!({"offset":end})).into_response()
            })
            .await
            .unwrap_or_else(|_| error(500, "TRANSFER_FAILED"))
        } else {
            let Some((start, len)) = header(req, "range").and_then(|h| range(h, job.size)) else {
                return error(416, "INVALID_RANGE");
            };
            if start > offset {
                return error(409, "INVALID_OFFSET");
            }
            spawn_blocking(move || {
                let _guard = (gate, permit);
                let result = match file.lock().unwrap().as_mut() {
                    Some(FileTask::Download(down)) => down.read(start, len),
                    _ => return denied(),
                };
                let bytes = match result {
                    Ok(b) => b,
                    Err(e) => return io_failure(&job, e),
                };
                let digest = format!("{:x}", Sha256::digest(&bytes));
                let end = start + len as u64;
                let mut st = job.state.lock().unwrap();
                if !st.active() || !hub.valid(&job.scope) {
                    return denied();
                }
                st.offset = offset.max(end);
                st.phase = "transferring";
                st.touched = Instant::now();
                (
                    StatusCode::PARTIAL_CONTENT,
                    [
                        ("content-type", "application/octet-stream".to_owned()),
                        ("content-length", len.to_string()),
                        ("accept-ranges", "bytes".to_owned()),
                        (
                            "content-range",
                            format!("bytes {start}-{}/{}", end - 1, job.size),
                        ),
                        ("x-chunk-sha256", digest),
                        ("x-content-type-options", "nosniff".to_owned()),
                    ],
                    bytes,
                )
                    .into_response()
            })
            .await
            .unwrap_or_else(|_| error(500, "TRANSFER_FAILED"))
        }
    }

    async fn finish(
        &self,
        job: Arc<Job>,
        file: FileSlot,
        _permit: OwnedSemaphorePermit,
    ) -> Response {
        let payload = {
            let mut st = job.state.lock().unwrap();
            if !self.valid(&job.scope) || !st.active() || st.touched.elapsed() >= TTL {
                return denied();
            }
            let Some(payload) = file.lock().unwrap().take() else {
                return denied();
            };
            st.phase = "verifying";
            st.token = [0; 32];
            st.file = None;
            payload
        };
        let digest = job.digest.clone();
        let result = match payload {
            FileTask::Upload(up) => {
                let hub = self.clone();
                let j = job.clone();
                up.finish(digest, move || {
                    let mut st = j.state.lock().unwrap();
                    if !hub.valid(&j.scope) || st.phase != "verifying" {
                        return false;
                    }
                    st.phase = "committing";
                    true
                })
                .await
            }
            FileTask::Download(down) => spawn_blocking(move || down.finish(&digest))
                .await
                .unwrap_or_else(|_| Err(anyhow::anyhow!("Verification failed"))),
        };
        if let Err(e) = result {
            return io_failure(&job, e);
        }
        let mut st = job.state.lock().unwrap();
        if st.terminal() || !self.valid(&job.scope) {
            return denied();
        }
        st.end("completed", None);
        Json(job.view(&st)).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_ranges_and_large_offsets() {
        assert_eq!(
            range("bytes=4294967296-4294967298", 1 << 34),
            Some((4294967296, 3))
        );
        for r in [
            "bytes=2-1",
            "bytes=0-4194304",
            "bytes=0-",
            "bytes=-10",
            "bytes=1-2,4-5",
            "bytes=+1-2",
            "bytes=0-18446744073709551615",
        ] {
            assert_eq!(range(r, u64::MAX), None);
        }
        assert_eq!(range("bytes=0-0", 0), None);
    }
}
