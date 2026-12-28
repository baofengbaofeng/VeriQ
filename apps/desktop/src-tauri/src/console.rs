use crate::{Result, Session, check, operations::validate_preference_patch};
use serde_json::Value;
use tauri::WebviewWindow;

#[tauri::command]
pub async fn preferences(
    window: WebviewWindow,
    session: Session<'_>,
    patch: Option<Value>,
) -> Result<Value> {
    check(&window)?;
    if let Some(change) = &patch {
        validate_preference_patch(change)?;
    }
    let host = session.lock().await;
    host.identity().await?;
    let url = format!("{}/api/v1/account/preferences", host.origin);
    let Some(change) = patch else {
        return host.send(host.client.get(url)).await;
    };
    host.send(host.client.patch(url).json(&change)).await
}
