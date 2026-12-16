//! Restart an already bound, stopped profile. No executable, environment,
//! credential or process identifier is supplied by the WebView.
use crate::{Command, Host, Result, Scope, Session, check, ipc, lifecycle, origin};
use serde_json::Value;
use std::{
    env,
    path::{Path, PathBuf},
    process::{Command as Process, Stdio},
    time::Duration,
};
use tauri::WebviewWindow;

const DENIED: &str = "AGENT_SCOPE_DENIED";
const FAILED: &str = "AGENT_START_FAILED";

fn installed(exe: &Path) -> Result<PathBuf> {
    let root = exe.ancestors().nth(4).ok_or(FAILED)?;
    if exe.parent() != Some(root.join("engines/packages/desktop").as_path()) {
        return Err(FAILED);
    }
    Ok(root
        .join("bin")
        .join(format!("veriq-agent{}", env::consts::EXE_SUFFIX)))
}
fn executable() -> Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(path) = env::var_os("VERIQ_AGENT") {
        return Ok(path.into());
    }
    installed(&env::current_exe().map_err(|_| FAILED)?)
}

fn launch(host: &Host, expected: &str) -> Result<(u32, tokio::sync::oneshot::Receiver<()>)> {
    let (file, target) = if host.enrolled.is_some() {
        crate::enrollment::credential_reference(host)?
    } else {
        if origin(&env::var("VERIQ_SERVER").map_err(|_| DENIED)?)? != host.origin
            || env::var_os("VERIQ_PROFILE").as_deref() != Some(host.profile.as_os_str())
        {
            return Err(DENIED);
        }
        (
            env::var_os("VERIQ_TOKEN_FILE").map(PathBuf::from),
            env::var("VERIQ_CREDENTIAL_TARGET").ok(),
        )
    };
    let program = executable()?;
    if !program.is_absolute() || !program.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return Err(FAILED);
    }
    let mut cmd = Process::new(program);
    cmd.env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if host.enrolled.is_some() && !host.proxy.is_empty() {
        cmd.env("VERIQ_DEVICE_PROXY", &host.proxy);
    }
    match (file, target) {
        (Some(path), None) if path.is_absolute() => {
            cmd.env("VERIQ_TOKEN_FILE", path);
        }
        (None, Some(key)) if cfg!(any(windows, target_os = "macos")) && !key.trim().is_empty() => {
            cmd.env("VERIQ_CREDENTIAL_TARGET", key);
        }
        _ => return Err(DENIED),
    }
    for name in [
        "PATH",
        "HOME",
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XDG_RUNTIME_DIR",
        "PLAYWRIGHT_BROWSERS_PATH",
        "VERIQ_DOCKER_SOCKET",
        "VERIQ_EXECUTOR_IMAGE",
        "VERIQ_ISOLATION",
        "VERIQ_CGROUP_ROOT",
        "VERIQ_CGROUP_CPU_MILLI",
        "VERIQ_CGROUP_MEMORY_MIB",
        "VERIQ_CGROUP_PIDS",
        "VERIQ_WORKER",
        "VERIQ_RECORD_VIDEO",
        "VERIQ_RECORD_DOWNLOADS",
        "VERIQ_LOCAL_RETENTION_DAYS",
        "VERIQ_TRUSTED_TESTS",
    ] {
        if let Some(value) = env::var_os(name) {
            cmd.env(name, value);
        }
    }
    cmd.env(
        "VERIQ_START_PAUSED",
        if host.enrolled.is_some() {
            "enrolled"
        } else {
            "1"
        },
    )
    .env("VERIQ_HEADLESS", "0")
    .env("VERIQ_USER", &host.binding.user)
    .env("VERIQ_DEVICE", &host.binding.device)
    .env("VERIQ_WORKSPACE", &host.binding.workspace)
    .env("VERIQ_SERVER", &host.origin)
    .env("VERIQ_PROFILE", host.runtime());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000200); // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    }
    // A failed connection to a busy owner never authorizes a takeover.
    let owner = ipc::owner_file(host.runtime())?;
    owner.try_lock().map_err(|_| "AGENT_BUSY")?;
    if ipc::read_nonce(host.runtime())? != expected {
        return Err(DENIED);
    }
    host.agent_pool.clear();
    drop(owner);
    // The child independently takes the exclusive lock. A race winner must
    // never receive the resume command intended for this new process.
    let mut child = cmd.spawn().map_err(|_| FAILED)?;
    let pid = child.id();
    let (done, exit) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let _ = child.wait();
        let _ = done.send(());
    });
    Ok((pid, exit))
}

pub(super) async fn resume(
    window: &WebviewWindow,
    session: Session<'_>,
    scope: Scope,
) -> Result<Value> {
    let _guard = lifecycle::STOP.try_acquire().map_err(|_| "HOST_BUSY")?;
    let (epoch, profile, previous, (pid, mut exit)) = {
        let host = session.lock().await;
        if host.binding != scope {
            return Err(DENIED);
        }
        lifecycle::authorize(&host).await?;
        let nonce = ipc::read_nonce(host.runtime())?;
        match ipc::send_bound(
            &host.agent_pool,
            host.runtime(),
            &scope,
            Command::Status,
            Some(&nonce),
        )
        .await
        {
            Ok(status) if status["readOnly"] == true => return Err("AGENT_BUSY"),
            Ok(_) => {
                return ipc::send_bound(
                    &host.agent_pool,
                    host.runtime(),
                    &scope,
                    Command::Resume,
                    Some(&nonce),
                )
                .await;
            }
            Err("AGENT_OFFLINE") => {}
            Err(code) => return Err(code),
        }
        let process = launch(&host, &nonce)?;
        (
            host.streams.epoch,
            host.runtime().to_path_buf(),
            nonce,
            process,
        )
    };
    let nonce = tokio::time::timeout(Duration::from_secs(35), async {
        let pool = ipc::Pool::default();
        loop {
            tokio::select! {
                _=&mut exit=>return Err(FAILED),
                _=tokio::time::sleep(Duration::from_millis(150))=>{}
            }
            let current = ipc::read_nonce(&profile)?;
            if current == previous {
                continue;
            }
            match ipc::send_bound(&pool, &profile, &scope, Command::Status, Some(&current)).await {
                Err("AGENT_OFFLINE" | "AGENT_BUSY") => continue,
                Err(code) => return Err(code),
                Ok(status) if status["readOnly"] == true => continue,
                Ok(status) if status["inventory"]["pid"] == pid && status["paused"] == true => {
                    return Ok(current);
                }
                Ok(_) => return Err(DENIED),
            }
        }
    })
    .await
    .map_err(|_| FAILED)??;
    check(window)?;
    let host = session.lock().await;
    if host.streams.epoch != epoch || host.runtime() != profile || host.binding != scope {
        return Err(DENIED);
    }
    lifecycle::authorize(&host).await?;
    ipc::send_bound(
        &host.agent_pool,
        &profile,
        &scope,
        Command::Resume,
        Some(&nonce),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn launch_only_from_known_layout() {
        let root = env::temp_dir().join("release");
        assert!(installed(&root.join("bin/veriq-desktop")).is_err());
        assert_eq!(
            installed(&root.join("engines/packages/desktop/veriq-desktop")).unwrap(),
            root.join("bin")
                .join(format!("veriq-agent{}", env::consts::EXE_SUFFIX))
        );
    }
}
