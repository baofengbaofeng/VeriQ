use crate::{Result, Session, check, member};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::WebviewWindow;
use uuid::Uuid;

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

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Request {
    Providers {},
    Conversations {
        page: u32,
        size: u8,
        archived: bool,
        q: String,
    },
    Conversation {
        id: String,
    },
    CreateConversation {
        title: String,
    },
    ArchiveConversation {
        id: String,
    },
    RenameConversation {
        id: String,
        title: String,
    },
    History {
        #[serde(rename = "conversationId")]
        conversation_id: String,
        page: u32,
        size: u8,
    },
}

impl Request {
    fn payload(self) -> Result<(String, Value)> {
        let mut body = serde_json::to_value(self).map_err(|_| INVALID)?;
        for key in ["id", "conversationId"] {
            if body[key]
                .as_str()
                .is_some_and(|v| Uuid::parse_str(v).is_err())
            {
                return Err(INVALID);
            }
        }
        if body["q"].as_str().is_some_and(|v| v.len() > 512)
            || body["title"]
                .as_str()
                .is_some_and(|v| v.trim().is_empty() || v.chars().count() > 200)
            || body["page"]
                .as_u64()
                .is_some_and(|v| !(1..=1_000_000).contains(&v))
            || body["size"]
                .as_u64()
                .is_some_and(|v| !(1..=100).contains(&v))
        {
            return Err(INVALID);
        }
        let action = body["action"].as_str().ok_or(INVALID)?.to_owned();
        body.as_object_mut().ok_or(INVALID)?.remove("action");
        Ok((action, body))
    }
}

#[tauri::command]
pub async fn conversations(
    window: WebviewWindow,
    session: Session<'_>,
    workspace: String,
    request: Request,
) -> Result<Value> {
    check(&window)?;
    let host = session.lock().await;
    if workspace != host.selected || Uuid::parse_str(&workspace).is_err() {
        return Err("WORKSPACE_DENIED");
    }
    let who = member(&host.identity().await?, &workspace)?;
    if !matches!(who["role"].as_str(), Some("ADMIN" | "EDITOR")) {
        return Err("WORKSPACE_DENIED");
    }
    let (action, body) = request.payload()?;
    let url = format!("{}/api/v1/workspaces/{workspace}/ai/{action}", host.origin);
    host.send(host.client.post(url).json(&body)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn private_directory_actions_are_finite_and_bounded() {
        let parse = |input| serde_json::from_value::<Request>(input);
        assert!(parse(json!({"action":"send"})).is_err());
        assert!(parse(json!({"action":"providers","url":"bad"})).is_err());
        assert!(
            parse(json!({"action":"conversation","id":"elsewhere"}))
                .unwrap()
                .payload()
                .is_err()
        );
        assert!(
            parse(json!({"action":"conversations","archived":false,"q":"","page":1,"size":101}))
                .unwrap()
                .payload()
                .is_err()
        );
        let (action, body) = parse(json!({"action":"providers"}))
            .unwrap()
            .payload()
            .unwrap();
        assert_eq!(action, "providers");
        assert_eq!(body, json!({}));
    }
}
