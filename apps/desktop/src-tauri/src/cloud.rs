//! Workspace-bound cloud operations and bounded, cancellable SSE handles.
//! The renderer cannot select an origin, HTTP method or arbitrary headers.
use crate::{
    Result, Session, check,
    operations::{Operation, Target, uuid},
};
use reqwest::{RequestBuilder, Response};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::WebviewWindow;
use tokio::sync::{Mutex, Notify, Semaphore};

const STREAM: &str = "STREAM_TRANSPORT_UNAVAILABLE";
static PREPARE_STREAMS: Semaphore = Semaphore::const_new(4);
static REQUESTS: Semaphore = Semaphore::const_new(8);

struct Slot {
    since: Instant,
    closed: Notify,
    body: Mutex<Option<Response>>,
}
#[derive(Default)]
pub struct Directory {
    pub(super) epoch: u64,
    pub(super) trace: Option<WebviewWindow>,
    pub(super) screenshot: Option<WebviewWindow>,
    handles: BTreeMap<String, Arc<Slot>>,
}
impl Directory {
    pub fn clear(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        if let Some(window) = self.trace.take() {
            let _ = window.destroy();
        }
        if let Some(window) = self.screenshot.take() {
            let _ = window.destroy();
        }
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
pub async fn cloud_request(
    window: WebviewWindow,
    session: Session<'_>,
    command: Operation,
) -> std::result::Result<Value, String> {
    check(&window)?;
    let _permit = REQUESTS.try_acquire().map_err(|_| "HOST_BUSY")?;
    let _bulk = command.bulk_slot()?;
    let text_type = command.text_type();
    let (epoch, target, retiring) = {
        let host = session.lock().await;
        (
            host.streams.epoch,
            Target::from(&*host),
            command.ends_session().then(|| host.token.clone()).flatten(),
        )
    };
    let builder = tokio::task::spawn_blocking(move || command.request(&target, false))
        .await
        .map_err(|_| STREAM)??;
    if session.lock().await.streams.epoch != epoch {
        return Err("WORKSPACE_DENIED".into());
    }
    let mut reply = send(builder).await?;
    let status = reply.status();
    // Revocation is effective when the service commits it. Even if reading
    // the body fails, close the old session, including in-flight streams.
    // Workspace changes keep the same token. A new login must survive.
    if status.is_success()
        && let Some(token) = retiring
    {
        let mut host = session.lock().await;
        if host.token.as_ref() != Some(&token) {
            return Err("WORKSPACE_DENIED".into());
        }
        host.forget_session();
        return Ok(json!({}));
    }
    let limit = if status.is_success() {
        if let Some(expected) = text_type {
            let mime = reply
                .headers()
                .get("content-type")
                .and_then(|h| h.to_str().ok())
                .and_then(|v| v.split(';').next());
            if mime != Some(expected) {
                return Err("INVALID_RESPONSE".into());
            }
            16 * 1024 * 1024
        } else {
            8 * 1024 * 1024
        }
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
    if text_type.is_some() {
        return String::from_utf8(bytes)
            .map(Value::String)
            .map_err(|_| "INVALID_RESPONSE".into());
    }
    serde_json::from_slice(&bytes).map_err(|_| "INVALID_RESPONSE".into())
}
#[tauri::command]
pub async fn cloud_open(
    window: WebviewWindow,
    session: Session<'_>,
    command: Operation,
    id: String,
) -> Result<String> {
    check(&window)?;
    let _bulk = command.bulk_slot()?;
    let preparing = PREPARE_STREAMS.try_acquire().map_err(|_| "STREAM_BUSY")?;
    let (target, slot) = {
        let mut host = session.lock().await;
        (Target::from(&*host), host.streams.reserve(&id)?)
    };
    let prepared = tokio::task::spawn_blocking(move || {
        let _permit = preparing;
        command.request(&target, true)
    })
    .await
    .unwrap_or(Err(STREAM));
    let builder = {
        let mut host = session.lock().await;
        if !host.streams.current(&id, &slot) {
            return Err(STREAM);
        }
        match prepared {
            Ok(b) => b,
            Err(e) => {
                host.streams.handles.remove(&id);
                return Err(e);
            }
        }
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
pub async fn cloud_pull(window: WebviewWindow, session: Session<'_>, id: String) -> Result<Value> {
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
pub async fn cloud_close(window: WebviewWindow, session: Session<'_>, id: String) -> Result<()> {
    check(&window)?;
    if let Some(slot) = session.lock().await.streams.handles.remove(&id) {
        slot.closed.notify_one();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Host;
    use reqwest::Method;
    use uuid::Uuid;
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
        let input = json!({
            "operation": "listAgentTurns",
            "params": {"workspaceId":host.selected,"sessionId":id},
            "query": {"page":1,"size":25,"q":"é & 中文"}
        });
        let build = |v: Value| {
            serde_json::from_value::<Operation>(v)
                .unwrap()
                .request(&Target::from(&host), false)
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
