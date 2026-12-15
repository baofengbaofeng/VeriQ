use crate::{Result, Session, check};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::WebviewWindow;

const INVALID: &str = "INVALID_QUERY";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Patch {
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    theme: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    time_zone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    table_sort: Option<Sort>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Sort {
    table: String,
    sort: String,
}

#[tauri::command]
pub async fn preferences(
    window: WebviewWindow,
    session: Session<'_>,
    patch: Option<Patch>,
) -> Result<Value> {
    check(&window)?;
    let host = session.lock().await;
    host.identity().await?;
    let url = format!("{}/api/v1/account/preferences", host.origin);
    let Some(change) = patch else {
        return host.send(host.client.get(url)).await;
    };
    if change
        .language
        .as_deref()
        .is_some_and(|v| !matches!(v, "zh" | "en"))
        || change
            .theme
            .as_deref()
            .is_some_and(|v| !matches!(v, "light" | "dark"))
        || change.time_zone.as_ref().is_some_and(|v| v.len() > 128)
        || change
            .table_sort
            .as_ref()
            .is_some_and(|v| v.table.len() > 128 || v.sort.len() > 2048)
    {
        return Err(INVALID);
    }
    host.send(host.client.patch(url).json(&change)).await
}
