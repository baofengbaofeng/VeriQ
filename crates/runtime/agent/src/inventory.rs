//! A bounded startup probe. Never run a command or scan the filesystem on
//! each status poll. A browser file check is not evidence of a successful launch.
use crate::{ENGINE, Journal};
use anyhow::Result;
use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use veriq_worker_contract::engine;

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
    (
        executable(&cache.join(engine::NATIVE.shell)),
        executable(&cache.join(engine::NATIVE.headed)),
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
    let history: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM veriq_offline_queue WHERE deleted=0")
            .fetch_one(&db.1)
            .await?;
    let (shell, headed) = binaries();
    let node = node().await;
    let display = !cfg!(target_os = "linux")
        || ["DISPLAY", "WAYLAND_DISPLAY"]
            .iter()
            .any(|key| env::var_os(key).is_some_and(|v| !v.is_empty()));
    let compatible = node
        .as_deref()
        .is_some_and(|v| v.split('.').next() == Some(engine::NODE));
    Ok(
        json!({"pid":std::process::id(),"agentVersion":env!("CARGO_PKG_VERSION"),"engineId":ENGINE,
        "node":node,"nodeCompatible":compatible,"supervisorPresent":executable(supervisor),
        "historyCount":history,"headlessBinary":shell,"headedBinary":headed,"display":display,
        "browserRevision":engine::CHROMIUM,"platform":env::consts::OS,"arch":env::consts::ARCH}),
    )
}

static MODE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
static HEADLESS_READY: AtomicBool = AtomicBool::new(false);

/// Recheck the installed shell without starting a browser on the IPC path.
pub(crate) fn headless_ready() -> bool {
    HEADLESS_READY.load(Ordering::Relaxed) && binaries().0
}

/// Require an actual headless launch independent of the device's display mode.
pub(crate) async fn verify_headless() -> bool {
    binaries().0 && (HEADLESS_READY.load(Ordering::Relaxed) || probe(true).await)
}

pub(crate) fn requested(headless: bool) {
    MODE.store(
        if headless { 1 } else { 2 },
        std::sync::atomic::Ordering::Relaxed,
    );
}
pub(crate) fn default_headless() -> bool {
    match MODE.load(std::sync::atomic::Ordering::Relaxed) {
        1 => true,
        2 => false,
        _ => env::var("VERIQ_HEADLESS").as_deref() != Ok("0"),
    }
}

// Probe the same bundled Playwright build once per mode. No service credentials
// or task material enter the probe. Failed launches are retried on presence.
pub(crate) async fn browser_status() -> Value {
    use std::sync::atomic::AtomicU8;
    static READY: AtomicU8 = AtomicU8::new(0);
    let headless = default_headless();
    let mode = if headless { 1 } else { 2 };
    let (shell, headed) = binaries();
    let display = !cfg!(target_os = "linux")
        || ["DISPLAY", "WAYLAND_DISPLAY"]
            .iter()
            .any(|key| env::var_os(key).is_some_and(|s| !s.is_empty()));
    let isolated = matches!(env::var("VERIQ_ISOLATION").as_deref(), Ok("L3" | "L4"));
    let available = headed && display && !isolated;
    let health = if isolated {
        "READY"
    } else if headless && !shell {
        "BROWSER_MISSING"
    } else if !headless && !available {
        "NO_DISPLAY"
    } else if READY.load(Ordering::Relaxed) == mode || probe(headless).await {
        READY.store(mode, Ordering::Relaxed);
        "READY"
    } else {
        "LAUNCH_FAILED"
    };
    json!({"browser":{"headless":headless,"headedAvailable":available,"health":health}})
}
async fn probe(headless: bool) -> bool {
    let bundle = veriq_platform_native::installation::engines();
    let node = bundle
        .as_ref()
        .map(|b| b.node.clone())
        .unwrap_or_else(|| PathBuf::from("node"));
    let worker = bundle
        .map(|b| b.worker)
        .or_else(|| env::var_os("VERIQ_WORKER").map(PathBuf::from))
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../../packages/runner-worker/src/main.ts")
        });
    let mut cmd = tokio::process::Command::new(node);
    cmd.env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for k in [
        "HOME",
        "PATH",
        "SystemRoot",
        "USERPROFILE",
        "TMPDIR",
        "TEMP",
        "TMP",
        "DISPLAY",
        "XAUTHORITY",
        "XDG_RUNTIME_DIR",
        "WAYLAND_DISPLAY",
        "VERIQ_TRUSTED_TESTS",
    ] {
        if let Some(v) = env::var_os(k) {
            cmd.env(k, v);
        }
    }
    if let Some(path) = cache() {
        cmd.env("PLAYWRIGHT_BROWSERS_PATH", path);
    }
    cmd.arg("-e").arg(r#"
const {chromium}=require('node:module').createRequire(process.argv[1])('@playwright/test');
(async () => {
    const browser = await chromium.launch({
        headless: process.argv[2] === '1',
        chromiumSandbox: process.env.VERIQ_TRUSTED_TESTS !== '1',
        timeout: 4500,
    });
    try {
        const page = await browser.newPage();
        await page.setContent('<title>VeriQ</title>');
        if (await page.title() !== 'VeriQ' || browser.version() !== process.argv[3]) process.exitCode = 1;
    } finally {
        await browser.close();
    }
})().catch(() => process.exitCode = 1)
"#).arg(worker).arg(if headless{"1"}else{"0"}).arg(engine::BROWSER_VERSION);
    let launched = matches!(
        tokio::time::timeout(Duration::from_secs(8), cmd.status()).await,
        Ok(Ok(s)) if s.success()
    );
    if headless {
        HEADLESS_READY.store(launched, Ordering::Relaxed);
    }
    launched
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
