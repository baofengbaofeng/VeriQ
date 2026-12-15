//! Single-use deployment token on stdin. Only the local Agent reads the result.
use super::*;
use std::{
    fs,
    io::{IsTerminal, Read, Write},
    path::Path,
};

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

fn persist(path: &Path, token: &str) -> Result<()> {
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?
    };
    #[cfg(windows)]
    let mut file = veriq_platform_native::create_private_file(path)?;
    file.write_all(token.as_bytes())?;
    file.sync_all()?;
    #[cfg(unix)]
    fs::File::open(path.parent().context("Missing credential directory")?)?.sync_all()?;
    Ok(())
}

fn valid(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(super) async fn run(name: String, shared: bool) -> Result<Value> {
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
    std::io::stdin().lock().take(67).read_to_end(&mut input)?;
    let text = std::str::from_utf8(&input).context("Invalid enrollment token")?;
    let token = text
        .strip_suffix("\r\n")
        .or_else(|| text.strip_suffix('\n'))
        .unwrap_or(text);
    ensure!(valid(token), "Invalid enrollment token");
    let mut reply=client()?.post(url.join("/api/v1/runtime/enrollments/service")?)
        .bearer_auth(token).json(&json!({"name":name,"sharedWithWorkspace":shared,
            "capabilities":{"engineVersion":env!("CARGO_PKG_VERSION"),"os":env::consts::OS,"arch":env::consts::ARCH,"browsers":["chromium"]}}))
        .send().await.context("Device enrollment failed")?;
    ensure!(
        reply.status() == reqwest::StatusCode::CREATED,
        "Enrollment refused (HTTP {})",
        reply.status().as_u16()
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = reply.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= 4096,
            "Invalid enrollment response"
        );
        bytes.extend_from_slice(&chunk);
    }
    let data: Value = serde_json::from_slice(&bytes).context("Invalid enrollment response")?;
    let id = data["runnerId"]
        .as_str()
        .and_then(|v| Uuid::parse_str(v).ok())
        .context("Invalid device ID")?;
    let secret = data["deviceToken"]
        .as_str()
        .filter(|s| valid(s))
        .context("Invalid device credential")?;
    persist(&path, secret).context(
        "Device registered but credential storage failed. Revoke this device in the workspace.",
    )?;
    Ok(json!({"runtimeId":id}))
}
