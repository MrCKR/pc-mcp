use super::*;
use axum::{
    Json, Router,
    body::{Body, Bytes, to_bytes},
    extract::{ConnectInfo, Request, State},
    http::{HeaderValue, Method, StatusCode, request::Parts},
    response::{Html, IntoResponse, Redirect, Response},
};
use std::net::{IpAddr, SocketAddr};
use tokio::{net::TcpListener, sync::mpsc};
const LIMIT: usize = 64 * 1024 * 1024;

#[derive(Clone, Copy, Eq, PartialEq, Hash, Debug)]
enum Kind {
    Main,
    Lan,
    Proxy,
}
#[derive(Clone)]
struct Listener {
    app: Arc<App>,
    kind: Kind,
    addr: SocketAddr,
    binding: V,
    closing: CancellationToken,
}
type StreamItem = (V, remote::Command);
type Streams = HashMap<String, (String, V, mpsc::Sender<StreamItem>, CancellationToken)>;
#[derive(Default)]
pub struct Clients {
    admin: Mutex<HashMap<String, Instant>>,
    sessions: Mutex<HashMap<String, (String, V, CancellationToken)>>,
    deleted: Mutex<VecDeque<String>>,
    streams: Mutex<Streams>,
    rate: Mutex<HashMap<IpAddr, (Instant, u32)>>,
}
impl Clients {
    pub fn reset(&self, key_changed: bool) {
        if key_changed {
            self.admin.lock().unwrap().clear();
            self.rate.lock().unwrap().clear()
        }
        self.sessions.lock().unwrap().clear();
        self.streams.lock().unwrap().clear()
    }
    fn limited(&self, ip: IpAddr) -> bool {
        self.rate
            .lock()
            .unwrap()
            .get(&ip)
            .is_some_and(|(start, n)| {
                start.elapsed().as_secs() < 60 && *n >= if ip.is_loopback() { 80 } else { 15 }
            })
    }
    fn failure(&self, ip: IpAddr) {
        let mut r = self.rate.lock().unwrap();
        if r.len() > 4096 {
            r.retain(|_, x| x.0.elapsed().as_secs() < 60);
            if r.len() > 4096 {
                return;
            }
        }
        let e = r.entry(ip).or_insert((Instant::now(), 0));
        if e.0.elapsed().as_secs() >= 60 {
            *e = (Instant::now(), 0)
        }
        e.1 += 1;
    }
}

async fn listen(
    app: &Arc<App>,
    live: &mut HashMap<Kind, Listener>,
    kind: Kind,
    addr: Option<SocketAddr>,
    binding: &V,
) -> Result<bool> {
    if let Some(old) = live.get(&kind) {
        if Some(old.addr) == addr && &old.binding == binding {
            return Ok(true);
        }
        old.closing.cancel();
        live.remove(&kind);
    }
    let Some(addr) = addr else { return Ok(false) };
    let tcp = TcpListener::bind(addr).await?;
    let listener = Listener {
        app: app.clone(),
        kind,
        addr,
        binding: binding.clone(),
        closing: app.stop.child_token(),
    };
    live.insert(kind, listener.clone());
    let stop = listener.closing.clone();
    let router = Router::new().fallback(request).with_state(listener);
    tokio::spawn(async move {
        let _ = axum::serve(
            tcp,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(stop.cancelled_owned())
        .await;
    });
    Ok(true)
}
pub async fn supervise(app: Arc<App>) {
    let mut live = HashMap::new();
    loop {
        if app.stop.is_cancelled() {
            break;
        }
        app.transfers.sweep();
        let seq = app.dirty.load(Ordering::SeqCst);
        let cfg = app.get();
        let bind = s(&cfg["bindHost"])
            .parse()
            .unwrap_or(IpAddr::from([127, 0, 0, 1]));
        let port = cfg["port"].as_u64().unwrap() as u16;
        let mut net = json!({"serverError":"","lanError":"","proxyError":"","listening":false,"lan":false,"proxy":false});
        let interfaces = config::interfaces();
        net["lanInterfaces"] = json!(interfaces);
        let primary = SocketAddr::new(bind, port);
        if live
            .get(&Kind::Main)
            .is_some_and(|l: &Listener| l.addr != primary)
        {
            for (_, l) in live.drain() {
                l.closing.cancel()
            }
            tokio::task::yield_now().await;
        }
        match listen(&app, &mut live, Kind::Main, Some(primary), &V::Null).await {
            Ok(v) => net["listening"] = json!(v),
            Err(e) => net["serverError"] = json!(e.to_string()),
        }
        let active = cfg["enabled"] == true && net["listening"] == true;
        let lan = &cfg["lanBinding"];
        let addr = if active && !lan.is_null() {
            if interfaces.contains(lan) {
                s(&lan["address"])
                    .parse()
                    .ok()
                    .map(|ip| SocketAddr::new(ip, port))
            } else {
                net["lanError"] = json!("所选网卡、IP 或掩码已变化，请重新选择。");
                None
            }
        } else {
            None
        };
        match listen(&app, &mut live, Kind::Lan, addr, lan).await {
            Ok(v) => net["lan"] = json!(v),
            Err(e) => net["lanError"] = json!(e.to_string()),
        }
        let proxy = (active && cfg["tunnelMode"] == "custom")
            .then(|| SocketAddr::from(([127, 0, 0, 1], cfg["proxyPort"].as_u64().unwrap() as u16)));
        match listen(&app, &mut live, Kind::Proxy, proxy, &V::Null).await {
            Ok(v) => net["proxy"] = json!(v),
            Err(e) => net["proxyError"] = json!(e.to_string()),
        }
        *app.network.write().unwrap() = net;
        app.applied.send_replace(seq);
        tokio::select! {_=app.stop.cancelled()=>break,_=app.refresh.notified()=>{},_=tokio::time::sleep(Duration::from_secs(5))=>{}}
    }
}
fn header<'a>(p: &'a Parts, key: &str) -> &'a str {
    p.headers
        .get(key)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim()
}
fn bearer(p: &Parts) -> &str {
    header(p, "authorization")
        .split_once(' ')
        .filter(|(k, _)| k.eq_ignore_ascii_case("Bearer"))
        .map(|(_, t)| t.trim())
        .unwrap_or("")
}
fn response(code: u16, data: V) -> Response {
    (StatusCode::from_u16(code).unwrap(), Json(data)).into_response()
}
fn err(code: u16, text: &str) -> Response {
    response(code, json!({"error":text}))
}
fn add(mut r: Response, k: &'static str, v: &str) -> Response {
    if let Ok(value) = HeaderValue::from_str(v) {
        r.headers_mut().insert(k, value);
    }
    r
}
fn cookie(p: &Parts) -> &str {
    header(p, "cookie")
        .split(';')
        .find_map(|v| v.trim().strip_prefix("pcmcp_admin="))
        .unwrap_or("")
}
fn form(body: &[u8], k: &str) -> String {
    url::form_urlencoded::parse(body)
        .find(|(a, _)| a == k)
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default()
}
fn tag(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

async fn admin(app: &App, req: &Parts, body: Body, c: &V, ip: IpAddr) -> Response {
    let path = req.uri.path();
    let key = s(&c["accessKey"]);
    let client = &app.clients;
    let sid = cookie(req);
    let login = "/__admin/login";
    if path == "/__admin/logout" {
        client.admin.lock().unwrap().remove(sid);
        return add(
            Redirect::to(login).into_response(),
            "set-cookie",
            "pcmcp_admin=; HttpOnly; Path=/__admin; SameSite=Strict; Max-Age=0",
        );
    }
    if path == login {
        if req.method == Method::GET {
            return Html(include_str!("login.html")).into_response();
        }
        if req.method != Method::POST {
            return err(405, "Method not allowed");
        }
        if client.limited(ip) {
            return err(429, "Too many attempts");
        }
        let Ok(bytes) = to_bytes(body, 32768).await else {
            return err(400, "Bad request");
        };
        let value = form(&bytes, "access_key");
        if !config::same(key, value.trim())
            && !(key.starts_with("PC-")
                && config::same(
                    &key.replace('-', "").to_ascii_uppercase(),
                    &value.trim().replace('-', "").to_ascii_uppercase(),
                ))
        {
            client.failure(ip);
            return (
                StatusCode::UNAUTHORIZED,
                Html(include_str!("login.html").replace("请输入连接密码", "密码错误，请重试")),
            )
                .into_response();
        }
        client.rate.lock().unwrap().remove(&ip);
        let session = Uuid::new_v4().simple().to_string();
        let mut admin = client.admin.lock().unwrap();
        admin.retain(|_, t| t.elapsed().as_secs() < 604800);
        if admin.len() >= 128 {
            admin.clear()
        }
        admin.insert(session.clone(), Instant::now());
        return add(
            Redirect::to("/__admin/").into_response(),
            "set-cookie",
            &format!(
                "pcmcp_admin={session}; HttpOnly; Path=/__admin; SameSite=Strict; Max-Age=604800"
            ),
        );
    }
    let token = bearer(req);
    let authorized = client
        .admin
        .lock()
        .unwrap()
        .get(sid)
        .is_some_and(|t| t.elapsed().as_secs() < 604800);
    if !authorized && (client.limited(ip) || !config::same(key, token)) {
        if !token.is_empty() {
            client.failure(ip)
        }
        return if path == "/__admin/api" {
            err(401, "Unauthorized")
        } else {
            Redirect::to(login).into_response()
        };
    }
    match (&req.method, path) {
        (&Method::GET, "/__admin") => Redirect::to("/__admin/").into_response(),
        (&Method::GET, "/__admin/" | "/__admin/index.html") => Html(
            include_str!("../src/app/ui/index.html")
                .replace("class=\"shell\"", "class=\"shell web-mode\""),
        )
        .into_response(),
        (&Method::GET, "/__admin/renderer.js") => add(
            include_str!("../src/app/ui/renderer.js").into_response(),
            "content-type",
            "text/javascript; charset=utf-8",
        ),
        (&Method::GET, "/__admin/styles.css") => add(
            concat!(
                include_str!("../src/app/ui/styles.css"),
                "\n.web-mode :is(#hideBtn,#pinBtn,#quitBtn,#autoStartRow){display:none!important}"
            )
            .into_response(),
            "content-type",
            "text/css; charset=utf-8",
        ),
        (&Method::POST, "/__admin/api") => {
            if !config::same(key, token) && header(req, "x-pc-mcp-admin") != "1" {
                return err(403, "Missing admin header");
            }
            let Ok(bytes) = to_bytes(body, 262144).await else {
                return err(413, "Request too large");
            };
            let Ok(p) = serde_json::from_slice::<V>(&bytes) else {
                return err(400, "Invalid JSON");
            };
            match app.action(&p, false).await {
                Ok(v) => response(200, v),
                Err(e) => err(400, &e.to_string()),
            }
        }
        _ => err(404, "Not found"),
    }
}

async fn request(
    State(listener): State<Listener>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response {
    let (req, body) = request.into_parts();
    let path = req.uri.path();
    let app = &listener.app;
    let c = app.get();
    let host = header(&req, "host");
    let origin = header(&req, "origin");
    let is_admin = path == "/__admin" || path.starts_with("/__admin/");
    let lan = listener.kind == Kind::Lan;
    let proxy = listener.kind == Kind::Proxy;
    if listener.closing.is_cancelled() {
        return err(503, "Listener closed");
    }
    let forwarded = [
        "forwarded",
        "x-forwarded-host",
        "x-forwarded-for",
        "cf-connecting-ip",
        "x-forwarded-proto",
    ]
    .iter()
    .any(|k| req.headers.contains_key(*k));
    let local = peer.ip().is_loopback()
        && !forwarded
        && [
            format!("127.0.0.1:{}", listener.addr.port()),
            format!("localhost:{}", listener.addr.port()),
            format!("[::1]:{}", listener.addr.port()),
        ]
        .contains(&host.to_ascii_lowercase());
    if is_admin {
        if lan || proxy || !local {
            return err(404, "Not Found");
        }
        if !origin.is_empty() && origin != format!("http://{host}") {
            return err(403, "Cross-origin request rejected");
        }
        let mut r = admin(app, &req, body, &c, peer.ip()).await;
        if r.status() == StatusCode::SEE_OTHER {
            *r.status_mut() = StatusCode::FOUND;
        }
        for (k, v) in [
            ("cache-control", "no-store"),
            ("x-frame-options", "DENY"),
            (
                "content-security-policy",
                "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
            ),
        ] {
            r = add(r, k, v)
        }
        return r;
    }
    if proxy
        && (c["tunnelMode"] != "custom"
            || c["enabled"] != true
            || c["proxyPort"] != listener.addr.port())
    {
        return err(404, "Not Found");
    }
    let enabled = c["enabled"] == true;
    let endpoint = s(&c["endpointPath"]);
    let messages = format!("{endpoint}/messages");
    let mcp = path == endpoint || path == messages;
    let binary = !mcp && path.starts_with("/transfer/");
    if lan {
        let deny = lan_denial(
            enabled && listener.binding == c["lanBinding"],
            peer.ip(),
            origin,
            listener.addr,
        );
        if let Some(code) = deny {
            *app.denial.lock().unwrap() = json!({"code":code,"time":now(),"clientIp":peer.ip()});
            return response(
                403,
                json!({"code":code,"clientIp":peer.ip(),"error":"forbidden"}),
            );
        }
    }
    if path == "/health" && matches!(req.method, Method::GET | Method::HEAD) {
        return response(
            200,
            if lan {
                json!({"ok":true})
            } else {
                json!({"ok":true,"enabled":enabled,"name":c["instanceName"],"platform":PLATFORM,"version":VERSION,"endpoint":endpoint})
            },
        );
    }
    if lan && !mcp && !binary {
        return err(404, "Not Found");
    }
    if !enabled {
        return err(503, "service_disabled");
    }
    let forward = peer.ip().is_loopback() && !lan && !local;
    let ip = if forward {
        ["cf-connecting-ip", "x-forwarded-for"]
            .iter()
            .find_map(|k| header(&req, k).split(',').next()?.trim().parse().ok())
            .unwrap_or(peer.ip())
    } else {
        peer.ip()
    };
    let mut base = if proxy {
        s(&c["customPublicUrl"]).to_string()
    } else if !local && !lan && c["tunnelMode"] != "custom" {
        app.origin(&c)
    } else {
        String::new()
    };
    if base.is_empty() {
        base = if local {
            format!("http://{host}")
        } else {
            format!("http://{}", listener.addr)
        }
    }
    if !origin.is_empty()
        && !lan
        && path != "/oauth/authorize"
        && !url::Url::parse(&base).is_ok_and(|u| u.origin().ascii_serialization() == origin)
    {
        return err(403, "Invalid origin");
    }
    // Never derive a transfer destination from an arbitrary Host / X-Forwarded-Host.
    // The LAN and loopback origins come from the bound listener; tunnels and
    // proxy prefixes are provided by the local configuration, not the caller.
    let transfer_base = if lan {
        format!("http://{}", listener.addr)
    } else if local && !proxy {
        // `local` already checked the exact loopback hostname and bound port.
        format!("http://{host}")
    } else if !proxy
        && !forwarded
        && listener.addr.ip().is_ipv4()
        && matches!(listener.addr.ip(),IpAddr::V4(v4) if v4.is_private())
        && host == listener.addr.to_string()
    {
        format!("http://{}", listener.addr)
    } else if proxy || c["tunnelMode"] != "custom" {
        app.origin(&c)
    } else {
        String::new()
    };
    if binary {
        if !origin.is_empty()
            || req.uri.query().is_some()
            || transfer_base.is_empty()
            || req.headers.get_all("authorization").iter().count() != 1
        {
            return err(404, "Not Found");
        }
        return add(
            app.transfers
                .http(&transfer_base, &req, body, bearer(&req))
                .await,
            "cache-control",
            "private, no-store, no-transform",
        );
    }
    let cross = !lan && path != "/oauth/authorize";
    let mut res = if cross && req.method == Method::OPTIONS {
        StatusCode::NO_CONTENT.into_response()
    } else if !mcp {
        let Ok(bytes) = to_bytes(body, 65536).await else {
            return err(413, "Body too large");
        };
        app.oauth
            .route(&req, &bytes, &c, &base, &ip.to_string())
            .unwrap_or_else(|| err(404, "Not Found"))
    } else {
        let scope = app.transfers.scope(transfer_base, listener.closing.clone());
        transfer::SCOPE
            .scope(scope, rpc(&listener, &req, body, &c, &base, ip, local))
            .await
    };
    if cross && !origin.is_empty() {
        for (k, v) in [
            ("access-control-allow-origin", origin),
            (
                "access-control-allow-headers",
                "Content-Type, Authorization, MCP-Session-Id, MCP-Protocol-Version, Last-Event-ID",
            ),
            (
                "access-control-expose-headers",
                "MCP-Session-Id, WWW-Authenticate",
            ),
            ("access-control-allow-methods", "GET, POST, DELETE, OPTIONS"),
        ] {
            res = add(res, k, v)
        }
    }
    res
}

fn stream(
    listener: Listener,
    first: String,
    channel: Option<(String, mpsc::Receiver<StreamItem>)>,
) -> Response {
    let epoch = listener.app.auth_epoch.load(Ordering::SeqCst);
    let output = async_stream::stream! {
      yield Ok::<Bytes,std::convert::Infallible>(Bytes::from(first));
      let mut stream=channel;let mut heartbeat=tokio::time::interval_at(tokio::time::Instant::now()+Duration::from_secs(20),Duration::from_secs(20));
      loop{
       if listener.app.auth_epoch.load(Ordering::SeqCst)!=epoch{break}
       tokio::select!{
         _=listener.closing.cancelled()=>break,
         _=heartbeat.tick()=>yield Ok(Bytes::from_static(b": keepalive\n\n")),
          msg=async {match stream.as_mut(){Some((_,rx))=>rx.recv().await,None=>std::future::pending().await}}=>match msg{
             Some((v,command))=>{
                yield Ok(Bytes::from(format!("event: message\ndata: {v}\n\n")));
                command.sent();
             },None=>break}
       }
      }
    };
    let r = Body::from_stream(output).into_response();
    add(
        add(
            add(r, "content-type", "text/event-stream; charset=utf-8"),
            "cache-control",
            "no-store, no-transform",
        ),
        "x-accel-buffering",
        "no",
    )
}

async fn rpc(
    l: &Listener,
    req: &Parts,
    body: Body,
    c: &V,
    base: &str,
    ip: IpAddr,
    local: bool,
) -> Response {
    let app = &l.app;
    let cl = &app.clients;
    let query = req.uri.query().unwrap_or("").as_bytes();
    let key = form(query, "key");
    let token = bearer(req);
    let lan = l.kind == Kind::Lan;
    let fixed = s(&c["accessKey"]);
    let auth = if cl.limited(ip) {
        None
    } else if config::same(token, fixed) {
        Some(("direct-key".to_owned(), "Direct Access Key".to_owned()))
    } else {
        (!lan && !token.is_empty())
            .then(|| app.oauth.bearer(token))
            .flatten()
            .or_else(|| {
                (c["allowQueryKey"] == true && config::same(&key, fixed))
                    .then(|| ("url-key".into(), "URL Key Client".into()))
            })
    };
    let Some((cid, client)) = auth else {
        if !token.is_empty() || !key.is_empty() {
            cl.failure(ip)
        }
        let mut challenge = "Bearer realm=\"pc-mcp\"".to_string();
        if !lan && let Ok(u) = url::Url::parse(base) {
            challenge += &format!(
                ", resource_metadata=\"{}/.well-known/oauth-protected-resource{}{}\"",
                u.origin().ascii_serialization(),
                u.path().trim_end_matches('/'),
                s(&c["endpointPath"])
            )
        }
        let denied = add(err(401, "unauthorized"), "www-authenticate", &challenge);
        // A matching one-shot probe only decorates the normal rejection. It
        // never authenticates a client, starts a session or executes RPC.
        if !lan
            && req.method == Method::POST
            && req.uri.path() == s(&c["endpointPath"])
            && req.uri.query().is_none()
            && !req.headers.contains_key("authorization")
            && let Some(proof) = app
                .tunnels
                .answer_probe(header(req, "x-pc-mcp-probe"), l.kind == Kind::Proxy)
        {
            return add(
                add(denied, "x-pc-mcp-proof", &proof),
                "cache-control",
                "no-store",
            );
        }
        return denied;
    };
    cl.rate.lock().unwrap().remove(&ip);
    let is_messages = req.uri.path() != s(&c["endpointPath"]);
    let wire = header(req, "mcp-session-id");
    if wire.len() > 192 {
        return err(400, "Invalid session ID");
    }
    let conn = if lan {
        "lan"
    } else if l.kind == Kind::Proxy || !local {
        "public"
    } else {
        "local"
    };
    let source = |transport: &str| protocol::source(&client, conn, transport, &ip.to_string());
    let owner = format!("{:?}:{cid}", l.kind);
    let session = cl.sessions.lock().unwrap().get(wire).cloned();
    if session.as_ref().is_some_and(|(id, _, _)| id != &owner) {
        return err(403, "Session client mismatch");
    }
    if is_messages && req.method != Method::POST {
        return err(405, "POST required");
    }
    if req.method == Method::DELETE {
        if !wire.is_empty() {
            if let Some((_, trace, closed)) = cl.sessions.lock().unwrap().remove(wire) {
                closed.cancel();
                app.transfers.disconnect(s(&trace["session"]));
            }
            let mut deleted = cl.deleted.lock().unwrap();
            deleted.push_front(wire.into());
            deleted.truncate(1024)
        }
        return StatusCode::NO_CONTENT.into_response();
    }
    if !wire.is_empty() && cl.deleted.lock().unwrap().iter().any(|x| x == wire) {
        return err(404, "MCP session closed");
    }
    if req.method == Method::GET {
        if !header(req, "accept").contains("text/event-stream") {
            return err(405, "Expected text/event-stream");
        }
        if !wire.is_empty()
            || matches!(
                header(req, "mcp-protocol-version"),
                "2025-06-18" | "2025-03-26"
            )
        {
            if !wire.is_empty() && session.is_none() {
                return err(404, "MCP session not found");
            }
            return stream(l.clone(), ": streamable-http-ready\n\n".into(), None);
        }
        let id = Uuid::new_v4().to_string();
        let (tx, rx) = mpsc::channel(16);
        let mut streams = cl.streams.lock().unwrap();
        streams.retain(|_, (_, trace, x, gone)| {
            if x.is_closed() {
                gone.cancel();
                app.transfers.disconnect(s(&trace["session"]));
                false
            } else {
                true
            }
        });
        if streams.len() >= 256 {
            return err(429, "SSE session limit");
        }
        let trace = source("sse");
        let session_id = s(&trace["session"]).to_owned();
        let transfers = app.transfers.clone();
        let sender = tx.clone();
        let closed = l.closing.clone();
        let gone = CancellationToken::new();
        let on_close = gone.clone();
        tokio::spawn(async move {
            tokio::select! {_=closed.cancelled()=>{},_=sender.closed()=>{}}
            on_close.cancel();
            transfers.disconnect(&session_id);
        });
        streams.insert(id.clone(), (owner, trace, tx, gone));
        let suffix = if cid == "url-key" {
            format!("&key={}", tag(&key))
        } else {
            String::new()
        };
        let prefix = url::Url::parse(base)
            .map(|u| u.path().trim_end_matches('/').to_owned())
            .unwrap_or_default();
        let first = format!(
            "event: endpoint\ndata: {prefix}{}/messages?sessionId={id}{suffix}\n\n",
            s(&c["endpointPath"])
        );
        return stream(l.clone(), first, Some((id, rx)));
    }
    if req.method != Method::POST {
        return err(405, "Method not allowed");
    }
    let epoch = app.auth_epoch.load(Ordering::SeqCst);
    let Ok(bytes) = to_bytes(body, LIMIT).await else {
        return err(413, "Body too large");
    };
    let Ok(data) = serde_json::from_slice::<V>(&bytes) else {
        return response(400, protocol::rpc_err(&V::Null, -32700, "Parse error"));
    };
    if data.as_array().is_some_and(Vec::is_empty) {
        return response(400, protocol::rpc_err(&V::Null, -32600, "Empty batch"));
    }
    if epoch != app.auth_epoch.load(Ordering::SeqCst) || l.closing.is_cancelled() {
        return err(403, "Configuration changed");
    }
    if is_messages {
        let id = form(query, "sessionId");
        let Some((client_id, mut trace, tx, gone)) = cl.streams.lock().unwrap().get(&id).cloned()
        else {
            return err(404, "SSE session not found");
        };
        if client_id != owner {
            return err(403, "Session client mismatch");
        }
        if tx.is_closed() {
            return err(404, "SSE session closed");
        }
        let app = app.clone();
        let closing = l.closing.clone();
        let scope = transfer::SCOPE.with(Clone::clone).for_session(gone.clone());
        trace["connection"] = json!(conn);
        trace["ip"] = json!(ip);
        tokio::spawn(async move {
            let mut command = remote::Command::new(&app, gone, epoch, &id);
            let result = tokio::select! {_=closing.cancelled()=>return,_=tx.closed()=>return,r=transfer::SCOPE.scope(scope,protocol::batch(&app,&data,&mut trace,Some(&mut command)))=>r};
            if let Some(row) = app.clients.streams.lock().unwrap().get_mut(&id) {
                row.1 = trace
            }
            if let Some(result) = result
                && epoch == app.auth_epoch.load(Ordering::SeqCst)
            {
                let _ = tx.send((result, command)).await;
            }
        });
        return StatusCode::ACCEPTED.into_response();
    }
    let init = data["method"] == "initialize"
        || data
            .as_array()
            .is_some_and(|a| a.iter().any(|x| x["method"] == "initialize"));
    let (mut trace, closed) = match (init, session) {
        (true, _) => (source("http"), CancellationToken::new()),
        (false, Some((_, trace, closed))) => (trace, closed),
        (false, None) => {
            // Stateless calls still support the existing tools. They cannot
            // create a ticket or invent a resumable session by sending an ID.
            let closed = CancellationToken::new();
            closed.cancel();
            (source("http"), closed)
        }
    };
    trace["connection"] = json!(conn);
    trace["ip"] = json!(ip);
    let scope = transfer::SCOPE
        .with(Clone::clone)
        .for_session(closed.clone());
    let mut command = remote::Command::new(app, closed.clone(), epoch, wire);
    let result = transfer::SCOPE
        .scope(
            scope,
            protocol::batch(app, &data, &mut trace, Some(&mut command)),
        )
        .await;
    let next = if init {
        Uuid::new_v4().to_string()
    } else {
        wire.to_owned()
    };
    if !closed.is_cancelled() && !next.is_empty() && epoch == app.auth_epoch.load(Ordering::SeqCst)
    {
        let mut sessions = cl.sessions.lock().unwrap();
        if sessions.len() >= 1024
            && !sessions.contains_key(&next)
            && let Some(k) = sessions.keys().next().cloned()
            && let Some((_, old, evicted)) = sessions.remove(&k)
        {
            evicted.cancel();
            app.transfers.disconnect(s(&old["session"]));
        }
        if !closed.is_cancelled() && !cl.deleted.lock().unwrap().contains(&next) {
            sessions.insert(next.clone(), (owner, trace, closed));
        }
    }
    let res = match result {
        Some(r) if command.pending() => {
            // Dispatch only after Hyper has consumed the response frame. A
            // dropped unpolled body never starts a disruptive operation.
            let output = async_stream::stream! {
                yield Ok::<Bytes,std::convert::Infallible>(Bytes::from(r.to_string()));
                command.sent();
            };
            add(
                Body::from_stream(output).into_response(),
                "content-type",
                "application/json",
            )
        }
        Some(r) => response(200, r),
        None => StatusCode::ACCEPTED.into_response(),
    };
    let res = add(res, "cache-control", "no-store");
    if init {
        add(res, "mcp-session-id", &next)
    } else {
        res
    }
}

fn lan_denial(active: bool, ip: IpAddr, origin: &str, addr: SocketAddr) -> Option<&'static str> {
    if !active {
        Some("lan_inactive")
    } else if !matches!(ip,IpAddr::V4(a) if a.is_private()) {
        Some("lan_peer_denied")
    } else if !origin.is_empty() && origin != format!("http://{addr}") {
        Some("lan_origin_denied")
    } else {
        None
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lan_gate_allows_routed_private_peers_only() {
        let address = "192.168.2.1:17880".parse().unwrap();
        let peer = "10.77.0.1".parse().unwrap();
        assert_eq!(lan_denial(true, peer, "", address), None);
        assert_eq!(
            lan_denial(true, peer, "http://192.168.2.1:17880", address),
            None
        );
        for ip in ["127.0.0.1", "8.8.8.8", "172.32.0.1", "169.254.1.2", "::1"] {
            assert_eq!(
                lan_denial(true, ip.parse().unwrap(), "", address),
                Some("lan_peer_denied")
            );
        }
        assert_eq!(lan_denial(false, peer, "", address), Some("lan_inactive"));
        assert_eq!(
            lan_denial(true, peer, "https://example.org", address),
            Some("lan_origin_denied")
        );
    }
}
