//! Optional OTLP/HTTP JSON exporter. One queue, one worker and one connection
//! pool per API process. Slow collectors never occupy a request permit.
use anyhow::{Result, ensure};
use reqwest::{Client, Url};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::mpsc;
use veriq_telemetry::TraceContext;

#[derive(Clone)]
pub(super) struct Export {
    spans: mpsc::Sender<Span>,
    lost: Arc<AtomicU64>,
}
struct Span {
    trace: TraceContext,
    route: &'static str,
    status: u16,
    end: u128,
    duration: u128,
}
fn endpoint(value: &str) -> Result<Url> {
    let url = Url::parse(value).map_err(|_| anyhow::anyhow!("invalid OTLP endpoint"))?;
    ensure!(
        (url.scheme() == "https"
            || (url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "[::1]"))))
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.path() == "/v1/traces",
        "invalid OTLP endpoint"
    );
    Ok(url)
}
impl Span {
    fn encode(&self) -> Value {
        json!({"traceId":self.trace.trace_id(),"spanId":self.trace.span_id(),
            "name":self.route,"kind":2,
            "startTimeUnixNano":self.end.saturating_sub(self.duration).to_string(),
            "endTimeUnixNano":self.end.to_string(),
            "attributes":[{"key":"http.route","value":{"stringValue":self.route}},
                {"key":"http.response.status_code","value":{"intValue":self.status.to_string()}}],
            "status":{"code":if self.status>=500 {2}else{0}}})
    }
}
impl Export {
    pub(super) fn configured(stop: &super::shutdown::Shutdown) -> Result<Option<Self>> {
        match std::env::var("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") {
            Ok(value) => Ok(Some(Self::tracked(
                endpoint(&value)?,
                Some(stop.enter().map_err(|_| anyhow::anyhow!("Stopping"))?),
            )?)),
            Err(std::env::VarError::NotPresent) => Ok(None),
            Err(_) => anyhow::bail!("invalid OTLP endpoint"),
        }
    }
    #[cfg(test)]
    fn start(url: Url) -> Result<Self> {
        Self::tracked(url, None)
    }
    fn tracked(url: Url, admission: Option<super::shutdown::Admission>) -> Result<Self> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .pool_max_idle_per_host(1)
            .pool_idle_timeout(Duration::from_secs(60))
            .timeout(Duration::from_secs(3))
            .build()?;
        let (spans, mut rx) = mpsc::channel::<Span>(1024);
        let lost = Arc::new(AtomicU64::new(0));
        let failures = lost.clone();
        tokio::spawn(async move {
            let _admission = admission;
            let mut batch = Vec::with_capacity(64);
            while rx.recv_many(&mut batch, 64).await > 0 {
                let count = batch.len();
                let body = json!({"resourceSpans":[{
                    "resource":{"attributes":[{"key":"service.name","value":{"stringValue":"veriq-server"}}]},
                    "scopeSpans":[{
                        "scope": {"name":"veriq.control"},
                        "spans": batch.drain(..).map(|s|s.encode()).collect::<Vec<_>>()
                    }]
                }]});
                let sent = async {
                    let mut res = client.post(url.clone()).json(&body).send().await.ok()?;
                    if !res.status().is_success() {
                        return None;
                    }
                    let mut bytes = Vec::new();
                    while let Some(chunk) = res.chunk().await.ok()? {
                        if bytes.len() + chunk.len() > 8192 {
                            return None;
                        }
                        bytes.extend_from_slice(&chunk);
                    }
                    if bytes.is_empty() {
                        return Some(0);
                    }
                    let reply = serde_json::from_slice::<Value>(&bytes).ok()?;
                    let rejected = &reply["partialSuccess"]["rejectedSpans"];
                    if rejected.is_null() {
                        Some(0)
                    } else {
                        rejected
                            .as_u64()
                            .or_else(|| rejected.as_str()?.parse().ok())
                    }
                }
                .await;
                failures.fetch_add(
                    sent.unwrap_or(count as u64).min(count as u64),
                    Ordering::Relaxed,
                );
                if sent.is_none() {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            }
        });
        Ok(Self { spans, lost })
    }
    pub(super) fn record(
        &self,
        trace: &TraceContext,
        route: &'static str,
        status: u16,
        duration: Duration,
    ) {
        let end = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        if self
            .spans
            .try_send(Span {
                trace: trace.clone(),
                route,
                status,
                end,
                duration: duration.as_nanos(),
            })
            .is_err()
        {
            self.lost.fetch_add(1, Ordering::Relaxed);
        }
    }
    pub(super) fn lost(&self) -> u64 {
        self.lost.load(Ordering::Relaxed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_and_remote_cleartext_are_out_of_scope() {
        for url in [
            "http://example.org/v1/traces",
            "https://user@collector/v1/traces",
            "https://collector/v1/traces?token=1",
            "file:///v1/traces",
            "http://127.0.0.1:3000/login",
        ] {
            assert!(endpoint(url).is_err());
        }
        assert!(endpoint("https://collector/v1/traces").is_ok());
    }
    #[tokio::test]
    async fn saturation_does_not_wait_for_a_collector() {
        let (spans, _blocked) = mpsc::channel(1);
        let export = Export {
            spans,
            lost: Arc::default(),
        };
        for _ in 0..50 {
            export.record(&TraceContext::new(), "/api/v1/me", 200, Duration::ZERO);
        }
        assert_eq!(export.lost(), 49);
    }
    #[tokio::test]
    async fn collector_receives_only_trace_ids_and_static_routes_over_one_connection() {
        use axum::{Json, Router, extract::ConnectInfo, routing::post};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = endpoint(&format!(
            "http://{}/v1/traces",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let (tx, mut rx) = mpsc::channel(4);
        let app = Router::new().route(
            "/v1/traces",
            post(
                move |ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
                      Json(body): Json<Value>| {
                    let tx = tx.clone();
                    async move {
                        tx.send((peer, body)).await.unwrap();
                        Json(json!({"partialSuccess":{"rejectedSpans":"1"}}))
                    }
                },
            ),
        );
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap()
        });
        let export = Export::start(url).unwrap();
        let mut first = None;
        for n in 1..=2 {
            let trace = TraceContext::inbound(None, None, "sensitive-id");
            export.record(&trace, "/api/v1/me", 503, Duration::from_millis(5));
            let (peer, body) = tokio::time::timeout(Duration::from_secs(4), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(*first.get_or_insert(peer), peer);
            assert!(!body.to_string().contains("sensitive-id"));
            let span = &body["resourceSpans"][0]["scopeSpans"][0]["spans"][0];
            assert_eq!(span["traceId"], trace.trace_id());
            assert_eq!(span["spanId"], trace.span_id());
            assert_eq!(span["status"]["code"], 2);
            tokio::time::timeout(Duration::from_secs(2), async {
                while export.lost() != n {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
        }
        task.abort();
    }
}
