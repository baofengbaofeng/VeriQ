//! A bounded startup probe. Never run a command or scan the filesystem on
//! each status poll. A browser file check is not evidence of a successful launch.
use crate::{ENGINE, Journal};
use anyhow::Result;
use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

fn cache() -> Option<PathBuf> {
    if let Some(engines) = veriq_platform_native::installation::engines() {
        return Some(engines.browsers);
    }
    if let Some(path) = env::var_os("PLAYWRIGHT_BROWSERS_PATH") {
        let path = PathBuf::from(path);
        return path.is_absolute().then_some(path);
    }
    let home = PathBuf::from(env::var_os(if cfg!(windows) {
        "LOCALAPPDATA"
    } else {
        "HOME"
    })?);
    Some(home.join(match env::consts::OS {
        "macos" => "Library/Caches/ms-playwright",
        "windows" => "ms-playwright",
        _ => ".cache/ms-playwright",
    }))
}
fn executable(file: &Path) -> bool {
    let Ok(meta) = file.symlink_metadata() else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}
fn binaries() -> (bool, bool) {
    let Some(cache) = cache() else {
        return (false, false);
    };
    let (shell, headed) = match (env::consts::OS, env::consts::ARCH) {
        ("linux", "x86_64") => (
            "chrome-headless-shell-linux64/chrome-headless-shell",
            "chrome-linux64/chrome",
        ),
        ("windows", "x86_64") => (
            "chrome-headless-shell-win64/chrome-headless-shell.exe",
            "chrome-win64/chrome.exe",
        ),
        ("macos", "x86_64") => (
            "chrome-headless-shell-mac-x64/chrome-headless-shell",
            "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ),
        ("macos", "aarch64") => (
            "chrome-headless-shell-mac-arm64/chrome-headless-shell",
            "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ),
        _ => return (false, false),
    };
    (
        executable(&cache.join("chromium_headless_shell-1254").join(shell)),
        executable(&cache.join("chromium-1254").join(headed)),
    )
}
fn version(output: &[u8]) -> Option<&str> {
    let raw = std::str::from_utf8(output).ok()?.trim().strip_prefix('v')?;
    let parts: Vec<_> = raw.split('.').collect();
    (parts.len() == 3
        && parts
            .iter()
            .all(|v| v.parse::<u32>().is_ok_and(|n| n.to_string() == *v)))
    .then_some(raw)
}
async fn node() -> Option<String> {
    let mut cmd = tokio::process::Command::new(
        veriq_platform_native::installation::engines()
            .map_or_else(|| PathBuf::from("node"), |engines| engines.node),
    );
    cmd.arg("--version")
        .env_clear()
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true);
    for name in ["PATH", "SystemRoot", "WINDIR"] {
        if let Some(value) = env::var_os(name) {
            cmd.env(name, value);
        }
    }
    let output = tokio::time::timeout(Duration::from_secs(1), cmd.output())
        .await
        .ok()?
        .ok()?;
    output.status.success().then_some(())?;
    version(&output.stdout).map(str::to_owned)
}

pub async fn inspect(db: &Journal, supervisor: &Path) -> Result<Value> {
    // While this process owns the profile another offline executor cannot add a run.
    let history: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM offline_queue WHERE deleted=0")
        .fetch_one(&db.1)
        .await?;
    let (shell, headed) = binaries();
    let node = node().await;
    let display = !cfg!(target_os = "linux")
        || ["DISPLAY", "WAYLAND_DISPLAY"]
            .iter()
            .any(|key| env::var_os(key).is_some_and(|v| !v.is_empty()));
    let compatible = node.as_deref().is_some_and(|v| v.starts_with("24."));
    Ok(
        json!({"pid":std::process::id(),"agentVersion":env!("CARGO_PKG_VERSION"),"engineId":ENGINE,
        "node":node,"nodeCompatible":compatible,"supervisorPresent":executable(supervisor),
        "historyCount":history,"headlessBinary":shell,"headedBinary":headed,"display":display,
        "browserRevision":1254,"platform":env::consts::OS,"arch":env::consts::ARCH}),
    )
}
#[cfg(test)]
mod tests {
    #[test]
    fn version_output_is_a_numeric_triple_only() {
        assert_eq!(super::version(b"v24.22.3\r\n"), Some("24.22.3"));
        for invalid in [
            "v24",
            "v24.0.1\ntoken",
            "/tmp/node",
            "v01.2.3",
            "v24.01.2",
            "v+24.0.0",
        ] {
            assert_eq!(super::version(invalid.as_bytes()), None);
        }
    }
}
