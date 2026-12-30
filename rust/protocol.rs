use super::*;
use std::sync::LazyLock;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

pub static TOOLS: LazyLock<Vec<V>> = LazyLock::new(|| {
    let mut list: Vec<V> =
        serde_json::from_str(include_str!("tools.json")).expect("checked-in MCP contract");
    #[cfg(windows)]
    if let Some(tool) = list.iter_mut().find(|v| v["name"] == "pc_info") {
        tool["inputSchema"]["properties"]["action"]["enum"]
            .as_array_mut()
            .unwrap()
            .push(json!("display_status"));
        tool["inputSchema"]["properties"]["action"]["description"] = json!(
            "Use display_status for read-only console, virtual monitor and last hardware-backed verification status. Default: summary."
        );
    }
    if !cfg!(windows) {
        list.retain(|v| {
            !matches!(
                s(&v["name"]),
                "screen_capture" | "gui_action" | "clipboard" | "window_app"
            )
        });
    }
    if !cfg!(all(windows, target_arch = "x86_64"))
        && let Some(tool) = list.iter_mut().find(|t| t["name"] == "mcp_update")
    {
        tool["description"] = json!(
            "Check PC-MCP stable versions and obtain the official download URL (check), or read local update state (status). Install manually on this platform."
        );
        let props = &mut tool["inputSchema"]["properties"];
        props["action"]["enum"] = json!(["check", "status"]);
        props.as_object_mut().unwrap().remove("confirmation_id");
    }
    list
});
pub fn label(value: &V) -> String {
    s(value)
        .trim()
        .chars()
        .filter(|c| !c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        .take(64)
        .collect()
}
pub fn source(client: &str, connection: &str, transport: &str, ip: &str) -> V {
    json!({"client":client,"version":"","session":&Uuid::new_v4().simple().to_string()[..12],"connection":connection,"transport":transport,"ip":ip})
}
pub fn rpc_err(id: &V, code: i32, message: &str) -> V {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}
pub fn text(data: V) -> V {
    let value = if data.is_string() {
        data
    } else {
        json!(data.to_string())
    };
    json!({"content":[{"type":"text","text":value}],"isError":false})
}
pub async fn tools(app: &App) -> Vec<V> {
    let mut t = TOOLS.clone();
    for item in app.hub.list().await {
        if !t.iter().any(|e| e["name"] == item["name"]) {
            t.push(item)
        }
    }
    t
}
async fn tool(
    app: &App,
    name: &str,
    args: &V,
    source: &V,
    command: Option<&mut remote::Command>,
) -> Result<V> {
    let settings = app.get();
    ensure!(
        settings["enabled"] == true,
        "PC-MCP service is currently paused."
    );
    if matches!(name, "mcp_close" | "mcp_update") {
        return Ok(text(
            remote::control(app, name, args, source, command).await?,
        ));
    }
    #[cfg(all(windows, target_arch = "x86_64"))]
    ensure!(!app.restart.is_cancelled(), "RESTART_PENDING");
    // Never begin a new tool between the idle check and the actual restart.
    let _activity = app
        .remote
        .activity
        .try_read()
        .context("CONTROL_BUSY: service change pending")?;
    match name {
        "fs_transfer" => Ok(text(
            app.transfers.control(args, s(&source["session"])).await?,
        )),
        "pc_info" => {
            #[cfg(windows)]
            if args["action"] == "display_status" {
                return Ok(text(platform::display_report(app).await?));
            }
            let mut data = info::call(args).await?;
            if data.is_object() && (args["action"].is_null() || args["action"] == "summary") {
                data["instance_name"] = settings["instanceName"].clone()
            }
            Ok(text(data))
        }
        "fs_read" | "fs_write" | "fs_edit" | "fs_list" | "fs_search" | "fs_download" | "fs_ops" => {
            files::call(name, args).await
        }
        "shell_exec" | "job_manage" => Ok(text(
            app.jobs
                .call(
                    name,
                    args,
                    source,
                    settings["defaultShellWaitMs"].as_u64().unwrap_or(25000),
                )
                .await?,
        )),
        #[cfg(windows)]
        "screen_capture" | "clipboard" | "window_app" | "gui_action" => {
            platform::desktop(app, name, args, s(&source["session"])).await
        }
        _ => app.hub.call(name, args).await,
    }
}
async fn dispatch(
    app: &App,
    message: &V,
    trace: &mut V,
    command: Option<&mut remote::Command>,
) -> Option<V> {
    let id = &message["id"];
    let params = &message["params"];
    let method = s(&message["method"]);
    if message["jsonrpc"] != "2.0" || method.is_empty() {
        return Some(rpc_err(id, -32600, "Invalid JSON-RPC request"));
    }
    let notify = message.get("id").is_none();
    if trace["transport"] == "stdio" {
        match config::load(&app.dir, false) {
            Ok(next) if next != app.get() => {
                *app.settings.write().unwrap() = next.clone();
                app.hub
                    .configure(if next["enabled"] == true {
                        &next["externalMcps"]
                    } else {
                        &V::Null
                    })
                    .await;
            }
            Ok(_) => {}
            Err(_) => {
                app.settings.write().unwrap()["enabled"] = json!(false);
                app.hub.configure(&V::Null).await;
            }
        }
    }
    if app.get()["enabled"] != true {
        return (!notify).then(|| rpc_err(id, -32000, "PC-MCP service is currently paused."));
    }
    let result = match method {
        "initialize" => {
            let ver = match s(&params["protocolVersion"]) {
                x @ ("2024-11-05" | "2025-03-26" | "2025-06-18") => x,
                _ => "2025-06-18",
            };
            let client = label(&params["clientInfo"]["name"]);
            if !client.is_empty() {
                trace["client"] = json!(client)
            }
            trace["version"] = json!(label(&params["clientInfo"]["version"]));
            let cfg = app.get();
            let host = s(&cfg["instanceName"]);
            let description = s(&cfg["description"]);
            let mut info = json!({"name":host,"title":host,"version":VERSION});
            if !description.is_empty() {
                info["description"] = json!(description);
            }
            // Older clients ignore serverInfo.description and consume instructions only.
            let base = format!(
                "Connected directly to host {host:?} ({PLATFORM}) via PC-MCP (full-machine access). Use only actions the user authorizes. Long commands detach without being killed. Use job_manage with job_id, offset and stderr_offset. Jobs are shared; verify source before input or termination. For guarded file updates pass expected_sha256 from fs_ops(stat) and re-read on FILE_CONFLICT."
            );
            let transfer_hint = if trace["transport"] == "stdio" {
                ""
            } else {
                "For workspace ↔ this host, use fs_transfer (upload to host; download to workspace) in this MCP session. Your local execution environment must move raw bytes via the returned HTTP endpoint, not tool arguments. Check the origin, never follow redirects, disclose tokens, or send credentials to another host. Verify SHA-256 and POST /finish."
            };
            let instructions = [
                description,
                s(&cfg["customInstructions"]),
                &base,
                transfer_hint,
                "Use mcp_close and mcp_update changes only on explicit user request. Never submit a confirmation_id without fresh user approval of that specific restart warning.",
            ]
            .into_iter()
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
            json!({"protocolVersion":ver,"capabilities":{"tools":{"listChanged":false}},"serverInfo":info,"instructions":instructions})
        }
        _ if method.starts_with("notifications/") => return None,
        _ if notify && method != "tools/call" => return None,
        "ping" => json!({}),
        "tools/list" => json!({"tools":tools(app).await}),
        "resources/list" => json!({"resources":[]}),
        "prompts/list" => json!({"prompts":[]}),
        "resources/templates/list" => json!({"resourceTemplates":[]}),
        "tools/call" => {
            let name = s(&params["name"]).trim();
            if name.is_empty() {
                return (!notify).then(|| rpc_err(id, -32602, "Missing tool name"));
            }
            let empty = json!({});
            let args = params
                .get("arguments")
                .filter(|a| a.is_object())
                .unwrap_or(&empty);
            let start = Instant::now();
            let management = matches!(name, "mcp_close" | "mcp_update");
            if management && notify {
                return None;
            }
            if management && !(id.is_string() || id.is_number()) {
                return Some(rpc_err(id, -32600, "Expected a request ID"));
            }
            let mut out = tool(app, name, args, trace, command).await.unwrap_or_else(
                |err| json!({"content":[{"type":"text","text":format!("{err:#}")}],"isError":true}),
            );
            if out["isError"].is_null() && out.is_object() {
                out["isError"] = json!(false)
            }
            let mut id = if management || name == "fs_transfer" {
                String::new()
            } else {
                label(&args["job_id"])
            };
            if matches!(name, "shell_exec" | "fs_transfer")
                && let Ok(v) = serde_json::from_str::<V>(s(&out["content"][0]["text"]))
            {
                id = label(
                    &v[if name == "fs_transfer" {
                        "transfer_id"
                    } else {
                        "job_id"
                    }],
                )
            }
            let mut log = app.audit.lock().unwrap();
            let summary = if management {
                let field = if name == "mcp_close" {
                    "target"
                } else {
                    "action"
                };
                match s(&args[field]) {
                    a @ ("master" | "lan" | "public" | "check" | "download" | "install"
                    | "auto" | "status") => a.to_owned(),
                    _ => String::new(),
                }
            } else if name == "fs_transfer"
                && !matches!(
                    s(&args["action"]),
                    "upload" | "download" | "status" | "list" | "cancel" | "resume"
                )
            {
                String::new()
            } else {
                label(&args["action"])
            };
            log.push_front(json!({"time":now(),"tool":name.chars().take(100).collect::<String>(),"source":trace,"client":trace["client"],"jobId":id,"ok":out["isError"]!=true,"durationMs":start.elapsed().as_millis(),"summary":summary}));
            log.truncate(60);
            out
        }
        _ => return Some(rpc_err(id, -32601, "Method not found")),
    };
    (!notify).then(|| json!({"jsonrpc":"2.0","id":id,"result":result}))
}

pub async fn batch(
    app: &App,
    v: &V,
    trace: &mut V,
    command: Option<&mut remote::Command>,
) -> Option<V> {
    if let Some(items) = v.as_array() {
        if items.is_empty() {
            return Some(rpc_err(&V::Null, -32600, "Empty batch"));
        }
        let mut responses = vec![];
        for item in items {
            if let Some(r) = dispatch(app, item, trace, None).await {
                responses.push(r)
            }
        }
        return (!responses.is_empty()).then_some(V::Array(responses));
    }
    dispatch(app, v, trace, command).await
}

pub async fn stdio(app: &App) -> Result<()> {
    let mut input = BufReader::new(tokio::io::stdin()).lines();
    let mut output = tokio::io::stdout();
    let mut trace = source("local stdio", "local", "stdio", "");
    while let Some(line) = input.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<V>(&line) {
            Err(_) => Some(rpc_err(&V::Null, -32700, "Parse error")),
            Ok(v) => batch(app, &v, &mut trace, None).await,
        };
        if let Some(res) = response {
            let mut bytes = serde_json::to_vec(&res)?;
            bytes.push(b'\n');
            output.write_all(&bytes).await?;
            output.flush().await?
        }
    }
    Ok(())
}
