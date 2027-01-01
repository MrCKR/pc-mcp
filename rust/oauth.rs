//! OAuth endpoints for the main and reverse-proxy listeners. One shared instance
//! per data directory: consuming a grant and committing its replacement serialize
//! on the same lock, including across listeners. Never persist raw credentials.
use std::{
    collections::{HashMap, VecDeque},
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Result, ensure};
use axum::{
    body::Body,
    http::{Method, StatusCode, header, request::Parts},
    response::Response,
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD},
};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use url::{Url, form_urlencoded};

const SCOPE: &str = "mcp:tools";
const ACCESS_SECONDS: u64 = 90 * 86400;
const REFRESH_SECONDS: u64 = 365 * 86400;
const MAX_CLIENTS: usize = 128;
const MAX_TOKENS: usize = 128;
const MAX_PENDING: usize = 256;
const BODY_LIMIT: usize = 64 * 1024;
const AUTH_METHODS: [&str; 3] = ["none", "client_secret_post", "client_secret_basic"];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn hash(raw: &str) -> String {
    format!("{:x}", Sha256::digest(raw.as_bytes()))
}

fn equal(a: &str, b: &str) -> bool {
    bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

fn random() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

fn key_matches(expected: &str, candidate: &str) -> bool {
    let (expected, candidate) = (expected.trim(), candidate.trim());
    if expected.is_empty() || candidate.is_empty() {
        return false;
    }
    let normalize = |s: &str| {
        let upper = s.to_uppercase();
        if expected.starts_with("PC-") {
            upper.replace('-', "")
        } else {
            upper
        }
    };
    equal(&hash(&normalize(expected)), &hash(&normalize(candidate)))
}

// Field names and millisecond timestamps match the Node v1 store. Older tokens
// without a refresh grant remain valid until their access expiry.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Client {
    client_id: String,
    #[serde(default)]
    client_name: String,
    redirect_uris: Vec<String>,
    #[serde(default)]
    secret_hash: String,
    #[serde(default)]
    token_endpoint_auth_method: String,
    #[serde(default)]
    authorized: bool,
    #[serde(default)]
    created_at: u64,
}

impl Client {
    fn name(&self) -> &str {
        if self.client_name.is_empty() {
            &self.client_id
        } else {
            &self.client_name
        }
    }

    fn confidential(&self) -> bool {
        !self.secret_hash.is_empty()
            || !matches!(self.token_endpoint_auth_method.as_str(), "none" | "")
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Token {
    id: String,
    client_id: String,
    #[serde(default)]
    client_name: String,
    #[serde(default)]
    scope: String,
    access_hash: String,
    #[serde(default)]
    refresh_hash: String,
    #[serde(default)]
    created_at: u64,
    #[serde(default)]
    last_used_at: u64,
    access_expires_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh_expires_at: Option<u64>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Disk {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    clients: Vec<Client>,
    #[serde(default)]
    tokens: Vec<Token>,
}

impl Disk {
    fn client(&self, id: &str) -> Option<&Client> {
        self.clients.iter().find(|c| c.client_id == id)
    }

    fn prune(&mut self) {
        let now = now_ms();
        self.tokens
            .retain(|t| t.refresh_expires_at.unwrap_or(t.access_expires_at) > now);
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Grant {
    client_id: String,
    redirect_uri: String,
    challenge: String,
    state: String,
    resource: String,
    issuer: String,
}

#[derive(Default)]
struct Pending(VecDeque<(Instant, String, Grant)>);

impl Pending {
    fn issue(&mut self, grant: Grant) -> String {
        if self.0.len() >= MAX_PENDING {
            self.0.pop_front();
        }
        let raw = random();
        self.0.push_back((Instant::now(), hash(&raw), grant));
        raw
    }

    fn take(&mut self, raw: &str, ttl_seconds: u64) -> Option<Grant> {
        let digest = hash(raw);
        let index = self.0.iter().position(|(_, h, _)| equal(h, &digest))?;
        let (issued, _, grant) = self.0.remove(index)?;
        (issued.elapsed().as_secs() < ttl_seconds).then_some(grant)
    }
}

struct Bucket {
    start: Instant,
    requests: u32,
    failures: u32,
}

#[derive(Default)]
struct State {
    disk: Disk,
    forms: Pending,
    codes: Pending,
    rates: HashMap<String, Bucket>,
}

impl State {
    // Use the effective peer supplied by the listener, not user-controlled headers.
    fn allow(&mut self, ip: &str) -> bool {
        self.rates.retain(|_, b| b.start.elapsed().as_secs() < 60);
        if self.rates.len() >= 512 && !self.rates.contains_key(ip) {
            return false;
        }
        let b = self.rates.entry(ip.to_owned()).or_insert_with(|| Bucket {
            start: Instant::now(),
            requests: 0,
            failures: 0,
        });
        let limit = match ip {
            "127.0.0.1" | "::1" | "::ffff:127.0.0.1" | "local" => 60,
            _ => 12,
        };
        b.requests = b.requests.saturating_add(1);
        b.failures < limit && b.requests <= limit * 10
    }
}

pub struct OAuth {
    path: PathBuf,
    state: Mutex<State>,
}

impl OAuth {
    pub fn open(data_dir: &Path) -> Result<Self> {
        fs::create_dir_all(data_dir)?;
        let path = data_dir.join("oauth.json");
        let mut disk = match fs::read_to_string(&path) {
            Ok(s) => serde_json::from_str::<Disk>(s.trim_start_matches('\u{feff}'))?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Disk::default(),
            Err(e) => return Err(e.into()),
        };
        ensure!(disk.version <= 1, "Unsupported oauth.json version");
        disk.version = 1;
        disk.prune();
        Ok(Self {
            path,
            state: Mutex::new(State {
                disk,
                ..State::default()
            }),
        })
    }

    // Publish the new state only after atomic replacement succeeds. A failed
    // write cannot invalidate a still-usable refresh token or issue a ghost grant.
    fn commit(&self, state: &mut State, mut next: Disk) -> Result<()> {
        next.prune();
        crate::atomic_json(&self.path, &serde_json::to_value(&next)?)?;
        state.disk = next;
        Ok(())
    }

    pub fn bearer(&self, token: &str) -> Option<(String, String)> {
        if token.is_empty() {
            return None;
        }
        let digest = hash(token);
        let mut state = self.state.lock().ok()?;
        let now = now_ms();
        let t = state
            .disk
            .tokens
            .iter_mut()
            .find(|t| equal(&digest, &t.access_hash))?;
        if t.access_expires_at <= now {
            return None;
        }
        t.last_used_at = now;
        let name = if t.client_name.is_empty() {
            &t.client_id
        } else {
            &t.client_name
        };
        Some((t.client_id.clone(), name.clone()))
    }

    pub fn list(&self) -> Value {
        let Ok(mut state) = self.state.lock() else {
            return json!([]);
        };
        state.disk.prune();
        Value::Array(
            state
                .disk
                .tokens
                .iter()
                .map(|t| {
                    json!({
                        "id": t.id, "clientId": t.client_id, "clientName": t.client_name,
                        "createdAt": t.created_at, "lastUsedAt": t.last_used_at,
                        "accessExpiresAt": t.access_expires_at,
                    })
                })
                .collect(),
        )
    }

    pub fn revoke(&self, id: Option<&str>) -> Result<()> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("OAuth state unavailable"))?;
        let mut next = state.disk.clone();
        if let Some(id) = id {
            next.tokens.retain(|t| t.id != id);
        } else {
            next.tokens.clear();
        }
        self.commit(&mut state, next)?;
        if id.is_none() {
            state.codes.0.clear();
            state.forms.0.clear();
        }
        Ok(())
    }

    pub fn route(
        &self,
        req: &Parts,
        body: &[u8],
        settings: &Value,
        origin: &str,
        peer_ip: &str,
    ) -> Option<Response> {
        let path = req.uri.path();
        let endpoint = settings["endpointPath"].as_str().unwrap_or("/mcp");
        if req.method == Method::GET || req.method == Method::HEAD {
            let well_known = |base: &str| {
                path.strip_prefix(base)
                    .is_some_and(|s| s.is_empty() || s.starts_with('/'))
            };
            let metadata = if well_known("/.well-known/oauth-protected-resource") {
                Some(json!({
                    "resource": format!("{origin}{endpoint}"), "authorization_servers": [origin],
                    "bearer_methods_supported": ["header"], "scopes_supported": [SCOPE],
                }))
            } else if well_known("/.well-known/oauth-authorization-server")
                || well_known("/.well-known/openid-configuration")
                || path == format!("{endpoint}/.well-known/openid-configuration")
            {
                Some(json!({
                    "issuer": origin, "authorization_endpoint": format!("{origin}/oauth/authorize"),
                    "token_endpoint": format!("{origin}/oauth/token"),
                    "registration_endpoint": format!("{origin}/oauth/register"),
                    "response_types_supported": ["code"], "grant_types_supported": ["authorization_code", "refresh_token"],
                    "token_endpoint_auth_methods_supported": AUTH_METHODS,
                    "code_challenge_methods_supported": ["S256"], "scopes_supported": [SCOPE],
                }))
            } else {
                None
            };
            if let Some(value) = metadata {
                let mut res = json_response(200, value);
                if req.method == Method::HEAD {
                    *res.body_mut() = Body::empty();
                }
                return Some(res);
            }
        }
        let allow = match path {
            "/oauth/register" | "/oauth/token" => "POST",
            "/oauth/authorize" => "GET, POST",
            _ => return None,
        };
        if !(req.method == Method::POST
            || (path == "/oauth/authorize" && req.method == Method::GET))
        {
            let mut res = error(405, "invalid_request");
            res.headers_mut()
                .insert(header::ALLOW, header::HeaderValue::from_static(allow));
            return Some(res);
        }
        if body.len() > BODY_LIMIT || req.uri.query().unwrap_or_default().len() > BODY_LIMIT {
            return Some(error(413, "invalid_request"));
        }
        let Ok(mut state) = self.state.lock() else {
            return Some(error(500, "server_error"));
        };
        if !state.allow(peer_ip) {
            return Some(error(429, "slow_down"));
        }
        let response = match path {
            "/oauth/register" => self.register(&mut state, body),
            "/oauth/token" => self.exchange(&mut state, req, body, origin, endpoint),
            _ => self.authorize(&mut state, req, body, settings, origin, peer_ip),
        }
        .unwrap_or_else(|_| error(500, "server_error"));
        if (response.status() == StatusCode::UNAUTHORIZED
            || (path == "/oauth/token" && response.status().is_client_error()))
            && let Some(b) = state.rates.get_mut(peer_ip)
        {
            b.failures += 1;
        }
        Some(response)
    }

    fn register(&self, state: &mut State, body: &[u8]) -> Result<Response> {
        let Ok(meta) = serde_json::from_slice::<Value>(body) else {
            return Ok(error(400, "invalid_client_metadata"));
        };
        let Some(uris) = meta["redirect_uris"].as_array() else {
            return Ok(error(400, "invalid_redirect_uri"));
        };
        let redirects: Vec<String> = uris
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| redirect_url(s).is_some())
            .map(str::to_owned)
            .collect();
        if redirects.is_empty() || redirects.len() != uris.len() {
            return Ok(error(400, "invalid_redirect_uri"));
        }
        let method = match meta.get("token_endpoint_auth_method") {
            Some(Value::String(s)) => s.as_str(),
            None => "none",
            _ => return Ok(error(400, "invalid_client_metadata")),
        };
        if !AUTH_METHODS.contains(&method) {
            return Ok(error(400, "invalid_client_metadata"));
        }
        let mut next = state.disk.clone();
        while next.clients.len() >= MAX_CLIENTS {
            let Some(i) = next.clients.iter().position(|c| {
                !c.authorized && !next.tokens.iter().any(|t| t.client_id == c.client_id)
            }) else {
                return Ok(error(503, "temporarily_unavailable"));
            };
            next.clients.remove(i);
        }
        let name = meta["client_name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("MCP Client");
        let secret = (method != "none").then(random);
        let client = Client {
            client_id: format!("pcmcp_{:024x}", rand::random::<u128>() >> 32),
            client_name: name.chars().filter(|c| !c.is_control()).take(120).collect(),
            redirect_uris: redirects,
            secret_hash: secret.as_deref().map(hash).unwrap_or_default(),
            token_endpoint_auth_method: method.to_owned(),
            authorized: false,
            created_at: now_ms(),
        };
        let mut output = json!({
            "client_id": client.client_id, "client_name": client.client_name,
            "client_id_issued_at": client.created_at / 1000, "redirect_uris": client.redirect_uris,
            "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"],
            "token_endpoint_auth_method": method,
        });
        if let Some(secret) = secret {
            output["client_secret"] = json!(secret);
            output["client_secret_expires_at"] = json!(0);
        }
        next.clients.push(client);
        self.commit(state, next)?;
        Ok(json_response(201, output))
    }

    fn authorize(
        &self,
        state: &mut State,
        req: &Parts,
        body: &[u8],
        settings: &Value,
        origin: &str,
        ip: &str,
    ) -> Result<Response> {
        let post = req.method == Method::POST;
        if post
            && req
                .headers
                .get("sec-fetch-site")
                .is_some_and(|v| v == "cross-site")
        {
            return Ok(error(403, "access_denied"));
        }
        let raw = if post {
            body
        } else {
            req.uri.query().unwrap_or_default().as_bytes()
        };
        let Some(params) = form(raw) else {
            return Ok(error(400, "invalid_request"));
        };
        let p = |k| field(&params, k);
        let id = p("client_id");
        let uri = p("redirect_uri");
        // Never invent a registration from an authorization URL or redirect on
        // GET validation errors. Only explicit consent/denial may leave this page.
        let Some(client) = state.disk.client(id) else {
            return Ok(error(400, "invalid_client"));
        };
        let Some(redirect) = registered_redirect(uri, &client.redirect_uris) else {
            return Ok(error(400, "invalid_redirect_uri"));
        };
        let challenge = p("code_challenge");
        if !matches!(p("response_type"), "code" | "")
            || !matches!(p("code_challenge_method"), "S256" | "")
            || (challenge.is_empty() && !client.confidential())
            || (!challenge.is_empty()
                && !URL_SAFE_NO_PAD
                    .decode(challenge)
                    .is_ok_and(|v| v.len() == 32))
        {
            return Ok(error(400, "invalid_request"));
        }
        if !matches!(p("scope"), "" | SCOPE) {
            return Ok(error(400, "invalid_scope"));
        }
        let endpoint = settings["endpointPath"].as_str().unwrap_or("/mcp");
        if !p("resource").is_empty() && p("resource") != format!("{origin}{endpoint}") {
            return Ok(error(400, "invalid_target"));
        }
        let grant = Grant {
            client_id: id.to_owned(),
            redirect_uri: uri.to_owned(),
            challenge: challenge.to_owned(),
            state: p("state").to_owned(),
            resource: p("resource").to_owned(),
            issuer: origin.to_owned(),
        };
        let render = |forms: &mut Pending, status, message| {
            let csrf = forms.issue(grant.clone());
            consent(
                status,
                settings["instanceName"].as_str().unwrap_or("我的电脑"),
                client.name(),
                &grant,
                &csrf,
                message,
                &redirect,
            )
        };
        if !post {
            return Ok(render(&mut state.forms, 200, ""));
        }
        // Bind the one-time form to the entire reviewed request, not just an
        // arbitrary nonce. Recheck the registered callback on every POST.
        if state.forms.take(p("csrf"), 15 * 60).as_ref() != Some(&grant) {
            return Ok(render(
                &mut state.forms,
                403,
                "页面会话已过期，请重新输入连接密码。",
            ));
        }
        match p("decision") {
            "deny" => return Ok(callback(uri, "error", "access_denied", &grant.state)),
            "approve" => (),
            _ => return Ok(error(400, "invalid_request")),
        }
        if !key_matches(
            settings["accessKey"].as_str().unwrap_or_default(),
            p("access_key"),
        ) {
            return Ok(render(
                &mut state.forms,
                401,
                "连接密码不正确，请重新输入。",
            ));
        }
        if let Some(bucket) = state.rates.get_mut(ip) {
            bucket.failures = 0;
        }
        if !client.authorized {
            let mut next = state.disk.clone();
            if let Some(c) = next.clients.iter_mut().find(|c| c.client_id == id) {
                c.authorized = true;
            }
            self.commit(state, next)?;
        }
        let code = state.codes.issue(grant);
        Ok(callback(uri, "code", &code, p("state")))
    }

    fn exchange(
        &self,
        state: &mut State,
        req: &Parts,
        body: &[u8],
        origin: &str,
        endpoint: &str,
    ) -> Result<Response> {
        let json_body = req
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| {
                s.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            });
        let Some(params) = (if json_body {
            serde_json::from_slice::<Params>(body).ok()
        } else {
            form(body)
        }) else {
            return Ok(error(400, "invalid_request"));
        };
        let p = |k| field(&params, k);
        if !p("resource").is_empty() && p("resource") != format!("{origin}{endpoint}") {
            return Ok(error(400, "invalid_target"));
        }
        let (client_id, secret) = if req.headers.contains_key(header::AUTHORIZATION) {
            let Some((id, secret)) = basic_auth(req) else {
                return Ok(invalid_client());
            };
            if (!p("client_id").is_empty() && p("client_id") != id)
                || !p("client_secret").is_empty()
            {
                return Ok(invalid_client());
            }
            (id, secret)
        } else {
            (p("client_id").to_owned(), p("client_secret").to_owned())
        };

        // Look up the authoritative client from the grant, never from a caller's
        // purported client_id. Refreshing must also verify confidential secrets.
        let mut replace = None;
        let (owner, scope) = match p("grant_type") {
            "authorization_code" => {
                let Some(code) = state.codes.take(p("code"), 5 * 60) else {
                    return Ok(error(400, "invalid_grant"));
                };
                if code.issuer != origin
                    || (!p("redirect_uri").is_empty() && p("redirect_uri") != code.redirect_uri)
                    || (!code.resource.is_empty()
                        && !p("resource").is_empty()
                        && p("resource") != code.resource)
                {
                    return Ok(error(400, "invalid_grant"));
                }
                if !code.challenge.is_empty() {
                    let verifier = p("code_verifier");
                    if !(43..=128).contains(&verifier.len())
                        || !verifier
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
                        || !equal(
                            &URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())),
                            &code.challenge,
                        )
                    {
                        return Ok(error(400, "invalid_grant"));
                    }
                } else if !state
                    .disk
                    .client(&code.client_id)
                    .is_some_and(Client::confidential)
                {
                    return Ok(error(400, "invalid_grant"));
                }
                (code.client_id, SCOPE.to_owned())
            }
            "refresh_token" => {
                let raw = p("refresh_token");
                if raw.is_empty() {
                    return Ok(error(400, "invalid_grant"));
                }
                let digest = hash(raw);
                let Some((index, token)) = state.disk.tokens.iter().enumerate().find(|(_, t)| {
                    equal(&t.refresh_hash, &digest)
                        && t.refresh_expires_at.unwrap_or_default() > now_ms()
                }) else {
                    return Ok(error(400, "invalid_grant"));
                };
                replace = Some(index);
                let scope = if token.scope.is_empty() {
                    SCOPE
                } else {
                    &token.scope
                };
                (token.client_id.clone(), scope.to_owned())
            }
            _ => return Ok(error(400, "unsupported_grant_type")),
        };
        if !client_id.is_empty() && owner != client_id {
            return Ok(error(400, "invalid_grant"));
        }
        let Some(client) = state.disk.client(&owner) else {
            return Ok(invalid_client());
        };
        if client.confidential()
            && (secret.is_empty() || !equal(&client.secret_hash, &hash(&secret)))
        {
            return Ok(invalid_client());
        }
        if !p("scope").is_empty() && p("scope") != scope {
            return Ok(error(400, "invalid_scope"));
        }
        let now = now_ms();
        let access = format!("pcmcp_at_{}", random());
        let refresh = format!("pcmcp_rt_{}", random());
        let mut next = state.disk.clone();
        // No plaintext retry cache: the previous pair becomes unusable in the
        // same durable operation that creates the new pair.
        if let Some(i) = replace {
            next.tokens.remove(i);
        }
        next.prune();
        next.tokens.push(Token {
            id: format!("{:016x}", rand::random::<u64>()),
            client_id: owner,
            client_name: client.name().to_owned(),
            scope: scope.clone(),
            access_hash: hash(&access),
            refresh_hash: hash(&refresh),
            created_at: now,
            last_used_at: now,
            access_expires_at: now + ACCESS_SECONDS * 1000,
            refresh_expires_at: Some(now + REFRESH_SECONDS * 1000),
        });
        if next.tokens.len() > MAX_TOKENS {
            next.tokens.drain(..next.tokens.len() - MAX_TOKENS);
        }
        self.commit(state, next)?;
        Ok(json_response(
            200,
            json!({
                "access_token": access, "token_type": "Bearer", "expires_in": ACCESS_SECONDS,
                "refresh_token": refresh, "scope": scope,
            }),
        ))
    }
}

type Params = HashMap<String, String>;

fn field<'a>(params: &'a Params, key: &str) -> &'a str {
    params.get(key).map(String::as_str).unwrap_or_default()
}

fn form(raw: &[u8]) -> Option<Params> {
    let mut out = Params::new();
    for (k, v) in form_urlencoded::parse(raw) {
        if out.insert(k.into_owned(), v.into_owned()).is_some() {
            return None;
        }
    }
    Some(out)
}

fn basic_auth(req: &Parts) -> Option<(String, String)> {
    let values = req.headers.get_all(header::AUTHORIZATION);
    let mut auth = values.iter();
    let (scheme, raw) = auth.next()?.to_str().ok()?.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("Basic") || auth.next().is_some() {
        return None;
    }
    let data = STANDARD
        .decode(raw.trim())
        .or_else(|_| STANDARD_NO_PAD.decode(raw.trim()))
        .ok()?;
    let (id, secret) = std::str::from_utf8(&data).ok()?.split_once(':')?;
    let decode = |s: &str| {
        percent_decode_str(s)
            .decode_utf8()
            .ok()
            .map(|v| v.into_owned())
    };
    Some((decode(id)?, decode(secret)?))
}

fn redirect_url(uri: &str) -> Option<Url> {
    if uri.is_empty()
        || uri.len() > 8192
        || uri.contains('\\')
        || !uri.bytes().all(|b| b.is_ascii_graphic())
    {
        return None;
    }
    let url = Url::parse(uri).ok()?;
    if url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query_pairs().any(|(key, _)| {
            matches!(
                key.as_ref(),
                "state" | "code" | "error" | "error_description"
            )
        })
    {
        return None;
    }
    let (_, rest) = uri.split_once(':')?;
    let authority = rest
        .strip_prefix("//")
        .map(|s| s.split(['/', '?']).next().unwrap_or_default());
    if authority.is_some_and(|a| a.contains('@')) {
        return None;
    }
    match url.scheme() {
        "https" => {
            if authority.is_none_or(str::is_empty) || url.host_str().is_none() {
                return None;
            }
        }
        "http" => {
            loopback_parts(uri)?;
        }
        // RFC 8252 native callbacks (including Cursor, VS Code and Claude).
        // Do not hand off to browser, file or system-action schemes.
        "about" | "blob" | "data" | "file" | "filesystem" | "javascript" | "vbscript" | "ftp"
        | "ws" | "wss" | "mailto" | "tel" | "sms" | "intent" | "shell" | "ms-settings"
        | "chrome" | "resource" | "view-source" => return None,
        _ if url.scheme().len() < 2 || !rest.starts_with('/') || rest == "/" => return None,
        _ => (),
    }
    Some(url)
}

// Compare raw bytes except for a decimal loopback port. URL normalization
// would otherwise allow changed queries, encoded paths or alternate hosts.
fn loopback_parts(uri: &str) -> Option<(&str, &str)> {
    let rest = uri.strip_prefix("http://")?;
    let (authority, suffix) = rest.split_at(rest.find(['/', '?']).unwrap_or(rest.len()));
    for host in ["127.0.0.1", "localhost", "[::1]"] {
        if let Some(port) = authority.strip_prefix(host)
            && (port.is_empty()
                || port
                    .strip_prefix(':')
                    .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())))
        {
            return Some((host, suffix));
        }
    }
    None
}

fn registered_redirect(uri: &str, registered: &[String]) -> Option<Url> {
    let parsed = redirect_url(uri)?;
    let parts = loopback_parts(uri);
    registered
        .iter()
        .any(|reg| {
            reg == uri
                || (parts.is_some() && parts == loopback_parts(reg) && redirect_url(reg).is_some())
        })
        .then_some(parsed)
}

fn response(status: u16, content_type: &'static str, body: String) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::PRAGMA, "no-cache")
        .header("referrer-policy", "no-referrer")
        .header("x-content-type-options", "nosniff")
        .body(Body::from(body))
        .expect("static OAuth response headers")
}

fn json_response(status: u16, value: Value) -> Response {
    response(status, "application/json; charset=utf-8", value.to_string())
}

fn error(status: u16, kind: &str) -> Response {
    json_response(status, json!({ "error": kind }))
}

fn invalid_client() -> Response {
    let mut res = error(401, "invalid_client");
    res.headers_mut().insert(
        header::WWW_AUTHENTICATE,
        header::HeaderValue::from_static("Basic realm=\"pc-mcp\""),
    );
    res
}

fn callback(uri: &str, key: &str, value: &str, state: &str) -> Response {
    let mut query = form_urlencoded::Serializer::new(String::new());
    query.append_pair(key, value);
    if !state.is_empty() {
        query.append_pair("state", state);
    }
    let sep = if uri.contains('?') { '&' } else { '?' };
    let Ok(location) = header::HeaderValue::from_str(&format!("{uri}{sep}{}", query.finish()))
    else {
        return error(400, "invalid_redirect_uri");
    };
    let mut res = response(302, "text/plain", String::new());
    res.headers_mut().insert(header::LOCATION, location);
    res
}

fn html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn consent(
    status: u16,
    instance: &str,
    client: &str,
    grant: &Grant,
    csrf: &str,
    message: &str,
    redirect: &Url,
) -> Response {
    let mut inputs = String::new();
    let method = if grant.challenge.is_empty() {
        ""
    } else {
        "S256"
    };
    for (name, value) in [
        ("csrf", csrf),
        ("client_id", &grant.client_id),
        ("redirect_uri", &grant.redirect_uri),
        ("response_type", "code"),
        ("code_challenge", &grant.challenge),
        ("code_challenge_method", method),
        ("scope", SCOPE),
        ("state", &grant.state),
        ("resource", &grant.resource),
    ] {
        if !value.is_empty() {
            inputs.push_str(&format!(
                r#"<input type="hidden" name="{name}" value="{}">"#,
                html(value)
            ));
        }
    }
    let instance = html(instance);
    let client = html(client);
    let target = html(redirect.as_str());
    let message = html(message);
    let page = format!(
        r#"<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>连接到「{instance}」· PC-MCP</title>
<style>
:root{{color-scheme:dark}}body{{margin:0;background:#0b0d12;color:#eef2f7;font:14px/1.6 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}}
main{{width:min(400px,92vw);box-sizing:border-box;background:#141821;border:1px solid #262d3d;border-radius:16px;padding:24px;overflow-wrap:anywhere}}
small{{color:#60a5fa}}h1{{font-size:19px;margin:.5em 0}}p{{color:#aebacd}}div{{background:#0e1118;border-radius:10px;padding:12px;margin-bottom:16px}}
bdi{{color:#fff}}aside{{color:#fca5a5;margin-bottom:8px}}input,button{{padding:12px;border:0;border-radius:10px;font:inherit}}
input{{display:block;box-sizing:border-box;width:100%;background:#0b0d12;border:1px solid #323c4e;margin:6px 0 16px;font-size:16px}}input[type=hidden]{{display:none}}
footer{{display:flex;flex-direction:row-reverse;gap:10px}}button{{flex:1;cursor:pointer;background:#232936;color:#fff}}button:first-child{{background:#2563eb}}
</style></head><body><main>
<small>PC-MCP 远端控制授权</small><h1>允许访问「{instance}」</h1>
<p>输入 PC-MCP 面板中的连接密码即授权客户端使用全机工具。请核对回调地址，仅允许你信任的客户端连接。</p>
<div>请求客户端：<bdi>{client}</bdi><br>回调目标：<bdi>{target}</bdi></div><aside role="alert">{message}</aside>
<form method="post" action="authorize">{inputs}
<label for="access_key">连接密码</label><input id="access_key" type="password" name="access_key" autocomplete="current-password" autofocus>
<footer><button type="submit" name="decision" value="approve">允许连接</button>
<button type="submit" name="decision" value="deny" formnovalidate>拒绝</button></footer></form></main></body></html>"#
    );
    let mut res = response(status, "text/html; charset=utf-8", page);
    res.headers_mut()
        .insert("x-frame-options", header::HeaderValue::from_static("DENY"));
    // Omit form-action: Chromium applies it to every hop in a post-submit
    // redirect chain, breaking multi-hop OAuth callbacks (e.g. Google Gemini).
    // Scripts are disabled by default-src 'none' and redirects are validated
    // server-side against the registered client on POST.
    res.headers_mut().insert(
        "content-security-policy",
        header::HeaderValue::from_static(
            "default-src 'none'; base-uri 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        ),
    );
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::to_bytes, http::Request};
    use tempfile::tempdir;

    const ISSUER: &str = "https://proxy.example/office";
    const REDIRECT: &str = "cursor://anysphere.cursor-mcp/oauth/callback";
    // RFC 7636 Appendix B.
    const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

    fn call(o: &OAuth, method: &str, path: &str, payload: &str, basic: Option<&str>) -> Response {
        let mut builder = Request::builder().method(method).uri(path);
        if let Some(basic) = basic {
            builder = builder.header(header::AUTHORIZATION, basic);
        }
        if payload.starts_with('{') {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
        }
        let (parts, _) = builder.body(()).unwrap().into_parts();
        let settings =
            json!({"instanceName":"PC <1>", "accessKey":"PC-ABCD-1234", "endpointPath":"/mcp"});
        o.route(&parts, payload.as_bytes(), &settings, ISSUER, "192.0.2.5")
            .unwrap()
    }

    async fn text(res: Response) -> String {
        String::from_utf8(
            to_bytes(res.into_body(), BODY_LIMIT)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap()
    }

    async fn data(res: Response) -> Value {
        serde_json::from_str(&text(res).await).unwrap()
    }

    async fn register(o: &OAuth, auth: &str) -> Value {
        let meta = json!({"client_name": "<test>", "redirect_uris": [REDIRECT], "token_endpoint_auth_method":auth});
        let result = call(o, "POST", "/oauth/register", &meta.to_string(), None);
        assert_eq!(result.status(), 201);
        data(result).await
    }

    fn query(id: &str) -> String {
        format!(
            "client_id={id}&redirect_uri={REDIRECT}&response_type=code&code_challenge={CHALLENGE}&code_challenge_method=S256&state=x%26y"
        )
    }

    async fn csrf(res: Response) -> String {
        assert_eq!(res.headers()["x-frame-options"], "DENY");
        let csp = res.headers()["content-security-policy"].to_str().unwrap();
        assert!(csp.contains("default-src 'none'") && csp.contains("frame-ancestors 'none'"));
        assert!(!csp.contains("form-action"));
        let page = text(res).await;
        assert!(page.find("value=\"approve\"").unwrap() < page.find("value=\"deny\"").unwrap());
        assert!(!page.contains("<test>"));
        assert!(!page.contains("WRONG"));
        let marker = "name=\"csrf\" value=\"";
        assert_eq!(page.matches(marker).count(), 1);
        page.split_once(marker)
            .unwrap()
            .1
            .split('"')
            .next()
            .unwrap()
            .to_owned()
    }

    async fn approve(o: &OAuth, q: &str) -> String {
        let first = call(o, "GET", &format!("/oauth/authorize?{q}"), "", None);
        assert_eq!(first.status(), 200);
        let nonce = csrf(first).await;
        let wrong = call(
            o,
            "POST",
            "/oauth/authorize",
            &format!("{q}&csrf={nonce}&decision=approve&access_key=WRONG"),
            None,
        );
        assert_eq!(wrong.status(), 401);
        let retry = csrf(wrong).await;
        assert_ne!(retry, nonce);
        let body = format!("{q}&csrf={retry}&decision=approve&access_key=pcabcd1234");
        let result = call(o, "POST", "/oauth/authorize", &body, None);
        assert_eq!(result.status(), 302);
        let location = result.headers()[header::LOCATION].to_str().unwrap();
        assert!(location.starts_with(REDIRECT));
        let params = form(location.split_once('?').unwrap().1.as_bytes()).unwrap();
        assert_eq!(params["state"], "x&y");
        assert_eq!(
            call(o, "POST", "/oauth/authorize", &body, None).status(),
            403
        );
        params["code"].clone()
    }

    #[tokio::test]
    async fn discovery_preserves_proxy_prefix_and_head_is_empty() {
        let dir = tempdir().unwrap();
        let o = OAuth::open(dir.path()).unwrap();
        for path in [
            "/.well-known/oauth-authorization-server/office",
            "/.well-known/openid-configuration",
            "/mcp/.well-known/openid-configuration",
        ] {
            let info = data(call(&o, "GET", path, "", None)).await;
            assert_eq!(info["issuer"], ISSUER);
            assert_eq!(
                info["token_endpoint"],
                "https://proxy.example/office/oauth/token"
            );
        }
        let path = "/.well-known/oauth-protected-resource/office/mcp";
        assert_eq!(
            data(call(&o, "GET", path, "", None)).await["resource"],
            "https://proxy.example/office/mcp"
        );
        let head = call(&o, "HEAD", path, "", None);
        assert_eq!(head.headers()[header::CACHE_CONTROL], "no-store");
        assert!(text(head).await.is_empty());
        assert_eq!(call(&o, "GET", "/oauth/register", "", None).status(), 405);
        assert_eq!(
            call(
                &o,
                "POST",
                "/oauth/token",
                &"a".repeat(BODY_LIMIT + 1),
                None
            )
            .status(),
            413
        );
    }

    #[tokio::test]
    async fn public_pkce_rotation_replay_persistence_and_revocation() {
        let dir = tempdir().unwrap();
        let o = OAuth::open(dir.path()).unwrap();
        let reg = register(&o, "none").await;
        let id = reg["client_id"].as_str().unwrap();
        assert!(reg.get("client_secret").is_none());
        let q = query(id);
        let bad_code = approve(&o, &q).await;
        let bad_request = format!(
            "grant_type=authorization_code&client_id={id}&code={bad_code}&code_verifier={VERIFIER}"
        );
        assert_eq!(
            call(&o, "POST", "/oauth/token", &format!("{bad_request}x"), None).status(),
            400
        );
        assert_eq!(
            call(&o, "POST", "/oauth/token", &bad_request, None).status(),
            400
        );
        let code = approve(&o, &q).await;
        let grant = format!(
            "grant_type=authorization_code&client_id={id}&code={code}&redirect_uri={REDIRECT}&code_verifier={VERIFIER}"
        );
        let pair = data(call(&o, "POST", "/oauth/token", &grant, None)).await;
        assert_eq!(call(&o, "POST", "/oauth/token", &grant, None).status(), 400);
        assert_eq!(pair["expires_in"], ACCESS_SECONDS);
        let access = pair["access_token"].as_str().unwrap();
        let refresh = pair["refresh_token"].as_str().unwrap();
        let disk = fs::read_to_string(&o.path).unwrap();
        for secret in [access, refresh, &code, VERIFIER, "PC-ABCD-1234"] {
            assert!(!disk.contains(secret));
        }
        assert!(disk.contains(&hash(access)));
        assert!(o.list()[0].get("accessHash").is_none());
        drop(o);
        let o = OAuth::open(dir.path()).unwrap();
        assert_eq!(o.bearer(access), Some((id.to_owned(), "<test>".to_owned())));
        let refresh_grant =
            format!("grant_type=refresh_token&client_id={id}&refresh_token={refresh}");
        let rotate = || call(&o, "POST", "/oauth/token", &refresh_grant, None);
        let (a, b) = std::thread::scope(|s| {
            let first = s.spawn(rotate);
            let second = rotate();
            (first.join().unwrap(), second)
        });
        let (ok, replay) = if a.status() == 200 { (a, b) } else { (b, a) };
        assert_eq!(ok.status(), 200);
        assert_eq!(replay.status(), 400);
        assert!(o.bearer(access).is_none());
        let new_pair = data(ok).await;
        let new_access = new_pair["access_token"].as_str().unwrap();
        assert!(o.bearer(new_access).is_some());
        o.revoke(o.list()[0]["id"].as_str()).unwrap();
        assert!(o.bearer(new_access).is_none());
        assert_eq!(o.list(), json!([]));
    }

    #[tokio::test]
    async fn confidential_clients_require_secret_even_on_refresh() {
        let dir = tempdir().unwrap();
        let o = OAuth::open(dir.path()).unwrap();
        let reg = register(&o, "client_secret_basic").await;
        let id = reg["client_id"].as_str().unwrap();
        let secret = reg["client_secret"].as_str().unwrap();
        let q = format!("client_id={id}&redirect_uri={REDIRECT}&state=x%26y");
        let code = approve(&o, &q).await;
        let grant = json!({"grant_type":"authorization_code", "code":code}).to_string();
        let auth = format!("Basic {}", STANDARD.encode(format!("{id}:{secret}")));
        let pair = data(call(&o, "POST", "/oauth/token", &grant, Some(&auth))).await;
        let refresh = pair["refresh_token"].as_str().unwrap();
        let body = format!("grant_type=refresh_token&client_id={id}&refresh_token={refresh}");
        let invalid = call(&o, "POST", "/oauth/token", &body, None);
        assert_eq!(invalid.status(), 401);
        assert!(invalid.headers().contains_key(header::WWW_AUTHENTICATE));
        assert_eq!(
            call(&o, "POST", "/oauth/token", &body, Some(&auth)).status(),
            200
        );
        assert!(!fs::read_to_string(&o.path).unwrap().contains(secret));
        let pending = approve(&o, &q).await;
        o.revoke(None).unwrap();
        assert_eq!(o.list(), json!([]));
        let pending_grant = format!("grant_type=authorization_code&code={pending}");
        assert_eq!(
            call(&o, "POST", "/oauth/token", &pending_grant, Some(&auth)).status(),
            400
        );
    }

    #[tokio::test]
    async fn rejects_unknown_client_open_redirect_and_modified_consent() {
        let dir = tempdir().unwrap();
        let o = OAuth::open(dir.path()).unwrap();
        let reg = register(&o, "none").await;
        let id = reg["client_id"].as_str().unwrap();
        let q = query(id);
        for bad in [
            query("unknown"),
            q.replace(REDIRECT, "https://other.example"),
            q.replace(CHALLENGE, ""),
            q.replace("S256", "plain"),
            format!("{q}&client_id={id}"),
        ] {
            let res = call(&o, "GET", &format!("/oauth/authorize?{bad}"), "", None);
            assert_eq!(res.status(), 400);
            assert!(!res.headers().contains_key(header::LOCATION));
        }
        let nonce = csrf(call(&o, "GET", &format!("/oauth/authorize?{q}"), "", None)).await;
        let body = format!("{q}&csrf={nonce}&decision=approve&access_key=pcabcd1234");
        let result = call(
            &o,
            "POST",
            "/oauth/authorize",
            &body.replace("x%26y", "forged"),
            None,
        );
        assert_eq!(result.status(), 403);
        assert!(!result.headers().contains_key(header::LOCATION));
        let nonce = csrf(call(&o, "GET", &format!("/oauth/authorize?{q}"), "", None)).await;
        let denied = call(
            &o,
            "POST",
            "/oauth/authorize",
            &format!("{q}&csrf={nonce}&decision=deny"),
            None,
        );
        assert_eq!(
            denied.headers()[header::LOCATION],
            "cursor://anysphere.cursor-mcp/oauth/callback?error=access_denied&state=x%26y"
        );
    }

    #[test]
    fn loopback_only_allows_changing_port_and_only_valid_schemes() {
        for rejected in [
            "/path",
            "//other.example",
            "https:///example",
            "https://a@b/",
            "https://ok/#x",
            "http://example/",
            "http://localhost.evil/",
            "http://127.0.0.1@evil.test/",
            "data:text/html,test",
            "file:///path",
            "javascript://a/",
            "https://ok/\r\nx:1",
        ] {
            assert!(redirect_url(rejected).is_none(), "{rejected}");
        }
        let allowed = ["http://127.0.0.1:456/cb?a=1".to_owned()];
        assert!(registered_redirect("http://127.0.0.1:8453/cb?a=1", &allowed).is_some());
        for uri in [
            "http://localhost:456/cb?a=1",
            "http://127.0.0.1:456/cb?a=2",
            "http://127.0.0.1:456/a/../cb?a=1",
        ] {
            assert!(registered_redirect(uri, &allowed).is_none());
        }
    }

    #[test]
    fn reads_v1_with_bom_and_expired_access_can_still_refresh() {
        let dir = tempdir().unwrap();
        let future = now_ms() + 60_000;
        let db = json!({"version":1,
            "clients":[{"clientId":"old","clientName":"Legacy","authorized":true,"redirectUris":[REDIRECT],
                "secretHash":hash("old-secret"),"tokenEndpointAuthMethod":"client_secret_post"}],
            "tokens":[{"id":"one","clientId":"old","clientName":"Legacy","accessHash":hash("legacy-at"),"accessExpiresAt":future},
                {"id":"two","clientId":"old","accessHash":hash("expired"),"accessExpiresAt":1,"refreshHash":hash("legacy-rt"),"refreshExpiresAt":future}]
        });
        fs::write(dir.path().join("oauth.json"), format!("\u{feff}{db}")).unwrap();
        let o = OAuth::open(dir.path()).unwrap();
        assert!(o.bearer("expired").is_none());
        assert!(o.bearer("legacy-at").is_some());
        let req = "grant_type=refresh_token&refresh_token=legacy-rt&client_id=old&client_secret=old-secret";
        assert_eq!(call(&o, "POST", "/oauth/token", req, None).status(), 200);
        drop(o);
        let o = OAuth::open(dir.path()).unwrap();
        assert_eq!(call(&o, "POST", "/oauth/token", req, None).status(), 400);
        o.revoke(None).unwrap();
        assert!(o.bearer("legacy-at").is_none());
    }

    #[test]
    fn rate_limit_and_failed_writes_fail_closed() {
        let dir = tempdir().unwrap();
        let o = OAuth::open(dir.path()).unwrap();
        fs::create_dir(&o.path).unwrap();
        let meta = json!({"redirect_uris":[REDIRECT]}).to_string();
        assert_eq!(
            call(&o, "POST", "/oauth/register", &meta, None).status(),
            500
        );
        assert!(o.state.lock().unwrap().disk.clients.is_empty());
        for _ in 0..12 {
            assert_eq!(
                call(
                    &o,
                    "POST",
                    "/oauth/token",
                    "grant_type=refresh_token&refresh_token=missing",
                    None
                )
                .status(),
                400
            );
        }
        assert_eq!(
            call(&o, "POST", "/oauth/register", &meta, None).status(),
            429
        );
    }
}
