//! Workspace connections define network targets. Local filesystem access and
//! host trust files stay under deployment control.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Grant {
    workspace_id: Uuid,
    kind: String,
    settings: Value,
    pub known_hosts: Option<PathBuf>,
    pub ca_file: Option<PathBuf>,
}

pub(super) fn authorize(wid: &str, kind: &str, settings: &Value) -> Result<Grant> {
    validate(kind, settings)?;
    let denied = Fault(403, "EVIDENCE_TARGET_NOT_APPROVED");
    let grants: Vec<Grant> = match std::env::var("VERIQ_EVIDENCE_TARGETS") {
        Ok(raw) => serde_json::from_str(&raw).map_err(|_| BUSY)?,
        Err(std::env::VarError::NotPresent) => vec![],
        Err(_) => return Err(BUSY),
    };
    let grant = if let Some(grant) = grants
        .into_iter()
        .find(|g| g.workspace_id.to_string() == wid && g.kind == kind && g.settings == *settings)
    {
        grant
    } else {
        checked(
            kind != "LOCAL"
                && !settings["url"]
                    .as_str()
                    .is_some_and(|url| url.starts_with("file:")),
            denied,
        )?;
        Grant {
            workspace_id: Uuid::parse_str(wid).map_err(|_| INVALID)?,
            kind: kind.to_owned(),
            settings: settings.clone(),
            known_hosts: Some(PathBuf::from("/etc/ssh/ssh_known_hosts")),
            ca_file: None,
        }
    };
    trust(&grant)?;
    Ok(grant)
}

fn trust(grant: &Grant) -> Result<()> {
    let kind = &grant.kind;
    let settings = &grant.settings;
    if kind == "SSH" || settings["auth"] == "SSH_KEY" {
        checked(
            grant.known_hosts.as_ref().is_some_and(|p| p.is_absolute()),
            FORBIDDEN,
        )?;
    }
    checked(
        grant.ca_file.as_ref().is_none_or(|p| p.is_absolute()),
        FORBIDDEN,
    )?;
    Ok(())
}

fn text(v: &Value, max: usize) -> Result<&str> {
    v.as_str()
        .filter(|v| {
            !v.is_empty()
                && v.trim() == *v
                && v.chars().count() <= max
                && !v.chars().any(char::is_control)
        })
        .ok_or(INVALID)
}
fn safe(s: &str, extra: &[u8]) -> bool {
    !s.starts_with('-')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || extra.contains(&b))
}
fn path(s: &str) -> bool {
    s.starts_with('/') && s[1..].split('/').all(|a| !matches!(a, "" | "." | ".."))
}
fn list(v: &Value, kind: &str) -> Result<()> {
    let items = v.as_array().ok_or(INVALID)?;
    checked((1..=16).contains(&items.len()), INVALID)?;
    for (i, v) in items.iter().enumerate() {
        let s = text(v, if kind == "ELK" { 255 } else { 4096 })?;
        checked(
            !items[..i].contains(v)
                && match kind {
                    "ELK" => safe(s, b"_-.*") && !matches!(s, "." | ".."),
                    "SSH" => path(s) && safe(s, b"/._-"),
                    _ => path(s),
                },
            INVALID,
        )?;
    }
    Ok(())
}
pub(super) fn secret_required(kind: &str, s: &Value) -> bool {
    kind == "SSH" || s["auth"].as_str().is_some_and(|a| a != "NONE")
}
pub(super) fn same_recipient(a: &Value, b: &Value) -> bool {
    ["url", "host", "port", "username", "auth"]
        .iter()
        .all(|k| a[k] == b[k])
}
pub(super) fn validate(kind: &str, s: &Value) -> Result<()> {
    let allowed: &[&str] = match kind {
        "LOCAL" => &["paths"],
        "SSH" => &["host", "port", "username", "paths"],
        "ELK" => &["url", "indices", "auth", "username"],
        "GIT" => &["url", "branch", "role", "auth", "username"],
        _ => return Err(INVALID),
    };
    checked(
        s.as_object()
            .is_some_and(|o| o.keys().all(|k| allowed.contains(&k.as_str()))),
        INVALID,
    )?;
    let user = s.get("username").map(|v| text(v, 100)).transpose()?;
    if kind == "LOCAL" || kind == "SSH" {
        if kind == "SSH" {
            let host = text(&s["host"], 255)?;
            checked(
                (safe(host, b".-") || host.parse::<std::net::Ipv6Addr>().is_ok())
                    && user.is_some_and(|u| safe(u, b"_.-"))
                    && s["port"].as_u64().is_some_and(|p| (1..=65535).contains(&p)),
                INVALID,
            )?;
        }
        return list(&s["paths"], kind);
    }
    let auth = s
        .get("auth")
        .map(|v| text(v, 16))
        .transpose()?
        .unwrap_or("NONE");
    let raw = text(&s["url"], 512)?;
    let url = reqwest::Url::parse(raw).map_err(|_| INVALID)?;
    checked(
        !raw.contains(['\\', ' '])
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        INVALID,
    )?;
    let https = url.scheme() == "https" && url.host().is_some() && url.username().is_empty();
    if kind == "ELK" {
        checked(
            https
                && matches!(auth, "NONE" | "BASIC" | "API_KEY")
                && (auth == "BASIC") == user.is_some(),
            INVALID,
        )?;
        return list(&s["indices"], kind);
    }
    let branch = text(&s["branch"], 255)?;
    checked(
        !branch.starts_with('-')
            && !branch.contains("..")
            && !branch.contains("@{")
            && !branch.ends_with('.')
            && !branch.contains([' ', '~', '^', ':', '?', '*', '[', '\\'])
            && branch
                .split('/')
                .all(|p| !p.is_empty() && !p.starts_with('.') && !p.ends_with(".lock"))
            && matches!(s["role"].as_str(), Some("SOURCE" | "KNOWLEDGE"))
            && s.get("auth").is_some()
            && path(url.path().strip_suffix('/').unwrap_or(url.path())),
        INVALID,
    )?;
    checked(
        match auth {
            "NONE" => {
                user.is_none()
                    && (https
                        || (url.scheme() == "file"
                            && url.host().is_none()
                            && raw.starts_with("file:///")))
            }
            "HTTPS_TOKEN" => https,
            "SSH_KEY" => {
                url.scheme() == "ssh"
                    && url.host_str().is_some_and(|h| !h.starts_with('-'))
                    && (if url.username().is_empty() {
                        user.is_some_and(|u| safe(u, b"._-"))
                    } else {
                        user.is_none() && safe(url.username(), b"._-")
                    })
                    && safe(url.path(), b"/._-")
            }
            _ => false,
        },
        INVALID,
    )
}
