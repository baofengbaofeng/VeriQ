//! Save only a named source, reusable input, private assistant or defect attachment from the selected workspace.
//! Preview returns verified bytes only. No paths, credentials or arbitrary URLs cross IPC.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum Download {
    #[serde(rename = "downloadLibraryFile")]
    LibraryFile { params: LibraryVersion },
    #[serde(rename = "downloadRequirementOriginal")]
    RequirementOriginal {
        params: Document,
        query: Option<Selection>,
    },
    #[serde(rename = "downloadAgentAttachment")]
    AgentAttachment { params: Assistant },
    #[serde(rename = "downloadDefectAttachment")]
    DefectAttachment { params: Defect },
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LibraryVersion {
    workspace_id: Uuid,
    version_id: Uuid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Document {
    workspace_id: Uuid,
    document_id: Uuid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Selection {
    attachment_id: Uuid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Defect {
    workspace_id: Uuid,
    defect_id: Uuid,
    attachment_id: Uuid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Assistant {
    workspace_id: Uuid,
    session_id: Uuid,
    turn_id: Uuid,
    attachment_id: Uuid,
}
impl Download {
    fn route(&self, selected: &str) -> Result<String> {
        uuid(selected)?;
        match self {
            Self::LibraryFile { params }
                if params.workspace_id.to_string() == selected && !params.version_id.is_nil() =>
            {
                Ok(format!("attachment-library/{}/content", params.version_id))
            }
            Self::RequirementOriginal { params, query }
                if params.workspace_id.to_string() == selected && !params.document_id.is_nil() =>
            {
                let mut route = format!("requirement-documents/{}/original", params.document_id);
                if let Some(file) = query {
                    if file.attachment_id.is_nil() {
                        return Err(DENIED);
                    }
                    route.push_str(&format!("?attachmentId={}", file.attachment_id));
                }
                Ok(route)
            }
            Self::AgentAttachment { params }
                if params.workspace_id.to_string() == selected
                    && !params.session_id.is_nil()
                    && !params.turn_id.is_nil()
                    && !params.attachment_id.is_nil() =>
            {
                Ok(format!(
                    "agent/sessions/{}/turns/{}/attachments/{}",
                    params.session_id, params.turn_id, params.attachment_id
                ))
            }
            Self::DefectAttachment { params }
                if params.workspace_id.to_string() == selected
                    && !params.defect_id.is_nil()
                    && !params.attachment_id.is_nil() =>
            {
                Ok(format!(
                    "test-defects/{}/attachments/{}",
                    params.defect_id, params.attachment_id
                ))
            }
            _ => Err(DENIED),
        }
    }
}

async fn grants(host: &Host, epoch: u64) -> Result<Value> {
    if host.streams.epoch != epoch {
        return Err(DENIED);
    }
    let me = host.identity().await?;
    let membership = me["workspaces"]
        .as_array()
        .and_then(|rows| rows.iter().find(|m| m["workspaceId"] == host.selected))
        .ok_or(DENIED)?;
    let rights = membership["permissions"]
        .as_array()
        .filter(|rights| rights.iter().any(|v| v == "download"))
        .ok_or(DENIED)?;
    Ok(serde_json::json!([me["accountId"], host.selected, rights]))
}

async fn receive(request: reqwest::RequestBuilder) -> Result<(Vec<u8>, String)> {
    let mut reply = veriq_telemetry::control_request(
        &veriq_telemetry::TraceContext::new(),
        "desktop.control",
        request,
    )
    .await
    .map_err(|_| DENIED)?;
    let h = reply.headers();
    if reply.status() != reqwest::StatusCode::OK
        || h.get("content-type")
            .is_none_or(|v| v != "application/octet-stream")
        || h.get("content-disposition")
            .is_none_or(|v| v != "attachment")
        || reply.content_length().is_some_and(|len| len > MAX as u64)
    {
        return Err(DENIED);
    }
    let checksum = h
        .get("content-digest")
        .and_then(|v| v.to_str().ok())
        .filter(|v| v.len() == 54)
        .ok_or(INVALID)?
        .to_owned();
    let mut bytes = Vec::new();
    while let Some(chunk) = reply.chunk().await.map_err(|_| INVALID)? {
        if chunk.len() > MAX - bytes.len() {
            return Err(INVALID);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok((bytes, checksum))
}

async fn verified(
    window: &WebviewWindow,
    session: &Session<'_>,
    epoch: u64,
    identity: &Value,
    route: String,
) -> Result<Vec<u8>> {
    let request = {
        let host = session.lock().await;
        check(window)?;
        if grants(&host, epoch).await? != *identity {
            return Err(DENIED);
        }
        host.client
            .get(format!(
                "{}/api/v1/workspaces/{}/{}",
                host.origin, host.selected, route
            ))
            .bearer_auth(host.token.as_ref().ok_or(DENIED)?)
            .timeout(std::time::Duration::from_secs(45))
    };
    let (bytes, checksum) = receive(request).await?;
    let bytes = tokio::task::spawn_blocking(move || {
        if format!("sha-256=:{}:", STANDARD.encode(Sha256::digest(&bytes))) != checksum {
            return Err(INVALID);
        }
        Ok(bytes)
    })
    .await
    .map_err(|_| INVALID)??;
    {
        let host = session.lock().await;
        check(window)?;
        if grants(&host, epoch).await? != *identity {
            return Err(DENIED);
        }
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn preview_download(
    window: WebviewWindow,
    session: Session<'_>,
    command: Download,
) -> Result<tauri::ipc::Response> {
    check(&window)?;
    let _permit = DIALOG.try_acquire().map_err(|_| "HOST_BUSY")?;
    let (epoch, identity, route) = {
        let host = session.lock().await;
        let route = command.route(&host.selected)?;
        let epoch = host.streams.epoch;
        (epoch, grants(&host, epoch).await?, route)
    };
    let bytes = verified(&window, &session, epoch, &identity, route).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn save_download(
    window: WebviewWindow,
    session: Session<'_>,
    command: Download,
) -> Result<()> {
    check(&window)?;
    let _permit = DIALOG.try_acquire().map_err(|_| "HOST_BUSY")?;
    let (epoch, identity, route) = {
        let host = session.lock().await;
        let route = command.route(&host.selected)?;
        let epoch = host.streams.epoch;
        (epoch, grants(&host, epoch).await?, route)
    };
    let Some(path) = choose(&window, "attachment".into()).await else {
        return Ok(());
    };
    let bytes = verified(&window, &session, epoch, &identity, route).await?;
    let (temp, path) =
        tokio::task::spawn_blocking(move || Result::Ok((stage(&path, &bytes)?, path)))
            .await
            .map_err(|_| DENIED)??;
    let host = session.lock().await;
    check(&window)?;
    if grants(&host, epoch).await? != identity {
        return Err(DENIED);
    }
    temp.persist_noclobber(path).map_err(|_| DENIED)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_declared_identifiers_in_the_selected_workspace_are_accepted() {
        let w = Uuid::new_v4().to_string();
        let id = Uuid::new_v4();
        let file = Uuid::new_v4();
        let turn = Uuid::new_v4();
        let mut input = json!({
            "operation": "downloadAgentAttachment",
            "params": {
                "workspaceId": w,
                "sessionId": id,
                "turnId": turn,
                "attachmentId": file
            }
        });
        let command: Download = serde_json::from_value(input.clone()).unwrap();
        assert_eq!(
            command.route(&w).unwrap(),
            format!("agent/sessions/{id}/turns/{turn}/attachments/{file}")
        );
        assert!(command.route(&file.to_string()).is_err());
        input["params"]["turnId"] = json!(Uuid::nil());
        assert!(
            serde_json::from_value::<Download>(input)
                .unwrap()
                .route(&w)
                .is_err()
        );
        let library: Download = serde_json::from_value(
            json!({"operation":"downloadLibraryFile","params":{"workspaceId":w,"versionId":file}}),
        )
        .unwrap();
        assert_eq!(
            library.route(&w).unwrap(),
            format!("attachment-library/{file}/content")
        );
        assert!(library.route(&id.to_string()).is_err());
        let mut input = json!({
            "operation": "downloadRequirementOriginal",
            "params": {"workspaceId":w,"documentId":id},
            "query": {"attachmentId":file}
        });
        let command: Download = serde_json::from_value(input.clone()).unwrap();
        assert_eq!(
            command.route(&w).unwrap(),
            format!("requirement-documents/{id}/original?attachmentId={file}")
        );
        assert!(command.route(&file.to_string()).is_err());
        input["query"]["extra"] = json!(true);
        assert!(serde_json::from_value::<Download>(input).is_err());
        let mut input = json!({
            "operation": "downloadDefectAttachment",
            "params": {"workspaceId":w,"defectId":id,"attachmentId":file}
        });
        let command: Download = serde_json::from_value(input.clone()).unwrap();
        assert_eq!(
            command.route(&w).unwrap(),
            format!("test-defects/{id}/attachments/{file}")
        );
        input["path"] = json!("untrusted");
        assert!(serde_json::from_value::<Download>(input).is_err());
    }
}
