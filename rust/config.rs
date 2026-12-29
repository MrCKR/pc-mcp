use super::*;
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    net::{IpAddr, Ipv4Addr},
};
use subtle::ConstantTimeEq;

pub fn data_dir() -> Result<PathBuf> {
    if let Some(dir) = env::var_os("PC_MCP_DATA_DIR").filter(|d| !d.is_empty()) {
        return Ok(std::path::absolute(dir)?);
    }
    let (env_name, child) = if cfg!(windows) {
        ("APPDATA", "pc-mcp")
    } else {
        ("HOME", ".pc-mcp")
    };
    Ok(
        PathBuf::from(env::var_os(env_name).context("No user configuration directory")?)
            .join(child),
    )
}
pub fn same(a: &str, b: &str) -> bool {
    !a.is_empty() && bool::from(Sha256::digest(a).ct_eq(&Sha256::digest(b)))
}
pub fn key() -> String {
    format!(
        "PC-{}",
        Uuid::new_v4().simple().to_string().to_ascii_uppercase()
    )
}
fn defaults() -> V {
    let host = env::var("COMPUTERNAME")
        .or_else(|_| env::var("HOSTNAME"))
        .unwrap_or_else(|_| sysinfo::System::host_name().unwrap_or_else(|| "PC-MCP".into()));
    json!({"enabled":true,"instanceName":host.chars().take(64).collect::<String>(),"description":"","endpointPath":"/mcp","customInstructions":"","port":17880,"bindHost":"127.0.0.1","lanBinding":null,"publicUrl":"","customPublicUrl":"","proxyPort":17881,"accessKey":"","allowQueryKey":true,"tunnelMode":"none","preferredTunnelMode":"quick","tunnelName":"","tunnelToken":"","tunnelBin":"cloudflared","ngrokAuthToken":"","ngrokDomain":"","autoStart":false,"defaultShellWaitMs":25000,"externalMcps":[]})
}
pub fn load(dir: &Path, create: bool) -> Result<V> {
    let path = dir.join("settings.json");
    let mut raw: V = match fs::read_to_string(&path) {
        Ok(t) => serde_json::from_str(t.trim_start_matches('\u{feff}'))
            .context("配置损坏，未覆盖原文件")?,
        Err(e) if create && e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(e.into()),
    };
    ensure!(raw.is_object(), "配置格式无效，未覆盖原文件");
    if raw.get("preferredTunnelMode").is_none()
        && raw["tunnelMode"] == "none"
        && !s(&raw["customPublicUrl"]).is_empty()
    {
        raw["tunnelMode"] = json!("custom");
    }
    let first = s(&raw["accessKey"]).is_empty();
    let mut v = defaults();
    v.as_object_mut()
        .unwrap()
        .extend(raw.as_object().unwrap().clone());
    if first {
        ensure!(create, "未初始化访问密码");
        v["accessKey"] = json!(key())
    }
    let v = validate(v)?;
    if first {
        atomic_json(&path, &v)?
    }
    Ok(v)
}
pub fn patch(prev: &V, patch: &V) -> Result<V> {
    let mut v = prev.clone();
    for (k, x) in patch.as_object().context("设置必须为对象")? {
        ensure!(v.get(k).is_some(), "未知配置项：{k}");
        if k == "accessKey" && s(x).trim().is_empty() {
            continue;
        }
        v[k] = x.clone();
    }
    let v = validate(v)?;
    ensure!(
        prev["port"] == v["port"]
            || s(&prev["customPublicUrl"]).is_empty()
            || prev["proxyPort"] != v["port"],
        "主端口不能占用原反代入口"
    );
    Ok(v)
}
fn mask(v: &str) -> bool {
    v.parse::<Ipv4Addr>().is_ok_and(|ip| {
        let n = u32::from(ip);
        n != 0 && (!n).wrapping_add(1) & !n == 0
    })
}
pub fn interfaces() -> Vec<V> {
    let all: Vec<_> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|iface| {
            let if_addrs::IfAddr::V4(addr) = iface.addr else {
                return None;
            };
            if addr.ip.is_private() && mask(&addr.netmask.to_string()) {
                Some(json!({"name":iface.name,"address":addr.ip,"netmask":addr.netmask}))
            } else {
                None
            }
        })
        .collect();
    all.iter()
        .filter(|a| all.iter().filter(|b| a["address"] == b["address"]).count() == 1)
        .cloned()
        .collect()
}
fn validate(mut v: V) -> Result<V> {
    for (k, default) in defaults().as_object().unwrap() {
        if default.is_string() {
            let value = v[k]
                .as_str()
                .with_context(|| format!("{k} 需要字符串"))?
                .trim();
            ensure!(!value.contains('\0'), "{k} 无效");
            v[k] = json!(value);
        }
        if default.is_boolean() {
            ensure!(v[k].is_boolean(), "{k} 需要布尔值");
        }
    }
    // Windows EDIT uses CRLF, browsers use LF. Keep the same text on either side.
    for (key, label, max) in [
        ("description", "描述", 500),
        ("customInstructions", "提示词", 4000),
    ] {
        let text = s(&v[key]).replace("\r\n", "\n").replace('\r', "\n");
        ensure!(text.chars().count() <= max, "{label}最多 {max} 个字符");
        v[key] = V::String(text);
    }
    ensure!(
        !s(&v["instanceName"]).is_empty() && !s(&v["instanceName"]).contains(['\r', '\n']),
        "请输入单行名称"
    );
    for (k, min, max) in [
        ("instanceName", 1, 64),
        ("accessKey", 4, 128),
        ("tunnelName", 0, 2048),
        ("ngrokAuthToken", 0, 256),
        ("tunnelToken", 0, 2048),
        ("tunnelBin", 1, 260),
        ("ngrokDomain", 0, 253),
    ] {
        ensure!(
            (min..=max).contains(&s(&v[k]).chars().count()),
            "{k} 长度需在 {min}–{max} 之间"
        );
    }
    for k in [
        "tunnelToken",
        "ngrokAuthToken",
        "accessKey",
        "tunnelName",
        "ngrokDomain",
    ] {
        ensure!(
            !s(&v[k]).contains(char::is_whitespace),
            "{k} 不能包含空白字符"
        )
    }
    for k in ["port", "proxyPort"] {
        ensure!(
            v[k].as_u64().is_some_and(|n| (1024..=65535).contains(&n)),
            "{k} 应为 1024–65535"
        )
    }
    let p = s(&v["endpointPath"]).replace('\\', "/");
    let p = format!(
        "/{}",
        p.split('/')
            .filter(|x| !x.is_empty())
            .collect::<Vec<_>>()
            .join("/")
    );
    let lower = p.to_ascii_lowercase();
    ensure!(
        p.len() > 1
            && p.len() <= 96
            && !p.contains("..")
            && !p.split('/').any(|x| x == ".")
            && p.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._~/-".contains(&c))
            && !["/health", "/__admin", "/oauth", "/.well-known"]
                .iter()
                .any(|r| lower.starts_with(r)),
        "无效或保留的 MCP 地址"
    );
    v["endpointPath"] = json!(p);
    if v["bindHost"] == "localhost" {
        v["bindHost"] = json!("127.0.0.1")
    }
    ensure!(
        s(&v["bindHost"]).parse::<IpAddr>().is_ok(),
        "监听地址必须为 IP"
    );
    let b = &v["lanBinding"];
    if !b.is_null() {
        ensure!(
            v["bindHost"] == "127.0.0.1"
                && !s(&b["name"]).is_empty()
                && s(&b["address"])
                    .parse::<Ipv4Addr>()
                    .is_ok_and(|a| a.is_private())
                && mask(s(&b["netmask"])),
            "局域网需要有效的私网网卡和本机回环主服务"
        );
        v["lanBinding"] = json!({"name":b["name"],"address":b["address"],"netmask":b["netmask"]})
    }
    for k in ["tunnelMode", "preferredTunnelMode"] {
        ensure!(
            matches!(
                s(&v[k]),
                "none" | "quick" | "named" | "custom" | "tailscale" | "ngrok"
            ),
            "未知公网模式"
        )
    }
    if v["tunnelMode"] != "none" {
        v["preferredTunnelMode"] = v["tunnelMode"].clone()
    }
    for k in ["customPublicUrl", "publicUrl"] {
        let value = s(&v[k]).trim_end_matches('/');
        if value.is_empty() {
            continue;
        }
        let u = url::Url::parse(value)?;
        ensure!(
            u.host_str().is_some()
                && (u.scheme() == "https"
                    || u.scheme() == "http"
                        && matches!(u.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")))
                && u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none(),
            "公网地址应为不含凭据、查询参数和锚点的 HTTPS 地址"
        );
        v[k] = json!(u.as_str().trim_end_matches('/'));
    }
    if v["tunnelMode"] == "custom" {
        ensure!(
            !s(&v["customPublicUrl"]).is_empty() && v["port"] != v["proxyPort"],
            "需要反代域名，且入口端口不能与主端口相同"
        )
    }
    v["defaultShellWaitMs"] = json!(
        v["defaultShellWaitMs"]
            .as_u64()
            .unwrap_or(25000)
            .clamp(1000, 120000)
    );
    let items = v["externalMcps"].as_array().context("需要外部 MCP 列表")?;
    ensure!(items.len() <= 32, "最多 32 个外部服务");
    let mut seen = std::collections::HashSet::new();
    for item in items {
        let id = s(&item["id"]);
        ensure!(
            !id.is_empty()
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
                && seen.insert(id)
                && !s(&item["command"]).trim().is_empty(),
            "外部服务名无效、重复或未配置命令"
        );
    }
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_migrates_and_clears_without_touching_credentials() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("settings.json");
        atomic_json(
            &path,
            &json!({"instanceName":"旧设备","customInstructions":"第一行\r\n第二行","accessKey":"test-key"}),
        )?;
        let old = load(dir.path(), false)?;
        assert_eq!(old["description"], "");
        assert_eq!(old["customInstructions"], "第一行\n第二行");
        let next = patch(
            &old,
            &json!({"instanceName":"打包机", "description":" 构建任务 ","customInstructions":"只读\n先确认"}),
        )?;
        atomic_json(&path, &next)?;
        assert_eq!(load(dir.path(), false)?, next);
        assert_eq!(next["description"], "构建任务");
        assert_eq!(next["accessKey"], old["accessKey"]);
        let cleared = patch(&next, &json!({"description":" ","customInstructions":""}))?;
        assert_eq!(cleared["description"], "");
        assert_eq!(cleared["customInstructions"], "");
        for invalid in [
            json!({"instanceName":" "}),
            json!({"instanceName":"a\nb"}),
            json!({"description":"名".repeat(501)}),
            json!({"customInstructions":"词".repeat(4001)}),
        ] {
            assert!(patch(&next, &invalid).is_err());
        }
        Ok(())
    }
    #[test]
    fn config_safety() -> Result<()> {
        let t = tempfile::tempdir()?;
        let v = load(t.path(), true)?;
        assert!(same(
            s(&v["accessKey"]),
            s(&load(t.path(), false)?["accessKey"])
        ));
        for patch_value in [
            json!({"endpointPath":"/__admin"}),
            json!({"endpointPath":"/../"}),
            json!({"port":65536}),
            json!({"customPublicUrl":"https://user:pass@example.org"}),
            json!({"lanBinding":{"name":"test","address":"8.8.8.8","netmask":"255.255.255.0"}}),
        ] {
            assert!(patch(&v, &patch_value).is_err());
        }
        let path = t.path().join("settings.json");
        fs::write(&path, b"bad")?;
        assert!(load(t.path(), true).is_err());
        assert_eq!(fs::read(path)?, b"bad");
        Ok(())
    }
}
