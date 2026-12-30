//! Single-use deployment token on stdin. Only the local Agent reads the result.
use super::*;
use std::{
    io::{IsTerminal, Read},
    path::Path,
};

/// Validate the private directory and insist on an unused absolute path before contacting the service.
/// Exclusive creation at persistence time must still reject a concurrent enrollment into the same path.
fn destination() -> Result<PathBuf> {
    let path = PathBuf::from(env::var_os("VERIQ_TOKEN_FILE").context("Set VERIQ_TOKEN_FILE")?);
    ensure!(
        path.is_absolute() && path.file_name().is_some(),
        "Use an absolute credential path"
    );
    let parent = path.parent().context("Missing credential directory")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let dir = parent.symlink_metadata()?;
        ensure!(
            dir.is_dir()
                && dir.uid() == rustix::process::geteuid().as_raw()
                && dir.mode() & 0o077 == 0,
            "Use a private credential directory"
        );
    }
    #[cfg(windows)]
    veriq_platform_native::private_path(parent, true)?;
    ensure!(
        matches!(path.symlink_metadata(),Err(e) if e.kind()==std::io::ErrorKind::NotFound),
        "Credential destination is unavailable"
    );
    Ok(path)
}

/// Persist the device secret privately. On Unix sync the parent after writing the file so the newly
/// created directory entry is also covered by the durability check.
fn persist(path: &Path, token: &str) -> Result<()> {
    write_private(path, token.as_bytes())?;
    #[cfg(unix)]
    std::fs::File::open(path.parent().context("Missing credential directory")?)?.sync_all()?;
    Ok(())
}

/// Accept only the exact lowercase hexadecimal credential format. Enrollments handle permitted input
/// line endings separately so arbitrary whitespace never becomes part of a token.
fn valid(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Consume a one-use deployment token through a pipe and request a device credential with the selected
/// sharing and server-node settings. The durable credential stays in the private file.
pub(super) async fn run(name: String, shared: bool, server_node: bool) -> Result<Value> {
    ensure!(
        !name.trim().is_empty()
            && name.chars().count() <= 160
            && !name.chars().any(char::is_control),
        "Invalid device name"
    );
    let path = destination()?;
    let url = origin()?;
    ensure!(
        !std::io::stdin().is_terminal(),
        "Pipe the one-time enrollment token on standard input"
    );
    let mut input = Vec::new();
    // Allow a 64-byte token and at most one CRLF terminator. The extra byte lets the format check
    // detect a longer input without reading an unbounded stream.
    std::io::stdin().lock().take(67).read_to_end(&mut input)?;
    let text = std::str::from_utf8(&input).context("Invalid enrollment token")?;
    let token = text
        .strip_suffix("\r\n")
        .or_else(|| text.strip_suffix('\n'))
        .unwrap_or(text);
    ensure!(valid(token), "Invalid enrollment token");
    let reply = client()?
        .post(url.join("/api/v1/runtime/enrollments/service")?)
        .bearer_auth(token)
        .json(
            &json!({"name":name,"sharedWithWorkspace":shared,"serverNode":server_node,
                "capabilities": {
                    "engineVersion": env!("CARGO_PKG_VERSION"),
                    "os": env::consts::OS,
                    "arch": env::consts::ARCH,
                    "browsers": ["chromium"]
                }
            }),
        )
        .send()
        .await
        .context("Device enrollment failed")?;
    ensure!(
        reply.status() == reqwest::StatusCode::CREATED,
        "Enrollment refused (HTTP {})",
        reply.status().as_u16()
    );
    finish(&path, read_reply(reply).await?)
}

/// Bound the complete enrollment response before JSON decoding, including when the service sends it in
/// several chunks. The result may contain the new device secret.
async fn read_reply(mut reply: reqwest::Response) -> Result<Value> {
    let mut bytes = Vec::new();
    while let Some(chunk) = reply.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= 4096,
            "Invalid enrollment response"
        );
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).context("Invalid enrollment response")
}
/// Persist the validated device secret before returning the public runtime ID. If local storage fails
/// after registration, the server-side device remains live and must be revoked separately.
fn finish(path: &Path, data: Value) -> Result<Value> {
    let id = data["runnerId"]
        .as_str()
        .and_then(|v| Uuid::parse_str(v).ok())
        .context("Invalid device ID")?;
    let secret = data["deviceToken"]
        .as_str()
        .filter(|s| valid(s))
        .context("Invalid device credential")?;
    persist(path, secret).context(
        "Device registered but credential storage failed. Revoke this device in the workspace.",
    )?;
    Ok(json!({"runtimeId":id}))
}

/// Start a human-approved device enrollment. Display the short approval code and retain the device code
/// locally for polling. Only a completed approval can supply the long-lived device token.
pub(super) async fn login(name: String) -> Result<Value> {
    use std::io::Write;
    let path = destination()?;
    let base = origin()?.join("/api/v1/runtime/enrollments")?;
    let http = client()?;
    let result = http
        .post(base.clone())
        .json(&json!({"name":name,"capabilities":{
            "engineVersion": env!("CARGO_PKG_VERSION"),
                "os": env::consts::OS,
                "arch": env::consts::ARCH,
                "browsers": ["chromium"]
            }
        }))
        .send()
        .await?;
    ensure!(
        result.status() == reqwest::StatusCode::CREATED,
        "Device login refused"
    );
    let challenge = read_reply(result).await?;
    let code = challenge["userCode"]
        .as_str()
        .filter(|c| {
            c.len() == 12
                && c.bytes()
                    .all(|b| b.is_ascii_uppercase() || matches!(b, b'2'..=b'7'))
        })
        .context("Invalid approval code")?;
    let device = challenge["deviceCode"]
        .as_str()
        .filter(|s| valid(s))
        .context("Invalid login response")?;
    println!("Approval code: {code}");
    std::io::stdout().flush()?;
    // Use a monotonic polling window so changes to the system clock do not extend the login session. A
    // pending response permits another poll, while other non-success responses end the attempt.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(600);
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let reply = http
            .post(base.join("enrollments/poll")?)
            .json(&json!({"deviceCode":device}))
            .send()
            .await?;
        if reply.status() == reqwest::StatusCode::ACCEPTED {
            continue;
        }
        ensure!(
            reply.status() == reqwest::StatusCode::OK,
            "Device approval expired or refused"
        );
        return finish(&path, read_reply(reply).await?);
    }
    anyhow::bail!("Device approval expired")
}

/// Query or revoke the device bound to this credential. Selecting a workspace verifies the existing
/// binding and cannot move a device between workspaces.
pub(super) async fn identity(logout: bool, scope: Option<DeviceWorkspace>) -> Result<Value> {
    let path = PathBuf::from(env::var_os("VERIQ_TOKEN_FILE").context("Set VERIQ_TOKEN_FILE")?);
    ensure!(path.is_absolute(), "Use an absolute credential path");
    let credential = private_file::read(&path, 64)?;
    ensure!(valid(&credential.token), "Invalid device credential");
    let http = client()?;
    let server = origin()?;
    let request = if logout {
        http.post(server.join("/api/v1/runtime/logout")?)
            .json(&json!({}))
    } else {
        http.get(server.join("/api/v1/runtime/self")?)
    };
    let reply = request.bearer_auth(&credential.token).send().await?;
    ensure!(
        reply.status() == reqwest::StatusCode::OK,
        "Device operation refused ({})",
        reply.status()
    );
    let data = read_reply(reply).await?;
    let wid = Uuid::parse_str(data["workspaceId"].as_str().context("Missing workspace")?)?;
    let did = Uuid::parse_str(data["runtimeId"].as_str().context("Missing device")?)?;
    let status = data["status"]
        .as_str()
        .filter(|s| matches!(*s, "ONLINE" | "OFFLINE" | "REVOKED"))
        .context("Invalid device status")?;
    let trust = data["trustStatus"]
        .as_str()
        .filter(|s| matches!(*s, "MANAGED" | "USER_REGISTERED"))
        .context("Invalid device trust")?;
    if logout {
        // Keep the file available for reconciliation until the service confirms revocation. After
        // confirmation, cleanup must compare the original handle with the current path before removing
        // anything.
        ensure!(status == "REVOKED", "Device revocation unconfirmed");
        credential.remove(&path).context(
            "Device revoked remotely. Local cleanup failed. Check the credential \
                file before removing it manually",
        )?;
    }
    match scope {
        Some(DeviceWorkspace::Use { workspace }) => {
            ensure!(workspace == wid, "Device is bound to a different workspace")
        }
        Some(DeviceWorkspace::List) => return Ok(json!({"items":[{"workspaceId":wid}]})),
        None => {}
    }
    Ok(json!({"workspaceId":wid,"runtimeId":did,"status":status,"trustStatus":trust}))
}
