use super::*;

pub struct App {
    pub dir: PathBuf,
    pub settings: RwLock<V>,
    pub oauth: oauth::OAuth,
    pub jobs: jobs::Jobs,
    pub transfers: transfer::Transfers,
    pub remote: remote::Controls,
    #[cfg(all(windows, target_arch = "x86_64"))]
    pub restart: CancellationToken,
    pub hub: external::Hub,
    pub tunnels: tunnels::Tunnels,
    pub audit: Mutex<VecDeque<V>>,
    pub network: RwLock<V>,
    pub denial: Mutex<V>,
    pub stop: CancellationToken,
    pub refresh: tokio::sync::Notify,
    pub auth_epoch: AtomicU64,
    pub clients: server::Clients,
    pub dirty: AtomicU64,
    pub applied: tokio::sync::watch::Sender<u64>,
    pub actions: AsyncMutex<()>,
    pub revision: AtomicU64,
    #[cfg(windows)]
    pub desktop: AsyncMutex<platform::DesktopHistory>,
    #[cfg(windows)]
    pub display: AsyncMutex<platform::Display>,
    #[cfg(windows)]
    pub display_wake: tokio::sync::Notify,
}

impl App {
    pub fn open(dir: PathBuf, cfg: V) -> Result<Arc<Self>> {
        Ok(Arc::new(Self {
            settings: RwLock::new(cfg),
            oauth: oauth::OAuth::open(&dir)?,
            jobs: jobs::Jobs::new(),
            transfers: transfer::Transfers::default(),
            remote: remote::Controls::default(),
            #[cfg(all(windows, target_arch = "x86_64"))]
            restart: CancellationToken::new(),
            hub: external::Hub::new(),
            tunnels: tunnels::Tunnels::new(&dir),
            audit: Mutex::default(),
            network: RwLock::new(json!({})),
            denial: Mutex::new(V::Null),
            stop: CancellationToken::new(),
            refresh: tokio::sync::Notify::new(),
            auth_epoch: AtomicU64::new(0),
            clients: Default::default(),
            actions: AsyncMutex::default(),
            revision: AtomicU64::new(0),
            dirty: AtomicU64::new(1),
            applied: tokio::sync::watch::channel(0).0,
            dir,
            #[cfg(windows)]
            desktop: AsyncMutex::default(),
            #[cfg(windows)]
            display: AsyncMutex::default(),
            #[cfg(windows)]
            display_wake: tokio::sync::Notify::new(),
        }))
    }
    pub fn get(&self) -> V {
        self.settings.read().unwrap().clone()
    }
    pub fn origin(&self, cfg: &V) -> String {
        if cfg["enabled"] != true {
            return String::new();
        }
        if cfg["tunnelMode"] == "custom" {
            return if self.network.read().unwrap()["proxy"] == true {
                s(&cfg["customPublicUrl"]).to_owned()
            } else {
                String::new()
            };
        }
        self.tunnels.route_origin(s(&cfg["tunnelMode"]))
    }
    pub async fn snapshot(&self) -> V {
        // Discover tools before taking the status snapshot, not between
        // choosing a public address and rendering its connection state.
        let discover = {
            let cfg = self.settings.read().unwrap();
            cfg["enabled"] == true
                && cfg["externalMcps"]
                    .as_array()
                    .is_some_and(|v| !v.is_empty())
                && self.network.read().unwrap()["listening"] == true
        };
        let tools = if discover {
            tokio::time::timeout(Duration::from_millis(800), protocol::tools(self))
                .await
                .unwrap_or_else(|_| protocol::TOOLS.clone())
        } else {
            protocol::TOOLS.clone()
        };
        let c = self.get();
        let net = self.network.read().unwrap().clone();
        let running = net["listening"] == true && c["enabled"] == true;
        let ep = s(&c["endpointPath"]);
        let port = &c["port"];
        let local = format!("http://127.0.0.1:{port}{ep}");
        let lan = if running && net["lan"] == true {
            format!("http://{}:{port}{ep}", s(&c["lanBinding"]["address"]))
        } else {
            String::new()
        };
        let proxy = if running && net["proxy"] == true {
            format!("http://127.0.0.1:{}", c["proxyPort"])
        } else {
            String::new()
        };
        let tunnel = self.tunnels.snapshot();
        let origin = s(&tunnel["dynamicUrl"]);
        let public = if running
            && !origin.is_empty()
            && tunnel["mode"] == c["tunnelMode"]
            && tunnel["status"] == "running"
            && tunnel["readiness"]["endpoint"] == ep
            && (c["tunnelMode"] != "custom" || !proxy.is_empty() && c["customPublicUrl"] == origin)
            && (c["tunnelMode"] != "named" || c["publicUrl"] == origin)
        {
            format!("{origin}{ep}")
        } else {
            String::new()
        };
        let direct = |url: &str| {
            if url.is_empty() || c["allowQueryKey"] != true {
                url.to_string()
            } else {
                format!(
                    "{url}?{}",
                    url::form_urlencoded::Serializer::new(String::new())
                        .append_pair("key", s(&c["accessKey"]))
                        .finish()
                )
            }
        };
        let endpoints: Vec<_> = [
            ("local", "本机", if running { local.as_str() } else { "" }),
            ("lan", "局域网", &lan),
            ("public", "公网", &public),
        ]
        .iter()
        .map(|(id, label, url)| json!({"id":id,"label":label,"url":url,"directUrl":direct(url)}))
        .collect();
        let snippet = json!({"mcpServers":{"pc-mcp":{"command":std::env::current_exe().unwrap_or_default(),"args":["--stdio"]}}});
        json!({"appVersion":VERSION,"running":running,"listening":net["listening"],"serverError":net["serverError"],"actualPort":port,"localUrl":local,"httpEndpoints":endpoints,"lanInterfaces":net["lanInterfaces"],"lanUrl":lan,"lanError":net["lanError"],"lanDenial":self.denial.lock().unwrap().clone(),"localKeyUrl":direct(&local),"publicMcpUrl":public,"proxyOrigin":proxy,"proxyError":net["proxyError"],"directKeyUrl":direct(&public),"connectUrl":direct(if c["tunnelMode"]=="none"{&local}else{&public}),"settings":c,"tunnel":tunnel,"tokens":self.oauth.list(),"auditLog":self.audit.lock().unwrap().iter().take(20).cloned().collect::<Vec<_>>(),"genericJsonSnippet":serde_json::to_string_pretty(&snippet).unwrap_or_default(),"toolCount":tools.len(),"toolNames":tools.iter().map(|x|&x["name"]).collect::<Vec<_>>()})
    }

    pub(crate) async fn save(
        &self,
        patch: &V,
        force: bool,
        expected: Option<u64>,
        native: bool,
    ) -> Result<()> {
        let _guard = self.actions.lock().await;
        #[cfg(all(windows, target_arch = "x86_64"))]
        ensure!(!self.restart.is_cancelled(), "Update restart pending");
        if let Some(ver) = expected {
            ensure!(
                self.revision.load(Ordering::SeqCst) == ver,
                "配置已更改，未应用过期的绑定结果"
            )
        }
        let old = self.get();
        let next = config::patch(&old, patch)?;
        if old["autoStart"] != next["autoStart"] {
            ensure!(native, "请从 Windows 托盘设置开机启动");
            platform::autostart(next["autoStart"] == true)?;
        }
        if let Err(e) = atomic_json(&self.dir.join("settings.json"), &next) {
            if old["autoStart"] != next["autoStart"] {
                let _ = platform::autostart(old["autoStart"] == true);
            }
            return Err(e);
        }
        *self.settings.write().unwrap() = next.clone();
        // Profile edits only affect the next handshake; leave live jobs and tunnels alone.
        if !force
            && patch.as_object().is_some_and(|p| {
                !p.is_empty()
                    && p.keys().all(|k| {
                        matches!(
                            k.as_str(),
                            "instanceName" | "description" | "customInstructions"
                        )
                    })
            })
        {
            return Ok(());
        }
        if old["accessKey"] != next["accessKey"]
            || old["enabled"] != next["enabled"]
            || old["endpointPath"] != next["endpointPath"]
            || old["allowQueryKey"] != next["allowQueryKey"]
        {
            self.auth_epoch.fetch_add(1, Ordering::SeqCst);
            self.clients.reset(old["accessKey"] != next["accessKey"]);
        }
        if [
            "enabled",
            "accessKey",
            "endpointPath",
            "allowQueryKey",
            "port",
            "bindHost",
            "lanBinding",
            "proxyPort",
            "tunnelMode",
            "customPublicUrl",
            "publicUrl",
            "tunnelToken",
            "tunnelName",
            "ngrokAuthToken",
            "ngrokDomain",
        ]
        .iter()
        .any(|k| old[*k] != next[*k])
        {
            self.transfers.reset();
        }
        if old["lanBinding"] != next["lanBinding"] {
            *self.denial.lock().unwrap() = V::Null;
        }
        if old["externalMcps"] != next["externalMcps"] || old["enabled"] != next["enabled"] {
            self.hub
                .configure(if next["enabled"] == true {
                    &next["externalMcps"]
                } else {
                    &V::Null
                })
                .await;
        }
        #[cfg(windows)]
        if old["enabled"] != next["enabled"] && next["enabled"] != true {
            self.display_wake.notify_one();
        }
        self.revision.fetch_add(1, Ordering::SeqCst);
        let mut ack = self.applied.subscribe();
        let seq = self.dirty.fetch_add(1, Ordering::SeqCst) + 1;
        self.refresh.notify_one();
        tokio::time::timeout(Duration::from_secs(5), ack.wait_for(|x| *x >= seq))
            .await
            .context("网络配置应用超时")??;
        if self.network.read().unwrap()["listening"] == true {
            self.tunnels.sync(&next, force).await?
        } else {
            self.tunnels.sync(&json!({"enabled":false}), false).await?
        }
        Ok(())
    }
    pub async fn action(&self, p: &V, native: bool) -> Result<V> {
        let action = s(&p["action"]);
        let mut extra = json!({});
        match action {
            "status" => {}
            "check_update" => {
                let mut c = update::check().await?;
                if !native {
                    c["canInstall"] = json!(false);
                    c.as_object_mut().unwrap().remove("portable");
                }
                #[cfg(all(windows, target_arch = "x86_64"))]
                if native && c["canInstall"] == true {
                    c["downloaded"] = json!(update::cached(&self.dir, &c));
                }
                return Ok(c);
            }
            "save_settings" => {
                self.save(
                    &p["settings"],
                    p["forceTunnelRestart"] == true,
                    None,
                    native,
                )
                .await?
            }
            "toggle_enabled" => {
                let enabled = p["enabled"]
                    .as_bool()
                    .unwrap_or_else(|| self.get()["enabled"] != true);
                self.save(&json!({"enabled":enabled}), false, None, native)
                    .await?
            }
            "regenerate_key" => {
                self.save(&json!({"accessKey":config::key()}), false, None, native)
                    .await?
            }
            "revoke_all_tokens" | "revoke_token" => {
                self.oauth.revoke(if action == "revoke_token" {
                    Some(s(&p["tokenId"]))
                } else {
                    None
                })?;
                self.auth_epoch.fetch_add(1, Ordering::SeqCst);
                self.transfers.reset();
                self.clients.reset(false)
            }
            "tunnel_reconnect" => {
                let _guard = self.actions.lock().await;
                self.revision.fetch_add(1, Ordering::SeqCst);
                let c = self.get();
                ensure!(
                    self.network.read().unwrap()["listening"] == true,
                    "主服务未就绪"
                );
                self.tunnels.sync(&c, true).await?
            }
            "tunnel_install" | "ngrok_install" | "tunnel_login" | "tunnel_setup_named" => {
                let rev = self.revision.fetch_add(1, Ordering::SeqCst) + 1;
                extra = self.tunnels.action(action, p, &self.get()).await?;
                if action == "tunnel_setup_named" {
                    let t = &extra["createdTunnel"];
                    let mut patch = json!({"tunnelName":t["tunnelRef"],"tunnelToken":s(&t["tunnelToken"]),"publicUrl":t["publicUrl"],"preferredTunnelMode":"named"});
                    if p["activate"] != false {
                        patch["tunnelMode"] = json!("named")
                    }
                    if let Some(ep) = p.get("endpointPath") {
                        patch["endpointPath"] = ep.clone()
                    }
                    self.save(&patch, true, Some(rev), native).await?;
                }
            }
            #[cfg(windows)]
            _ if native => return platform::local_action(self, p).await,
            _ => bail!("Unsupported action"),
        }
        let mut out = self.snapshot().await;
        if let V::Object(map) = extra {
            out.as_object_mut().unwrap().extend(map)
        }
        Ok(out)
    }
    pub async fn shutdown(&self) {
        self.stop.cancel();
        self.transfers.reset();
        #[cfg(windows)]
        platform::shutdown_desktop().await;
        self.tunnels.stop().await;
        self.hub.shutdown().await;
        self.jobs.shutdown();
        #[cfg(windows)]
        platform::shutdown_display(self).await;
        #[cfg(windows)]
        self.display.lock().await.close().await;
    }
}
