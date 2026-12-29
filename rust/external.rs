//! Lazy stdio MCP clients. Each configured server owns one multiplexed transport;
//! replacing a spec cancels even an initialization or a call already in progress.
use anyhow::{Context, Result, anyhow, bail, ensure};
use futures_util::future::join_all;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    process::Stdio,
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout, Command},
    sync::{Mutex, mpsc, oneshot},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

static NATIVE: LazyLock<HashSet<String>> = LazyLock::new(|| {
    serde_json::from_str::<Vec<Value>>(include_str!("tools.json"))
        .expect("invalid native tool definitions")
        .iter()
        .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
        .collect()
});

#[derive(Default)]
pub struct Hub {
    clients: Mutex<Vec<Arc<Client>>>,
}

impl Hub {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn configure(&self, items: &Value) {
        let mut clients = self.clients.lock().await;
        let mut removed = std::mem::take(&mut *clients);
        let mut ids = HashSet::new();
        for item in items.as_array().into_iter().flatten() {
            let id = item["id"].as_str().unwrap_or_default().trim();
            if item["enabled"] == false
                || id.is_empty()
                || item["command"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .is_empty()
                || !ids.insert(id)
            {
                continue;
            }
            let client = match removed.iter().position(|c| c.spec == *item) {
                Some(i) => removed.remove(i),
                None => Arc::new(Client {
                    id: id.to_owned(),
                    spec: item.clone(),
                    stop: CancellationToken::new(),
                    ready: Mutex::new(None),
                }),
            };
            clients.push(client);
            if clients.len() == 32 {
                break;
            }
        }
        // Prefer an explicit namespace to an unprefixed alias; ids can contain '__'.
        clients.sort_by_key(|c| std::cmp::Reverse(if c.prefixed() { c.id.len() } else { 0 }));
        for client in &removed {
            client.stop.cancel();
        }
        drop(clients);
        join_all(removed.iter().map(|c| c.shutdown())).await;
    }

    pub async fn list(&self) -> Vec<Value> {
        let clients = self.clients.lock().await.clone();
        let mut seen = NATIVE.clone();
        let mut tools = Vec::new();
        let sessions = join_all(clients.iter().map(|c| c.session())).await;
        for (client, session) in clients.iter().zip(sessions) {
            if let Ok(session) = session
                && !client.stop.is_cancelled()
            {
                for tool in &session.tools {
                    if seen.insert(tool.exposed.clone()) {
                        tools.push(tool.definition.clone());
                    }
                }
            }
        }
        tools
    }

    pub async fn call(&self, name: &str, args: &Value) -> Result<Value> {
        ensure!(!NATIVE.contains(name), "Reserved native tool: {name}");
        let clients = self.clients.lock().await.clone();
        // Never start unrelated clients on a direct route. Discover unprefixed
        // tools concurrently rather than multiplying a timeout by the server count.
        let (prefixed, aliases) = clients.split_at(clients.partition_point(|c| c.prefixed()));
        for client in prefixed {
            if name
                .strip_prefix(&client.id)
                .is_some_and(|s| s.starts_with("__"))
            {
                let session = client.session().await?;
                if let Some(tool) = session.tools.iter().find(|t| t.exposed == name) {
                    return session.call(tool, args).await;
                }
            }
        }
        for session in join_all(aliases.iter().map(|c| c.session()))
            .await
            .into_iter()
            .flatten()
        {
            if let Some(tool) = session.tools.iter().find(|t| t.exposed == name) {
                return session.call(tool, args).await;
            }
        }
        bail!("Unknown tool: {name}")
    }

    pub async fn shutdown(&self) {
        self.configure(&Value::Null).await;
    }
}

struct Client {
    id: String,
    spec: Value,
    stop: CancellationToken,
    ready: Mutex<Option<Arc<Session>>>,
}

struct Session {
    rpc: Rpc,
    tools: Vec<Tool>,
}

impl Session {
    async fn call(&self, tool: &Tool, args: &Value) -> Result<Value> {
        let mut params = json!({"name": tool.original, "arguments": args});
        if args.is_null() {
            params["arguments"] = json!({});
        }
        let result = self.rpc.request("tools/call", params, 55).await?;
        ensure!(
            result["content"].is_array(),
            "Invalid tools/call result from {}",
            self.rpc.id
        );
        Ok(result)
    }
}

struct Tool {
    original: String,
    exposed: String,
    definition: Value,
}

impl Client {
    fn prefixed(&self) -> bool {
        self.spec["prefix"] != false
    }

    fn tool(&self, raw: &Value) -> Option<Tool> {
        let name = raw["name"].as_str().filter(|n| !n.trim().is_empty())?;
        let exposed = if self.prefixed() {
            format!("{}__{name}", self.id)
        } else {
            name.to_owned()
        };
        if NATIVE.contains(&exposed) {
            return None;
        }
        let description = raw["description"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(name);
        let definition = json!({
            "name": exposed,
            "description": format!("[External MCP: {}] {description}", self.id),
            "inputSchema": schema::sanitize(&raw["inputSchema"]),
        });
        Some(Tool {
            original: name.to_owned(),
            exposed,
            definition,
        })
    }

    async fn session(&self) -> Result<Arc<Session>> {
        let mut ready = self.ready.lock().await;
        ensure!(
            !self.stop.is_cancelled(),
            "External MCP {} disposed",
            self.id
        );
        if let Some(session) = ready.as_ref()
            && !session.rpc.tx.is_closed()
        {
            return Ok(session.clone());
        }
        *ready = None;
        let rpc =
            Rpc::start(self).with_context(|| format!("Cannot start external MCP {}", self.id))?;
        let tools = match self.initialize(&rpc).await {
            Ok(tools) => tools,
            Err(error) => {
                rpc.close().await;
                return Err(error);
            }
        };
        let session = Arc::new(Session { rpc, tools });
        *ready = Some(session.clone());
        Ok(session)
    }

    async fn initialize(&self, rpc: &Rpc) -> Result<Vec<Tool>> {
        rpc.request(
            "initialize",
            json!({
                "protocolVersion":"2025-06-18", "capabilities":{},
                "clientInfo":{"name":"pc-mcp-hub", "version": env!("CARGO_PKG_VERSION")}
            }),
            35,
        )
        .await?;
        rpc.request("notifications/initialized", json!({}), 5)
            .await?;
        let mut tools = Vec::new();
        let mut params = json!({});
        let mut cursors = HashSet::new();
        timeout(Duration::from_secs(25), async {
            loop {
                let page = rpc.request("tools/list", params, 25).await?;
                let entries = page["tools"]
                    .as_array()
                    .context("Invalid external MCP tools/list result")?;
                tools.extend(entries.iter().filter_map(|t| self.tool(t)));
                let Some(cursor) = page["nextCursor"].as_str().filter(|s| !s.is_empty()) else {
                    break;
                };
                ensure!(
                    cursors.len() < 128 && cursors.insert(cursor.to_owned()),
                    "Invalid external MCP pagination"
                );
                params = json!({"cursor": cursor});
            }
            Ok(tools)
        })
        .await
        .context("External MCP tools/list timed out")?
    }

    async fn shutdown(&self) {
        if let Some(session) = self.ready.lock().await.take() {
            session.rpc.close().await;
        }
    }
}

fn command(spec: &Value) -> Result<Command> {
    let program = spec["command"]
        .as_str()
        .context("Missing external MCP command")?
        .trim();
    #[cfg(windows)]
    let program = windows_program(program, &spec["env"]);
    let mut cmd = Command::new(program);
    for arg in spec["args"].as_array().into_iter().flatten() {
        cmd.arg(
            arg.as_str()
                .context("Expected string external MCP argument")?,
        );
    }
    for (k, v) in spec["env"].as_object().into_iter().flatten() {
        cmd.env(
            k,
            v.as_str()
                .context("Expected string external MCP environment value")?,
        );
    }
    // Never combine diagnostics with the host's stdio protocol or leave stderr undrained.
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    Ok(cmd)
}

#[cfg(windows)]
fn windows_program(program: &str, env: &Value) -> std::path::PathBuf {
    use std::{env, path::PathBuf};
    let path = PathBuf::from(program);
    if path.extension().is_some() {
        return path;
    }
    // Resolve extensionless launchers such as `npx`. Rust's Command performs
    // cmd/bat quoting; never interpolate tool arguments into a shell command.
    let search = env
        .as_object()
        .into_iter()
        .flatten()
        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        .and_then(|(_, v)| v.as_str())
        .map(std::ffi::OsString::from)
        .or_else(|| env::var_os("PATH"))
        .unwrap_or_default();
    let dirs = if path.components().count() > 1 {
        vec![PathBuf::new()]
    } else {
        env::split_paths(&search).collect()
    };
    for dir in dirs {
        for ext in ["exe", "cmd", "bat"] {
            let candidate = dir.join(&path).with_extension(ext);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    path
}

struct Request {
    method: &'static str,
    params: Value,
    reply: oneshot::Sender<Result<Value>>,
}

struct Rpc {
    id: String,
    tx: mpsc::Sender<Request>,
    stop: CancellationToken,
    done: CancellationToken,
}

impl Rpc {
    fn start(client: &Client) -> Result<Self> {
        let (mut child, tree) = crate::jobs::spawn_tree(command(&client.spec)?)?;
        let input = child.stdin.take().context("Missing external MCP stdin")?;
        let output = child.stdout.take().context("Missing external MCP stdout")?;
        let (tx, rx) = mpsc::channel(64);
        let rpc = Self {
            id: client.id.clone(),
            tx,
            stop: client.stop.child_token(),
            done: CancellationToken::new(),
        };
        let stop = rpc.stop.clone();
        let done = rpc.done.clone().drop_guard();
        tokio::spawn(async move {
            let _done = done;
            tokio::select! {
                biased;
                _ = stop.cancelled() => (),
                _ = serve(input, output, rx) => (),
                _ = child.wait() => (),
            }
            drop(tree);
            let _ = child.kill().await;
        });
        Ok(rpc)
    }

    async fn request(&self, method: &'static str, params: Value, seconds: u64) -> Result<Value> {
        let (reply, rx) = oneshot::channel();
        let stopped = || anyhow!("External MCP {} stopped during {method}", self.id);
        let request = async {
            self.tx
                .send(Request {
                    method,
                    params,
                    reply,
                })
                .await
                .map_err(|_| stopped())?;
            rx.await.map_err(|_| stopped())?
        };
        tokio::select! {
            biased;
            _ = self.stop.cancelled() => Err(stopped()),
            result = timeout(Duration::from_secs(seconds), request) => result.with_context(|| format!("External MCP {} {method} timed out", self.id))?,
        }
    }

    async fn close(&self) {
        self.stop.cancel();
        self.done.cancelled().await;
    }
}

impl Drop for Rpc {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

async fn send(input: &mut ChildStdin, message: Value) -> Result<()> {
    let mut line = serde_json::to_vec(&message)?;
    line.push(b'\n');
    timeout(Duration::from_secs(10), input.write_all(&line)).await??;
    Ok(())
}

async fn serve(
    mut input: ChildStdin,
    output: ChildStdout,
    mut rx: mpsc::Receiver<Request>,
) -> Result<()> {
    const MAX_LINE: usize = 64 * 1024 * 1024;
    let mut reader = BufReader::new(output);
    let mut line = Vec::new();
    let mut seq = 0u64;
    let mut pending: HashMap<u64, oneshot::Sender<Result<Value>>> = HashMap::new();
    loop {
        // read_until is cancellation-safe; partial data stays in line across select iterations.
        let mut limited = (&mut reader).take((MAX_LINE + 1 - line.len()) as u64);
        tokio::select! {
            request = rx.recv() => {
                let Some(Request {method, params, reply}) = request else { break; };
                pending.retain(|_, sender| !sender.is_closed());
                if reply.is_closed() { continue; }
                let mut message = json!({"jsonrpc":"2.0", "method":method, "params":params});
                if method.starts_with("notifications/") {
                    send(&mut input, message).await?;
                    let _ = reply.send(Ok(Value::Null));
                } else {
                    seq += 1;
                    message["id"] = json!(seq);
                    send(&mut input, message).await?;
                    pending.insert(seq, reply);
                }
            }
            read = limited.read_until(b'\n', &mut line) => {
                if read? == 0 { break; }
                ensure!(line.len() <= MAX_LINE, "External MCP frame too large");
                let message = serde_json::from_slice::<Value>(&line);
                line.clear();
                let Ok(message) = message else { continue; };
                let Some(id) = message.get("id") else { continue; };
                if let Some(method) = message["method"].as_str() {
                    // A server request may use the same id as an outstanding client request.
                    let response = if method == "ping" { json!({"jsonrpc":"2.0", "id":id, "result":{}}) }
                        else { json!({"jsonrpc":"2.0", "id":id, "error":{"code":-32601,"message":"Method not found"}}) };
                    send(&mut input, response).await?;
                } else if let Some(reply) = id.as_u64().and_then(|id| pending.remove(&id)) {
                    let result = if !message["error"].is_null() {
                        Err(anyhow!("{}", message["error"]["message"].as_str().unwrap_or("External MCP RPC failed")))
                    } else {
                        message.get("result").cloned().context("Invalid external MCP response")
                    };
                    let _ = reply.send(result);
                }
            }
        }
    }
    Ok(())
}

// Convert the common JSON Schema dialects to the portable subset advertised by
// the hub. Resolve only document-local refs, with both cycle and expansion limits.
mod schema {
    use super::*;
    type Node = Map<String, Value>;

    pub(super) fn sanitize(raw: &Value) -> Value {
        let empty = json!({"type":"object", "properties":{}});
        if !raw.is_object() {
            return empty;
        }
        let root = if raw["type"] == "object"
            || raw["properties"].is_object()
            || raw["$ref"].is_string()
            || ["allOf", "anyOf", "oneOf"]
                .iter()
                .any(|key| raw[*key].is_array())
        {
            raw.clone()
        } else {
            json!({"type":"object", "properties":raw})
        };
        let mut cleaned = Cleaner {
            root: raw,
            seen: HashSet::new(),
            remaining: 8192,
        }
        .clean(root, 0);
        let mut result = empty;
        for key in ["properties", "required"] {
            if let Some(value) = cleaned.remove(key) {
                result[key] = value;
            }
        }
        result
    }

    fn merge(mut base: Node, mut extra: Node, union: bool) -> Node {
        if let (Some(Value::Object(old)), Some(Value::Object(new))) =
            (base.get_mut("properties"), extra.get_mut("properties"))
        {
            old.append(new);
            extra.remove("properties");
        }
        let mut required = requirements(base.remove("required"));
        let additional = requirements(extra.remove("required"));
        if union {
            required.retain(|k| additional.contains(k));
        } else {
            for k in additional {
                if !required.contains(&k) {
                    required.push(k);
                }
            }
        }
        if !required.is_empty() {
            base.insert("required".into(), Value::Array(required));
        }
        base.append(&mut extra);
        base
    }

    fn requirements(value: Option<Value>) -> Vec<Value> {
        match value {
            Some(Value::Array(mut values)) => {
                values.retain(Value::is_string);
                values
            }
            _ => Vec::new(),
        }
    }

    fn primitive(value: &Value) -> &'static str {
        match value {
            Value::Bool(_) => "boolean",
            Value::Number(n) if n.is_i64() || n.is_u64() => "integer",
            Value::Number(_) => "number",
            _ => "string",
        }
    }

    fn normalize_enum(node: &mut Node) {
        let constant = node.remove("const");
        let mut values = match (node.remove("enum"), constant) {
            (Some(Value::Array(values)), _) => values,
            (_, Some(value)) => vec![value],
            _ => return,
        };
        values.retain(|v| !v.is_null());
        let Some(first) = values.first() else {
            return;
        };
        let kind = primitive(first);
        if values.iter().all(|v| primitive(v) == kind) {
            node.entry("type").or_insert(json!(kind));
        } else {
            for v in &mut values {
                if !v.is_string() {
                    *v = Value::String(v.to_string());
                }
            }
            node.insert("type".into(), json!("string"));
        }
        node.insert("enum".into(), Value::Array(values));
    }

    struct Cleaner<'a> {
        root: &'a Value,
        seen: HashSet<String>,
        remaining: usize,
    }

    impl Cleaner<'_> {
        fn resolve(&self, reference: &str) -> Option<&Value> {
            let pointer = reference.strip_prefix('#')?;
            self.root
                .pointer(pointer)
                .or_else(|| {
                    let key = pointer
                        .strip_prefix("/$defs/")
                        .or_else(|| pointer.strip_prefix("/definitions/"))?;
                    self.root
                        .pointer(&format!("/definitions/{key}"))
                        .or_else(|| self.root.pointer(&format!("/$defs/{key}")))
                })
                .filter(|value| value.is_object())
        }

        fn branches(&mut self, branches: Vec<Value>, depth: usize) -> Node {
            let mut merged: Option<Node> = None;
            let mut types = HashSet::new();
            let mut enums = Some(Vec::new());
            for branch in branches
                .into_iter()
                .filter(|v| v.is_object() && v["type"] != "null")
            {
                if self.remaining == 0 {
                    break;
                }
                let next = self.clean(branch, depth + 1);
                if let Some(kind) = next.get("type").and_then(Value::as_str) {
                    types.insert(kind.to_owned());
                }
                if let (Some(values), Some(Value::Array(options))) = (&mut enums, next.get("enum"))
                {
                    for v in options {
                        if !values.contains(v) {
                            values.push(v.clone());
                        }
                    }
                } else {
                    enums = None;
                }
                merged = Some(match merged {
                    None => next,
                    Some(previous) => merge(previous, next, true),
                });
            }
            let mut result = merged.unwrap_or_default();
            if types.len() > 1 && (types.contains("array") || types.contains("object")) {
                for k in ["properties", "required", "items"] {
                    result.remove(k);
                }
                result.insert("type".into(), json!("string"));
            }
            if let Some(values) = enums.filter(|v| !v.is_empty()) {
                result.insert("enum".into(), Value::Array(values));
            }
            result
        }

        fn clean(&mut self, raw: Value, depth: usize) -> Node {
            let empty = || {
                Node::from_iter([
                    ("type".to_owned(), json!("object")),
                    ("properties".to_owned(), json!({})),
                ])
            };
            let Value::Object(mut node) = raw else {
                return empty();
            };
            if depth > 10 || self.remaining == 0 {
                return empty();
            }
            self.remaining -= 1;
            for key in [
                "$schema",
                "$id",
                "$comment",
                "$defs",
                "definitions",
                "examples",
                "additionalProperties",
                "unevaluatedProperties",
                "patternProperties",
                "prefixItems",
                "not",
                "if",
                "then",
                "else",
                "dependentRequired",
                "dependentSchemas",
            ] {
                node.remove(key);
            }
            // Clean only the original children before merging already-clean branches.
            let mut required = requirements(node.remove("required"));
            if let Some(Value::Object(raw_props)) = node.remove("properties") {
                let mut props = Node::new();
                for (key, mut value) in raw_props {
                    if self.remaining == 0 {
                        break;
                    }
                    let Some(prop) = value.as_object_mut() else {
                        continue;
                    };
                    if prop.get("required").is_some_and(Value::is_boolean)
                        && prop.remove("required") == Some(Value::Bool(true))
                    {
                        required.push(json!(key));
                    }
                    props.insert(key, Value::Object(self.clean(value, depth + 1)));
                }
                node.insert("properties".into(), Value::Object(props));
            }
            if !required.is_empty() {
                node.insert("required".into(), Value::Array(required));
            }
            let items = match node.remove("items") {
                Some(Value::Array(items)) => items.into_iter().find(Value::is_object),
                other => other.filter(Value::is_object),
            };
            if let Some(items) = items {
                node.insert("items".into(), Value::Object(self.clean(items, depth + 1)));
            }
            if let Some(Value::String(reference)) = node.remove("$ref") {
                if self.seen.insert(reference.clone()) {
                    let target = self.resolve(&reference).cloned().unwrap_or_default();
                    node = merge(self.clean(target, depth + 1), node, false);
                    self.seen.remove(&reference);
                } else {
                    node = merge(empty(), node, false);
                }
            }
            if let Some(Value::Array(parts)) = node.remove("allOf") {
                for part in parts.into_iter().filter(Value::is_object) {
                    if self.remaining == 0 {
                        break;
                    }
                    node = merge(node, self.clean(part, depth + 1), false);
                }
            }
            for key in ["anyOf", "oneOf"] {
                if let Some(Value::Array(parts)) = node.remove(key) {
                    node = merge(self.branches(parts, depth), node, false);
                }
            }
            if let Some(kind) = node.get_mut("type") {
                if let Value::Array(kinds) = kind {
                    *kind = kinds
                        .iter()
                        .find(|v| v.is_string() && *v != "null")
                        .cloned()
                        .unwrap_or(json!("string"));
                }
                if matches!(kind.as_str(), Some("json" | "null") | None) {
                    *kind = json!("string");
                }
            }
            normalize_enum(&mut node);
            let kind = node.get("type").and_then(Value::as_str);
            if kind == Some("array") {
                node.entry("items")
                    .or_insert_with(|| json!({"type":"string"}));
                node.remove("properties");
                node.remove("required");
            } else if kind == Some("object") || node.contains_key("properties") {
                node.insert("type".into(), json!("object"));
                node.remove("items");
                let mut req = requirements(node.remove("required"));
                let props = node.entry("properties").or_insert_with(|| json!({}));
                let mut seen = HashSet::new();
                req.retain(|k| {
                    k.as_str()
                        .is_some_and(|s| props.get(s).is_some() && seen.insert(s.to_owned()))
                });
                if !req.is_empty() {
                    node.insert("required".into(), Value::Array(req));
                }
            } else {
                node.entry("type").or_insert(json!("string"));
                node.remove("items");
                node.remove("required");
            }
            if let Some(Value::String(text)) = node.get_mut("description")
                && text.chars().count() > 600
            {
                *text = text.chars().take(597).collect::<String>() + "...";
            }
            node
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_schema_preserves_nested_fields_and_bounds_recursive_refs() {
        let cleaned = schema::sanitize(&json!({
            "$defs":{"Node":{"type":"object","properties":{"child":{"$ref":"#/$defs/Node"},"x":{"type":"integer"}},"required":["x"]}},
            "properties":{
                "tree":{"$ref":"#/$defs/Node"},"tags":{"type":"array"},
                "opt":{"anyOf":[{"type":"string"},{"type":"null"}]},
                "payload":{"oneOf":[
                    {"type":"object","properties":{"kind":{"const":"a"},"a":{"type":"string"}},"required":["kind","a"]},
                    {"type":"object","properties":{"kind":{"const":"b"},"b":{"type":"integer"}},"required":["kind","b"]}
                ]}
            },"required":["payload","missing"]
        }));
        let props = &cleaned["properties"];
        assert_eq!(cleaned["required"], json!(["payload"]));
        assert_eq!(
            props["tree"]["properties"]["child"],
            json!({"type":"object","properties":{}})
        );
        assert_eq!(props["tree"]["required"], json!(["x"]));
        assert_eq!(props["tags"]["items"], json!({"type":"string"}));
        assert_eq!(props["opt"]["type"], "string");
        assert_eq!(props["payload"]["required"], json!(["kind"]));
        assert_eq!(props["payload"]["properties"]["b"]["type"], "integer");
        assert!(!cleaned.to_string().contains("$ref"));
    }

    #[test]
    fn shorthand_schema_and_mixed_enum() {
        let cleaned = schema::sanitize(
            &json!({"flag":{"required":true,"enum":[true,"auto",null]},"nested":{"type":["null","array"],"items":[{"const":3}]}}),
        );
        assert_eq!(cleaned["required"], json!(["flag"]));
        assert_eq!(
            cleaned["properties"]["flag"]["enum"],
            json!(["true", "auto"])
        );
        assert_eq!(
            cleaned["properties"]["nested"]["items"],
            json!({"type":"integer","enum":[3]})
        );
    }

    // Reinvoke only this isolated fixture in the Rust test binary, never a user's
    // configured executable. No shell, network or persistent settings are used.
    #[test]
    #[ignore = "child stdio fixture for hub_roundtrip"]
    fn stdio_fixture() {
        use std::io::{BufRead, Write};
        let Ok(label) = std::env::var("PC_MCP_TEST_STDIO_LABEL") else {
            return;
        };
        let mut output = std::io::stdout().lock();
        writeln!(output, "\nfixture startup log").unwrap();
        let mut initialized = false;
        let mut first = None;
        for line in std::io::stdin().lock().lines() {
            let msg: Value = serde_json::from_str(&line.unwrap()).unwrap();
            let result = match msg["method"].as_str().unwrap() {
                "initialize" => json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}),
                "notifications/initialized" => {
                    assert!(msg.get("id").is_none());
                    initialized = true;
                    continue;
                }
                "tools/list" => {
                    assert!(initialized);
                    if msg["params"]["cursor"] == "more" {
                        json!({"tools":[{"name":"echo","inputSchema":{"msg":{"type":"string"}}}]})
                    } else {
                        json!({"tools":[{"name":"pc_info"}], "nextCursor":"more"})
                    }
                }
                "tools/call" => {
                    assert_eq!(msg["params"]["name"], "echo");
                    let args = &msg["params"]["arguments"];
                    if args["wait"] == true {
                        continue;
                    }
                    json!({"content":[{"type":"text","text":args["msg"]}], "isError":false,
                        "structuredContent":{"pid":std::process::id(), "label":label}})
                }
                _ => panic!("unexpected request"),
            };
            let reply = json!({"jsonrpc":"2.0", "id":msg["id"], "result":result});
            if msg["params"]["arguments"]["reverse"] == true && first.is_none() {
                first = Some(reply);
                continue;
            }
            writeln!(output, "{reply}").unwrap();
            if let Some(delayed) = first.take() {
                writeln!(output, "{delayed}").unwrap();
            }
            output.flush().unwrap();
        }
    }

    fn fixture(id: &str, prefix: bool, label: &str) -> Value {
        json!({"id": id, "prefix":prefix, "command":std::env::current_exe().unwrap(),
            "args":["--ignored", "--exact", "external::tests::stdio_fixture", "--nocapture", "--test-threads=1"],
            "env":{"PC_MCP_TEST_STDIO_LABEL":label}})
    }

    #[tokio::test]
    async fn hub_roundtrip() -> Result<()> {
        timeout(Duration::from_secs(15), async {
            let hub = Hub::new();
            let plain = fixture("plain", false, "plain");
            let prefixed = fixture("a__b", true, "v1");
            hub.configure(&json!([plain, prefixed])).await;
            let tools = hub.list().await;
            assert_eq!(tools.len(), 3);
            assert_eq!(tools.iter().filter(|t| t["name"] == "echo").count(), 1);
            assert!(tools.iter().all(|t| t["name"] != "pc_info"));
            assert!(hub.call("pc_info", &Value::Null).await.is_err());
            let a = json!({"msg":"甲", "reverse":true});
            let b = json!({"msg":"乙", "reverse":true});
            let (left, right) =
                tokio::join!(hub.call("a__b__echo", &a), hub.call("a__b__echo", &b));
            assert_eq!(left?["content"][0]["text"], "甲");
            assert_eq!(right?["content"][0]["text"], "乙");
            let old = hub.call("echo", &json!({"msg":"stable"})).await?;
            let changed = fixture("a__b", true, "v2");
            let waiting = json!({"wait":true});
            let updated = json!([plain, changed]);
            let (cancelled, ()) = tokio::join!(biased;
                hub.call("a__b__echo", &waiting),
                hub.configure(&updated)
            );
            assert!(cancelled.is_err());
            let new = hub.call("a__b__echo", &json!({"msg":"new"})).await?;
            assert_eq!(new["structuredContent"]["label"], "v2");
            assert_eq!(old, hub.call("echo", &json!({"msg":"stable"})).await?);
            hub.shutdown().await;
            assert!(hub.list().await.is_empty());
            assert!(hub.call("echo", &Value::Null).await.is_err());
            Ok(())
        })
        .await?
    }
}
