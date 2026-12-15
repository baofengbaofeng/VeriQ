use crate::{Host, Result, Session, check, ipc};
use tauri::WebviewWindow;
use tokio::sync::Semaphore;

pub(super) static STOP: Semaphore = Semaphore::const_new(1);
const DENIED: &str = "AGENT_SCOPE_DENIED";

pub async fn confirm(window: &WebviewWindow, message: &str) -> bool {
    #[cfg(all(test, target_os = "linux", feature = "log-probe"))]
    if std::env::var("VERIQ_REPORT_HOST_TEST").as_deref() == Ok("1")
        || std::env::var("VERIQ_DEVICE_PROBE").as_deref() == Ok("1")
    {
        return true;
    }
    use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult, MessageLevel};
    AsyncMessageDialog::new()
        .set_parent(window)
        .set_level(MessageLevel::Warning)
        .set_title("VeriQ")
        .set_description(message)
        .set_buttons(MessageButtons::OkCancel)
        .show()
        .await
        == MessageDialogResult::Ok
}

pub(super) async fn authorize(host: &Host) -> Result<()> {
    if host.binding.device.is_empty() || host.binding.workspace != host.selected {
        return Err(DENIED);
    }
    let me = host.identity().await?;
    if me["accountId"] != host.binding.user || !manager(&me, &host.selected) {
        return Err(DENIED);
    }
    Ok(())
}

pub(super) fn manager(me: &serde_json::Value, workspace: &str) -> bool {
    me["workspaces"].as_array().is_some_and(|rows| {
        rows.iter().any(|row| {
            row["workspaceId"] == workspace
                && matches!(row["role"].as_str(), Some("ADMIN" | "OWNER"))
                && row["permissions"]
                    .as_array()
                    .is_some_and(|p| p.iter().any(|v| v == "manage_environment"))
        })
    })
}
pub async fn stop(window: &WebviewWindow, session: Session<'_>) -> Result<()> {
    let _permit = STOP.try_acquire().map_err(|_| "HOST_BUSY")?;
    let (epoch, nonce) = {
        let host = session.lock().await;
        authorize(&host).await?;
        (host.streams.epoch, ipc::read_nonce(host.runtime())?)
    };
    if !confirm(
        window,
        "停止后台会取消正在执行的测试。 / Stop Agent and cancel active work?",
    )
    .await
    {
        return Ok(());
    }
    check(window)?;
    let (profile, scope) = {
        let host = session.lock().await;
        if host.streams.epoch != epoch {
            return Err(DENIED);
        }
        authorize(&host).await?;
        host.agent_pool.clear();
        (host.runtime().to_path_buf(), host.binding.clone())
    };
    ipc::stop(&profile, &scope, &nonce).await
}
