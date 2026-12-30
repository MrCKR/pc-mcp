//! A provider's registration message is not proof that its public URL works.
//! Check the *actual* MCP path without sending an access key or a client name.
use super::*;
use std::net::SocketAddr;
use tokio::net::lookup_host;

const BACKOFF: [u64; 5] = [2, 4, 8, 15, 30];

pub(super) struct Challenge {
    nonce: String,
    proof: String,
    proxy: bool,
}

// Only the owning supervisor probes. Its cancellation drops this lease even
// while a request is still in flight. Neither value is part of the snapshot.
struct Lease<'a>(&'a Core);
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        self.0.challenge.lock().unwrap().take();
    }
}

impl Tunnels {
    pub fn answer_probe(&self, nonce: &str, proxy: bool) -> Option<String> {
        if nonce.len() != 32 {
            return None;
        }
        let mut pending = self.core.challenge.lock().unwrap();
        let challenge = pending.as_ref()?;
        if challenge.proxy != proxy || challenge.nonce != nonce {
            return None;
        }
        pending.take().map(|c| c.proof)
    }
}

pub(super) fn reset_view(state: &mut Value) {
    state["status"] = json!("checking");
    state["error"] = json!("");
    state["dynamicUrl"] = json!("");
    state["quickUrl"] = json!("");
    state["readiness"] =
        json!({"phase":"dns", "message":"正在解析公网域名", "attempt":1, "retryIn":0});
}

fn target(base: &str, path: &str) -> Option<url::Url> {
    let mut url = url::Url::parse(base).ok()?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || local && url.scheme() == "http")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !path.starts_with('/')
        || path.contains(['?', '#', '\\'])
        || path.contains("..")
    {
        return None;
    }
    url.set_path(&format!("{}{path}", url.path().trim_end_matches('/')));
    Some(url)
}

async fn resolve(url: &url::Url) -> Result<Vec<SocketAddr>, &'static str> {
    let port = url.port_or_known_default().ok_or("地址无有效端口")?;
    let host = match url.host().ok_or("公网域名无效")? {
        url::Host::Domain(host) => host,
        url::Host::Ipv4(ip) => return Ok(vec![(ip, port).into()]),
        url::Host::Ipv6(ip) => return Ok(vec![(ip, port).into()]),
    };
    resolved(lookup_host((host, port))).await
}

async fn resolved<I: Iterator<Item = SocketAddr>>(
    lookup: impl Future<Output = std::io::Result<I>>,
) -> Result<Vec<SocketAddr>, &'static str> {
    let addresses: Vec<_> = timeout(SEC(5), lookup)
        .await
        .map_err(|_| "DNS 解析超时")?
        .map_err(|_| "DNS 暂未解析")?
        .take(16)
        .collect();
    if addresses.is_empty() {
        return Err("DNS 暂未解析");
    }
    Ok(addresses)
}

impl Core {
    async fn check_mcp(
        &self,
        url: &url::Url,
        addresses: &[SocketAddr],
        proxy: bool,
    ) -> Result<(), &'static str> {
        let mut builder = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("PC-MCP-Readiness/1")
            .connect_timeout(SEC(5))
            .timeout(SEC(9));
        // Pin this lookup only for this request. Keep the original Host header,
        // SNI and certificate checks; never fall back to plaintext or other DNS.
        if let Some(domain) = url.domain() {
            builder = builder.resolve_to_addrs(domain, addresses);
        }
        let client = builder.build().map_err(|_| "无法初始化连接验证")?;
        let nonce = Uuid::new_v4().simple().to_string();
        let proof = Uuid::new_v4().simple().to_string();
        *self.challenge.lock().unwrap() = Some(Challenge {
            nonce: nonce.clone(),
            proof: proof.clone(),
            proxy,
        });
        let _lease = Lease(self);
        let res = client
            .post(url.clone())
            .header("X-PC-MCP-Probe", nonce)
            .header("Cache-Control", "no-store, no-cache")
            .header("Accept", "application/json, text/event-stream")
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "公网连接超时"
                } else if url.scheme() == "https" {
                    "HTTPS 连接未建立"
                } else {
                    "反代入口不可达"
                }
            })?;
        match res.status().as_u16() {
            401 if res
                .headers()
                .get("x-pc-mcp-proof")
                .is_some_and(|h| h.as_bytes() == proof.as_bytes()) =>
            {
                Ok(())
            }
            300..=399 => Err("入口发生重定向"),
            403 => Err("入口拒绝探测请求"),
            404 => Err("未找到 MCP 路径"),
            429 => Err("公网入口限流"),
            500..=599 => Err("隧道上游尚未就绪"),
            _ => Err("未确认本机响应"),
        }
    }

    pub(super) async fn watch_route(&self, mode: &str, base: &str) {
        let mut paths = self.endpoint.subscribe();
        {
            let mut state = self.state.lock().unwrap();
            state["mode"] = json!(mode);
            state["routeOrigin"] = json!(base);
            reset_view(&mut state);
        }
        loop {
            let path = paths.borrow_and_update().clone();
            tokio::select! {biased;
                _=paths.changed()=>continue,
                _=self.verify_route(mode,base,&path)=>{}
            }
            // Do not keep polling a verified provider. A path change rechecks
            // in place. A new child/URL starts a new watch, never this one.
            if paths.changed().await.is_err() {
                return;
            }
        }
    }

    async fn verify_route(&self, mode: &str, base: &str, path: &str) {
        let Some(url) = target(base, path) else {
            self.update(mode, "error", "", "公网地址无效，请检查配置。");
            return;
        };
        let mut attempt = 1u64;
        loop {
            let report = |phase: &str, message: &str, delay: u64| {
                // Same lock order as sync(): path first, then visible state.
                // A result completing concurrently with an edit cannot revive
                // the previous endpoint after its URL has been cleared.
                let current = self.endpoint.borrow();
                if *current != path {
                    return;
                }
                let mut state = self.state.lock().unwrap();
                if phase == "ready" {
                    state["status"] = json!("running");
                    state["dynamicUrl"] = json!(base);
                    state["quickUrl"] = json!(if mode == "quick" { base } else { "" });
                }
                state["readiness"] = json!({"phase":phase,"attempt":attempt,"message":message,"retryIn":delay,"endpoint":path});
            };
            report("dns", "正在解析公网域名", 0);
            let result = match resolve(&url).await {
                Ok(addresses) => {
                    report("service", "正在验证 MCP 入口", 0);
                    self.check_mcp(&url, &addresses, mode == "custom").await
                }
                Err(reason) => Err(reason),
            };
            match result {
                Ok(()) => {
                    report("ready", "已验证本机 MCP 入口", 0);
                    return;
                }
                Err(reason) => {
                    let delay = BACKOFF[(attempt - 1).min(BACKOFF.len() as u64 - 1) as usize];
                    report("retry", &format!("{reason}，{delay} 秒后重试"), delay);
                    sleep(SEC(delay)).await;
                    attempt = attempt.saturating_add(1);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[test]
    fn only_configured_https_and_local_test_origins() {
        let path = target("https://example.org/team%20a/", "/api/mcp").unwrap();
        assert_eq!(path.as_str(), "https://example.org/team%20a/api/mcp");
        for base in [
            "http://example.org",
            "https://u:p@example.org",
            "https://example.org/?key=a",
            "https://example.org/#x",
            "file:///tmp/dir",
        ] {
            assert!(target(base, "/mcp").is_none());
        }
        assert!(target("http://[::1]:17880", "/mcp").is_some());
    }

    #[tokio::test]
    async fn dns_errors_fail_closed_without_leaking_resolver_details() {
        let missing = std::io::Error::other("resolver private details");
        assert_eq!(
            resolved(async { Err::<std::iter::Empty<SocketAddr>, _>(missing) }).await,
            Err("DNS 暂未解析")
        );
        assert_eq!(
            resolved(async { Ok(std::iter::empty()) }).await,
            Err("DNS 暂未解析")
        );
        let addr: SocketAddr = "127.0.0.1:4388".parse().unwrap();
        assert_eq!(
            resolved(async { Ok(std::iter::repeat_n(addr, 64)) })
                .await
                .unwrap()
                .len(),
            16
        );
    }

    #[tokio::test]
    async fn quick_registration_needs_own_unauthenticated_endpoint() -> Result<()> {
        crate::tls_init();
        let dir = tempfile::tempdir()?;
        let tunnels = Tunnels::new(dir.path());
        let tcp = TcpListener::bind("127.0.0.1:0").await?;
        let base = format!("http://{}", tcp.local_addr()?);
        let core = tunnels.core.clone();
        let url = base.clone();
        let probe = tokio::spawn(async move { core.watch_route("quick", &url).await });
        let (mut socket, _) = timeout(SEC(4), tcp.accept()).await??;
        let mut data = vec![0; 8192];
        let mut used = 0;
        while !data[..used].windows(4).any(|s| s == b"\r\n\r\n") {
            let n = timeout(SEC(3), socket.read(&mut data[used..])).await??;
            ensure!(n > 0);
            used += n;
        }
        let headers = std::str::from_utf8(&data[..used])?.to_ascii_lowercase();
        assert!(headers.starts_with("post /mcp http/1.1"));
        assert!(!headers.contains("authorization:") && !headers.contains("cookie:"));
        let nonce = headers
            .lines()
            .find_map(|line| line.strip_prefix("x-pc-mcp-probe: "))
            .unwrap();
        let pending = tunnels.snapshot();
        assert_eq!(pending["status"], "checking");
        assert_eq!(pending["dynamicUrl"], "");
        assert_eq!(pending["quickUrl"], "");
        assert!(!pending.to_string().contains(nonce));
        assert_eq!(tunnels.route_origin("quick"), base);
        assert!(tunnels.answer_probe(nonce, true).is_none());
        assert!(tunnels.answer_probe(&"0".repeat(32), false).is_none());
        let proof = tunnels.answer_probe(nonce, false).unwrap();
        assert_ne!(proof, nonce);
        assert!(tunnels.answer_probe(nonce, false).is_none());
        socket.write_all(format!("HTTP/1.1 401 Unauthorized\r\nX-PC-MCP-Proof: {proof}\r\nContent-Length: 0\r\n\r\n").as_bytes()).await?;
        timeout(SEC(3), async {
            while tunnels.snapshot()["status"] != "running" {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        let verified = tunnels.snapshot();
        assert_eq!(verified["dynamicUrl"], base);
        assert_eq!(verified["quickUrl"], base);
        assert_eq!(verified["readiness"]["phase"], "ready");
        assert!(!verified.to_string().contains(&proof));
        probe.abort();
        let _ = probe.await;
        Ok(())
    }

    #[tokio::test]
    async fn https_probe_never_downgrades_to_plaintext() -> Result<()> {
        crate::tls_init();
        let dir = tempfile::tempdir()?;
        let t = Tunnels::new(dir.path());
        let tcp = TcpListener::bind("127.0.0.1:0").await?;
        let addr = tcp.local_addr()?;
        let url = target(&format!("https://example.invalid:{}", addr.port()), "/mcp").unwrap();
        let server = async {
            let (mut socket, _) = timeout(SEC(4), tcp.accept()).await??;
            let mut data = [0u8; 1];
            socket.read_exact(&mut data).await?;
            ensure!(data[0] == 22, "Expected TLS handshake");
            drop(socket);
            Ok::<_, anyhow::Error>(())
        };
        let addresses = [addr];
        let (result, served) = tokio::join!(t.core.check_mcp(&url, &addresses, false), server);
        served?;
        assert_eq!(result, Err("HTTPS 连接未建立"));
        assert!(t.core.challenge.lock().unwrap().is_none());
        Ok(())
    }
}
