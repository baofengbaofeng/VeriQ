//! Workspace-bound model operations and bounded, cancellable SSE handles.
//! The renderer cannot select an origin, HTTP method or arbitrary headers.
use crate::{Host, Result, Session, check};
use reqwest::{Method, RequestBuilder, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::WebviewWindow;
use tokio::sync::{Mutex, Notify, Semaphore};
use uuid::Uuid;

const INVALID: &str = "INVALID_QUERY";
const DENIED: &str = "HOST_OPERATION_UNAVAILABLE";
const STREAM: &str = "STREAM_TRANSPORT_UNAVAILABLE";
static REQUESTS: Semaphore = Semaphore::const_new(8);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Operation {
    operation: String,
    params: BTreeMap<String, String>,
    #[serde(default)]
    query: BTreeMap<String, Value>,
    data: Option<Value>,
    agent_form_turn_id: Option<String>,
}
fn uuid(v: &str) -> Result<&str> {
    if !Uuid::parse_str(v).is_ok_and(|id| !id.is_nil() && id.to_string() == v) {
        return Err(INVALID);
    }
    Ok(v)
}

impl Operation {
    fn request(&self, host: &Host, stream: bool) -> Result<RequestBuilder> {
        let op = self.operation.as_str();
        if stream != (op == "streamAgentTurn") {
            return Err(DENIED);
        }
        let workspace = self.params.get("workspaceId").ok_or(INVALID)?;
        if uuid(workspace)? != host.selected {
            return Err("WORKSPACE_DENIED");
        }
        let (method, path) = match op {
            "getAgentSettings" => ("GET", "agent/settings"),
            "updateAgentSettings" => ("PUT", "agent/settings"),
            "listAgentSessions" => ("GET", "agent/sessions"),
            "createAgentSession" => ("POST", "agent/sessions"),
            "getAgentSession" => ("GET", "agent/sessions/:sessionId"),
            "archiveAgentSession" => ("DELETE", "agent/sessions/:sessionId"),
            "renameAgentSession" => ("PATCH", "agent/sessions/:sessionId"),
            "listAgentTurns" => ("GET", "agent/sessions/:sessionId/turns"),
            "getAgentTurn" => ("GET", "agent/sessions/:sessionId/turns/:turnId"),
            "confirmAgentTurn" => ("POST", "agent/sessions/:sessionId/turns/:turnId/confirm"),
            "submitAgentTurn" => ("POST", "agent/sessions/:sessionId/turns"),
            "streamAgentTurn" => ("POST", "agent/sessions/:sessionId/turns/stream"),
            "listAgentTasks" => ("GET", "agent/sessions/:sessionId/tasks"),
            "createAgentTask" => ("POST", "agent/sessions/:sessionId/tasks"),
            "stopAgentTask" => ("POST", "agent/sessions/:sessionId/tasks/:taskId/stop"),
            "listProviders" => ("GET", "ai/providers"),
            "createProvider" => ("POST", "ai/providers"),
            "getProvider" => ("GET", "ai/providers/:providerId"),
            "updateProvider" => ("PUT", "ai/providers/:providerId"),
            "deleteProvider" => ("DELETE", "ai/providers/:providerId"),
            "testProvider" => ("POST", "ai/providers/:providerId/connection-tests"),
            "previewAiContext" => ("POST", "ai/context"),
            "generateDraft" => ("POST", "ai/generations"),
            "listGenerations" => ("GET", "ai/generations"),
            "getGenerationUsage" => ("GET", "ai/generations/usage"),
            "getGeneration" => ("GET", "ai/generations/:generationId"),
            "reviewGeneration" => ("POST", "ai/generations/:generationId/review"),
            "cancelGeneration" => ("POST", "ai/generations/:generationId/cancel"),
            _ => return Err(DENIED),
        };
        let mut url = format!("{}/api/v1/workspaces/{workspace}", host.origin);
        let mut count = 1;
        for segment in path.split('/') {
            url.push('/');
            if let Some(name) = segment.strip_prefix(':') {
                count += 1;
                url.push_str(uuid(self.params.get(name).ok_or(INVALID)?)?);
            } else {
                url.push_str(segment);
            }
        }
        if self.params.len() != count {
            return Err(INVALID);
        }
        let expects_body = matches!(method, "POST" | "PUT" | "PATCH")
            && !matches!(
                op,
                "cancelGeneration" | "stopAgentTask" | "confirmAgentTurn"
            );
        if expects_body != self.data.is_some()
            || self
                .data
                .as_ref()
                .is_some_and(|body| !body.is_object() || body.to_string().len() > 131072)
        {
            return Err(INVALID);
        }
        let mut query = Vec::new();
        for (key, value) in &self.query {
            let allowed = match op {
                "listAgentSessions" => "page size q archived",
                "listAgentTurns" => "page size q",
                "listAgentTasks" => "page size q runId",
                "listProviders" => "page size q adapter enabled sort",
                "listGenerations" => {
                    "page size q sort status statuses purpose caller actorId fromAt toAt costMin costMax period"
                }
                "getGenerationUsage" => {
                    "q status statuses purpose caller actorId fromAt toAt costMin costMax period"
                }
                _ => "",
            };
            if !allowed.split_whitespace().any(|name| key == name) {
                return Err(INVALID);
            }
            let raw = match value {
                Value::String(s) => s.clone(),
                Value::Number(n) if n.is_u64() => n.to_string(),
                Value::Bool(b) => b.to_string(),
                Value::Array(items)
                    if matches!(key.as_str(), "adapter" | "purpose" | "statuses")
                        && items.len() <= 8 =>
                {
                    items
                        .iter()
                        .map(|v| v.as_str().ok_or(INVALID))
                        .collect::<Result<Vec<_>>>()?
                        .join(",")
                }
                _ => return Err(INVALID),
            };
            if raw.len() > 512 || raw.chars().any(char::is_control) {
                return Err(INVALID);
            }
            match key.as_str() {
                "size" if !raw.parse::<u32>().is_ok_and(|n| (1..=100).contains(&n)) => {
                    return Err(INVALID);
                }
                "page"
                    if !raw
                        .parse::<u32>()
                        .is_ok_and(|n| (1..=1_000_000).contains(&n)) =>
                {
                    return Err(INVALID);
                }
                "actorId" | "runId" => {
                    uuid(&raw)?;
                }
                _ => {}
            }
            query.push((key, raw));
        }
        let mut builder = host
            .client
            .request(
                Method::from_bytes(method.as_bytes()).map_err(|_| INVALID)?,
                url,
            )
            .bearer_auth(host.token.as_ref().ok_or("SIGNED_OUT")?)
            .timeout(Duration::from_secs(80));
        if !query.is_empty() {
            builder = builder.query(&query);
        }
        if let Some(data) = &self.data {
            builder = builder.json(data);
        }
        if let Some(id) = &self.agent_form_turn_id {
            if !matches!(op, "createProvider" | "updateProvider" | "deleteProvider") {
                return Err(DENIED);
            }
            builder = builder.header("X-VeriQ-Agent-Form", uuid(id)?);
        }
        Ok(builder)
    }
}

struct Slot {
    since: Instant,
    closed: Notify,
    body: Mutex<Option<Response>>,
}
#[derive(Default)]
pub struct Directory {
    epoch: u64,
    handles: BTreeMap<String, Arc<Slot>>,
}
impl Directory {
    pub fn clear(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        for (_, slot) in std::mem::take(&mut self.handles) {
            slot.closed.notify_one();
        }
    }
    fn reserve(&mut self, id: &str) -> Result<Arc<Slot>> {
        uuid(id)?;
        self.handles.retain(|_, slot| {
            let active = slot.since.elapsed() < Duration::from_secs(85);
            if !active {
                slot.closed.notify_one();
            }
            active
        });
        if self.handles.len() >= 4 || self.handles.contains_key(id) {
            return Err("STREAM_BUSY");
        }
        let slot = Arc::new(Slot {
            since: Instant::now(),
            closed: Notify::new(),
            body: Mutex::new(None),
        });
        self.handles.insert(id.to_owned(), slot.clone());
        Ok(slot)
    }
    fn current(&self, id: &str, slot: &Arc<Slot>) -> bool {
        self.handles
            .get(id)
            .is_some_and(|held| Arc::ptr_eq(held, slot))
    }
}
async fn send(builder: RequestBuilder) -> Result<Response> {
    veriq_telemetry::control_request(
        &veriq_telemetry::TraceContext::new(),
        "desktop.control",
        builder,
    )
    .await
    .map_err(|_| STREAM)
}
// Keep the existing renderer's API error vocabulary without exporting server messages or details.
fn http_error(status: u16, body: &[u8]) -> String {
    if (400..600).contains(&status)
        && let Ok(value) = serde_json::from_slice::<Value>(body)
        && let Some(code) = value["code"].as_str()
        && (1..=80).contains(&code.len())
        && code.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
    {
        return format!("HOST_HTTP_{status} {code}");
    }
    "HOST_DENIED".into()
}

#[tauri::command]
pub async fn assistant_request(
    window: WebviewWindow,
    session: Session<'_>,
    command: Operation,
) -> std::result::Result<Value, String> {
    check(&window)?;
    let _permit = REQUESTS.try_acquire().map_err(|_| "HOST_BUSY")?;
    let (epoch, builder) = {
        let host = session.lock().await;
        (host.streams.epoch, command.request(&host, false)?)
    };
    let mut reply = send(builder).await?;
    let status = reply.status();
    let limit = if status.is_success() {
        8 * 1024 * 1024
    } else {
        8192
    };
    let mut bytes = vec![];
    while let Some(chunk) = reply.chunk().await.map_err(|_| STREAM)? {
        if bytes.len() + chunk.len() > limit {
            return Err("INVALID_RESPONSE".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if session.lock().await.streams.epoch != epoch {
        return Err("WORKSPACE_DENIED".into());
    }
    if !status.is_success() {
        return Err(http_error(status.as_u16(), &bytes));
    }
    serde_json::from_slice(&bytes).map_err(|_| "INVALID_RESPONSE".into())
}
#[tauri::command]
pub async fn assistant_open(
    window: WebviewWindow,
    session: Session<'_>,
    command: Operation,
    id: String,
) -> Result<String> {
    check(&window)?;
    let (builder, slot) = {
        let mut host = session.lock().await;
        (command.request(&host, true)?, host.streams.reserve(&id)?)
    };
    let reply = tokio::select! {
    _=slot.closed.notified()=>return Err(STREAM),
    result=send(builder)=>result
    };
    let mut host = session.lock().await;
    if !host.streams.current(&id, &slot) {
        return Err(STREAM);
    }
    match reply {
        Ok(res)
            if res.status().is_success()
                && res
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|s| s.starts_with("text/event-stream")) =>
        {
            *slot.body.try_lock().map_err(|_| STREAM)? = Some(res);
            Ok(id)
        }
        _ => {
            host.streams.handles.remove(&id);
            Err(STREAM)
        }
    }
}
#[tauri::command]
pub async fn assistant_pull(
    window: WebviewWindow,
    session: Session<'_>,
    id: String,
) -> Result<Value> {
    check(&window)?;
    let slot = session
        .lock()
        .await
        .streams
        .handles
        .get(&id)
        .cloned()
        .ok_or(STREAM)?;
    let mut body = slot.body.try_lock().map_err(|_| "STREAM_BUSY")?;
    let response = body.as_mut().ok_or(STREAM)?;
    let chunk = tokio::select! {
    _=slot.closed.notified()=>return Err(STREAM),
    next=response.chunk()=>next
    };
    let mut host = session.lock().await;
    if !host.streams.current(&id, &slot) {
        return Err(STREAM);
    }
    match chunk {
        Ok(Some(bytes)) if bytes.len() <= 262144 => {
            Ok(json!({"done":false,"bytes":bytes.as_ref()}))
        }
        Ok(None) => {
            host.streams.handles.remove(&id);
            Ok(json!({"done":true}))
        }
        _ => {
            host.streams.handles.remove(&id);
            Err(STREAM)
        }
    }
}
#[tauri::command]
pub async fn assistant_close(
    window: WebviewWindow,
    session: Session<'_>,
    id: String,
) -> Result<()> {
    check(&window)?;
    if let Some(slot) = session.lock().await.streams.handles.remove(&id) {
        slot.closed.notify_one();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn handles_are_bounded_and_reuse_does_not_authorize_an_old_pull() {
        let mut d = Directory::default();
        let key = Uuid::new_v4().to_string();
        let first = d.reserve(&key).unwrap();
        assert!(d.reserve(&key).is_err());
        for _ in 0..3 {
            d.reserve(&Uuid::new_v4().to_string()).unwrap();
        }
        assert!(d.reserve(&Uuid::new_v4().to_string()).is_err());
        d.clear();
        let next = d.reserve(&key).unwrap();
        assert!(!d.current(&key, &first) && d.current(&key, &next));
    }
    #[test]
    fn host_failures_only_expose_bounded_error_codes() {
        let denied = br#"{"code":"AI_PROVIDER_DISABLED","message":"secret"}"#;
        assert_eq!(
            http_error(409, denied),
            "HOST_HTTP_409 AI_PROVIDER_DISABLED"
        );
        assert_eq!(http_error(302, denied), "HOST_DENIED");
        assert_eq!(http_error(401, br#"{"code":"A\nSECRET"}"#), "HOST_DENIED");
        assert_eq!(http_error(500, b"invalid"), "HOST_DENIED");
    }
    #[tokio::test]
    async fn private_directory_actions_are_finite_and_bounded() {
        let mut host = Host::new(false).unwrap();
        host.selected = Uuid::new_v4().to_string();
        host.token = Some("fake-test-token".into());
        let id = Uuid::new_v4().to_string();
        let input = json!({"operation":"listAgentTurns","params":{"workspaceId":host.selected,"sessionId":id},"query":{"page":1,"size":25,"q":"é & 中文"}});
        let build = |v: Value| {
            serde_json::from_value::<Operation>(v)
                .unwrap()
                .request(&host, false)
        };
        let request = build(input.clone()).unwrap().build().unwrap();
        assert_eq!(request.method(), Method::GET);
        assert!(
            request
                .url()
                .path()
                .ends_with(&format!("/agent/sessions/{id}/turns"))
        );
        assert!(
            request
                .url()
                .query_pairs()
                .any(|(k, v)| k == "q" && v == "é & 中文")
        );
        for (path, value) in [
            ("/operation", json!("send")),
            ("/operation", json!("streamAgentTurn")),
            ("/params/sessionId", json!("../account")),
            ("/params/workspaceId", json!(Uuid::new_v4().to_string())),
            ("/query/size", json!(101)),
            ("/query/q", json!(["a", "b"])),
        ] {
            let mut bad = input.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(build(bad).is_err());
        }
        let mut bad = input;
        bad["query"]["url"] = json!("https://example.test");
        assert!(build(bad).is_err());
    }
}
