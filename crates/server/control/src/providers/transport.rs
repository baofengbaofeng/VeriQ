//! Workspace providers use their configured endpoint, including intranet routes.
//! Resolve once at connect time and keep the workspace in the pool identity.
use super::*;
use reqwest::{Client, Url};
use std::{collections::VecDeque, net::IpAddr, sync::Mutex};
use tokio::sync::Semaphore;
#[derive(Clone, PartialEq)]
/// A workspace-scoped routing decision that contains no credentials. Acquiring a lease selects the
/// adapter path and client. The credential is supplied only when constructing the individual request.
pub(super) struct Target {
    workspace_id: String,
    adapter: String,
    base: String,
}

/// Check both the original spelling and the parsed URL. Parsing alone can normalize dot segments and
/// separators before validation sees them. The base must leave the adapter free to append a fixed path
/// without inheriting query parameters.
pub(super) fn endpoint(base: &str) -> Result<Url> {
    let url = Url::parse(base).map_err(|_| INVALID)?;
    checked(
        base.split_once("://").is_some_and(|(scheme, rest)| {
            matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https")
                && !rest.starts_with('/')
        }) && url.host_str().is_some()
            && !base.contains(['?', '#', '@', '%', '\\'])
            && !base.split('/').any(|s| matches!(s, "." | ".."))
            && base.bytes().all(|b| b.is_ascii_graphic())
            && url.port() != Some(0),
        INVALID,
    )?;
    Ok(url)
}
/// Validate literal addresses immediately. Hostnames remain unresolved until the client opens a
/// connection, where the resolver filters the actual addresses offered to the connector.
pub(super) fn approved(wid: &str, cfg: &Value) -> Result<Target> {
    let base = cfg["baseURL"].as_str().ok_or(INVALID)?;
    let url = endpoint(base)?;
    if let Ok(ip) = url
        .host_str()
        .ok_or(INVALID)?
        .trim_matches(['[', ']'])
        .parse::<IpAddr>()
    {
        checked(usable_address(ip), Fault(403, "AI_ENDPOINT_DENIED"))?;
    }
    Ok(Target {
        workspace_id: wid.into(),
        adapter: cfg["adapter"].as_str().ok_or(INVALID)?.into(),
        base: base.into(),
    })
}

/// Apply one address policy to literals and DNS results, including IPv4 addresses embedded in IPv6.
/// Workspace providers may run on private networks. Link-local and multicast destinations are outside
/// this contract.
fn usable_address(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v) => !v.is_link_local() && !matches!(v.octets(), [0, ..] | [224..=255, ..]),
        IpAddr::V6(v) => !v.is_unicast_link_local() && !v.is_multicast() && !v.is_unspecified(),
    }
}
// Only fixed diagnostic codes may cross the transport boundary. Never include
// a resolver error, address, credential, response body or URL in a receipt.
#[derive(Debug)]
struct DnsFailure(&'static str);
impl std::fmt::Display for DnsFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for DnsFailure {}

/// Pass only usable addresses to the connector. A mixed answer can still succeed, while an empty answer
/// and an entirely restricted answer produce distinct diagnostics for the administrator.
fn provider_answers(
    answers: impl IntoIterator<Item = std::net::SocketAddr>,
) -> std::result::Result<reqwest::dns::Addrs, Box<dyn std::error::Error + Send + Sync>> {
    let mut allowed = Vec::new();
    let mut blocked = None;
    for addr in answers {
        let ip = addr.ip().to_canonical();
        if usable_address(ip) {
            allowed.push(addr);
        } else {
            blocked = Some("AI_DNS_RESTRICTED");
        }
    }
    if allowed.is_empty() {
        return Err(DnsFailure(blocked.unwrap_or("AI_DNS_FAILED")).into());
    }
    Ok(Box::new(allowed.into_iter()))
}

struct ProviderDns;
impl reqwest::dns::Resolve for ProviderDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let answers = tokio::net::lookup_host((name.as_str(), 0))
                .await
                .map_err(|_| DnsFailure("AI_DNS_FAILED"))?;
            provider_answers(answers)
        })
    }
}

pub(super) fn request_failure(error: &reqwest::Error) -> &'static str {
    use std::{error::Error, io::ErrorKind};
    if error.is_timeout() {
        return if error.is_connect() {
            "AI_PROVIDER_CONNECT_TIMEOUT"
        } else {
            "AI_PROVIDER_TIMEOUT"
        };
    }
    let mut cause = error.source();
    while let Some(source) = cause {
        if let Some(dns) = source.downcast_ref::<DnsFailure>() {
            return dns.0;
        }
        if error.is_connect()
            && let Some(io) = source.downcast_ref::<std::io::Error>()
        {
            match io.kind() {
                ErrorKind::ConnectionRefused => return "AI_PROVIDER_REFUSED",
                // The rustls connector reports invalid handshake data before HTTP.
                ErrorKind::InvalidData | ErrorKind::UnexpectedEof => return "AI_PROVIDER_TLS",
                _ => {}
            }
        }
        cause = source.source();
    }
    if error.is_builder() {
        "AI_KEY_INVALID"
    } else if error.is_connect() {
        "AI_PROVIDER_CONNECT"
    } else {
        "AI_PROVIDER_INTERRUPTED"
    }
}

// Only errors from request construction, resolution or connection establishment
// prove that this HTTP request could not have reached the provider.
pub(super) fn unsent(code: &str) -> bool {
    matches!(
        code,
        "AI_KEY_INVALID"
            | "AI_DNS_FAILED"
            | "AI_DNS_BENCHMARK"
            | "AI_DNS_RESTRICTED"
            | "AI_PROVIDER_REFUSED"
            | "AI_PROVIDER_CONNECT"
            | "AI_PROVIDER_CONNECT_TIMEOUT"
            | "AI_PROVIDER_TLS"
    )
}

fn status_failure(status: reqwest::StatusCode) -> &'static str {
    match status.as_u16() {
        300..=399 => "AI_PROVIDER_REDIRECT",
        400 | 422 => "AI_PROVIDER_REQUEST",
        401 => "AI_PROVIDER_AUTH",
        402 => "AI_PROVIDER_PAYMENT",
        403 => "AI_PROVIDER_FORBIDDEN",
        404 => "AI_PROVIDER_NOT_FOUND",
        405 => "AI_PROVIDER_METHOD",
        408 | 504 => "AI_PROVIDER_TIMEOUT",
        429 => "AI_PROVIDER_RATE_LIMIT",
        500..=599 => "AI_PROVIDER_UNAVAILABLE",
        _ => "AI_PROVIDER_REJECTED",
    }
}

// Only read short structured codes to distinguish an absent model from
// a missing route and exhausted quota from temporary throttling.
async fn provider_failure(res: &mut reqwest::Response) -> Option<&'static str> {
    let mut raw = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if raw.len() + chunk.len() > 8192 {
            return None;
        }
        raw.extend_from_slice(&chunk);
    }
    let body: Value = serde_json::from_slice(&raw).ok()?;
    let error = &body["error"];
    match error["code"].as_str().or_else(|| error["type"].as_str())? {
        "model_not_found" => Some("AI_PROVIDER_MODEL"),
        "insufficient_quota" => Some("AI_PROVIDER_QUOTA"),
        _ => None,
    }
}

/// Separate connection reuse from admission control. Clients belong to one workspace, adapter and base
/// URL, while the concurrency limit covers every client reaching the same origin in this process.
struct Pool {
    key: Vec<u8>,
    origin: String,
    client: Client,
}
static POOLS: Mutex<VecDeque<Arc<Pool>>> = Mutex::new(VecDeque::new());
static CAP: Semaphore = Semaphore::const_new(8);
/// Own one global permit and one reference counted against the origin. Dropping a failed or cancelled
/// exchange releases both without requiring an explicit completion callback.
pub(super) struct Lease {
    pool: Arc<Pool>,
    _permit: tokio::sync::SemaphorePermit<'static>,
    url: String,
    anthropic: bool,
}
impl Target {
    /// Try to reserve HTTP capacity without suspending the SQL transaction that is preparing a request.
    /// Contention returns a busy error before the caller commits a model reservation.
    pub(super) fn acquire(self) -> Result<Lease> {
        let permit = CAP.try_acquire().map_err(|_| BUSY)?;
        let parsed = endpoint(&self.base)?;
        let origin = parsed.origin().ascii_serialization();
        let key = digest(json!([self.workspace_id, self.adapter, self.base]).to_string());
        let mut pools = POOLS.lock().map_err(|_| BUSY)?;
        // Each cached pool contributes one reference owned by the deque. Count only additional
        // references as active leases. This relies on keeping pool handles private to the cache and its
        // borrowers.
        let active: usize = pools
            .iter()
            .filter(|p| p.origin == origin)
            .map(|p| Arc::strong_count(p) - 1)
            .sum();
        checked(active < 4, BUSY)?;
        let pool = if let Some(i) = pools.iter().position(|p| p.key == key) {
            pools.remove(i).ok_or(BUSY)?
        } else {
            // The selected endpoint is the credential destination. Keep proxy discovery and redirects
            // disabled, and leave retry decisions to the operation that owns the billing record.
            let builder = Client::builder()
                .dns_resolver(Arc::new(ProviderDns))
                .https_only(parsed.scheme() == "https")
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .timeout(Duration::from_secs(60))
                .connect_timeout(Duration::from_secs(5))
                .pool_idle_timeout(Duration::from_secs(60))
                .pool_max_idle_per_host(4);
            let client = builder.build().map_err(|_| BUSY)?;
            // Evict the oldest idle client. Removing an active one would hide its outstanding leases
            // from future origin counts and allow the limit to be exceeded.
            if pools.len() >= 16 {
                let index = pools
                    .iter()
                    .position(|p| Arc::strong_count(p) == 1)
                    .ok_or(BUSY)?;
                pools.remove(index);
            }
            Arc::new(Pool {
                key,
                origin,
                client,
            })
        };
        pools.push_back(pool.clone());
        let anthropic = self.adapter == "ANTHROPIC";
        let url = format!(
            "{}/{}",
            self.base.trim_end_matches('/'),
            if anthropic {
                "messages"
            } else {
                "chat/completions"
            }
        );
        Ok(Lease {
            pool,
            _permit: permit,
            url,
            anthropic,
        })
    }
}
/// Normalize both adapters to a text payload and signed usage counts. The caller still checks the counts
/// against its own reserved bounds and validates the text for the requested purpose.
pub(super) struct Reply {
    pub text: String,
    pub input: i64,
    pub output: i64,
}
impl Lease {
    /// Keep capacity until the complete response has been read. Releasing the permit at header arrival
    /// would allow arbitrarily many slow response bodies to accumulate.
    pub(super) async fn invoke_checked(
        self,
        key: &str,
        body: Value,
        connection_test: bool,
    ) -> std::result::Result<Reply, &'static str> {
        let mut res = self.send(key, &body, connection_test).await?;
        self.read_reply(&mut res).await
    }

    /// Apply the credential for this adapter and check the captured settings immediately before
    /// dispatch. Streaming callers retain the lease while consuming the returned response.
    pub(super) async fn send(
        &self,
        key: &str,
        body: &Value,
        diagnostics: bool,
    ) -> std::result::Result<reqwest::Response, &'static str> {
        let request = self.pool.client.post(&self.url).json(body);
        let request = if self.anthropic {
            let mut value =
                reqwest::header::HeaderValue::from_str(key).map_err(|_| "AI_KEY_INVALID")?;
            value.set_sensitive(true);
            request
                .header("x-api-key", value)
                .header("anthropic-version", "2023-06-01")
        } else {
            request.bearer_auth(key)
        };
        if !veriq_settings::current().await {
            return Err("AI_PROVIDER_CHANGED");
        }
        let mut res = request.send().await.map_err(|e| request_failure(&e))?;
        if !res.status().is_success() {
            // Only connection diagnostics need details beyond the HTTP status. Bound that extra read
            // separately so a stalled error body cannot delay an otherwise complete failure decision.
            if diagnostics
                && matches!(res.status().as_u16(), 400 | 404 | 429)
                && let Ok(Some(code)) =
                    tokio::time::timeout(Duration::from_secs(1), provider_failure(&mut res)).await
            {
                return Err(code);
            }
            return Err(status_failure(res.status()));
        }
        Ok(res)
    }

    /// Limit cumulative bytes even on chunked responses with no declared length. A missing text field
    /// can still carry usable billing counts. Leave content rejection to the operation-specific parser.
    async fn read_reply(
        &self,
        res: &mut reqwest::Response,
    ) -> std::result::Result<Reply, &'static str> {
        let mut raw = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| request_failure(&e))? {
            if raw.len() + chunk.len() > 1048576 {
                return Err("AI_RESPONSE_LIMIT");
            }
            raw.extend_from_slice(&chunk);
        }
        let v: Value = serde_json::from_slice(&raw).map_err(|_| "AI_INVALID_JSON")?;
        // The two adapters name usage differently. Require the matching fields instead of inferring
        // token counts from generated text, which omits the prompt and may omit other billed work.
        let (text, input, output) = if self.anthropic {
            (&v["content"][0]["text"], "input_tokens", "output_tokens")
        } else {
            (
                &v["choices"][0]["message"]["content"],
                "prompt_tokens",
                "completion_tokens",
            )
        };
        if !veriq_settings::current().await {
            return Err("AI_PROVIDER_CHANGED");
        }
        Ok(Reply {
            text: text.as_str().unwrap_or_default().to_string(),
            input: v["usage"][input].as_i64().ok_or("AI_PROVIDER_USAGE")?,
            output: v["usage"][output].as_i64().ok_or("AI_PROVIDER_USAGE")?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_pre_delivery_failures_release_the_hold() {
        for code in [
            "AI_PROVIDER_CONNECT",
            "AI_PROVIDER_REFUSED",
            "AI_PROVIDER_TLS",
            "AI_PROVIDER_CONNECT_TIMEOUT",
            "AI_DNS_FAILED",
        ] {
            assert!(unsent(code));
        }
        for code in [
            "AI_PROVIDER_TIMEOUT",
            "AI_PROVIDER_INTERRUPTED",
            "AI_PROVIDER_USAGE",
            "AI_OUTPUT_INVALID",
            "AI_PROVIDER_ERROR",
            status_failure(reqwest::StatusCode::GATEWAY_TIMEOUT),
        ] {
            assert!(!unsent(code));
        }
    }

    #[test]
    fn endpoint_is_not_a_credential_or_redirect_channel() {
        for url in [
            "ftp://example.test",
            "https://user@example.test",
            "https://example.test/a/../b",
            "https://example.test?key=bad",
            "https://example.test/#fragment",
            "https://example.test/%2e",
        ] {
            assert!(endpoint(url).is_err());
        }
        assert!(endpoint("https://example.test:8443/openai/v1").is_ok());
        assert!(endpoint("http://localhost:11434/v1").is_ok());
        for address in [
            "127.0.0.1",
            "::1",
            "::ffff:10.0.0.1",
            "fc00::1",
            "192.168.0.2",
        ] {
            assert!(usable_address(address.parse().unwrap()));
        }
        for address in ["169.254.169.254", "fe80::1", "0.0.0.0"] {
            assert!(!usable_address(address.parse().unwrap()));
        }
        assert!(
            approved(
                "internal",
                &json!({"adapter":"OPENAI_COMPATIBLE","baseURL":"http://127.0.0.1:11434/v1"})
            )
            .is_ok()
        );
    }

    #[tokio::test]
    async fn connection_test_identifies_filtered_dns_without_a_second_lookup() {
        use reqwest::dns::{Name, Resolve, Resolving};
        struct FixedDns(&'static str);
        impl Resolve for FixedDns {
            fn resolve(&self, _: Name) -> Resolving {
                let addr = self.0.parse().unwrap();
                Box::pin(async move { provider_answers([addr]) })
            }
        }
        for (address, code) in [
            ("169.254.169.254:0", "AI_DNS_RESTRICTED"),
            ("[fe80::1]:0", "AI_DNS_RESTRICTED"),
        ] {
            let client = Client::builder()
                .no_proxy()
                .dns_resolver(Arc::new(FixedDns(address)))
                .build()
                .unwrap();
            let err = client
                .get("https://model.invalid")
                .send()
                .await
                .unwrap_err();
            assert_eq!(request_failure(&err), code);
        }
        let public = "8.8.8.8:0".parse().unwrap();
        let answers = provider_answers(["169.254.169.254:0".parse().unwrap(), public]).unwrap();
        assert_eq!(answers.collect::<Vec<_>>(), [public]);
        assert!(provider_answers([]).is_err());
    }

    #[tokio::test]
    async fn trusted_http_model_receives_key_without_following_redirects() {
        use axum::{Json, Router, http::HeaderMap, response::Redirect, routing::post};
        let model = Router::new()
            .route(
                "/v1/chat/completions",
                post(|headers: HeaderMap| async move {
                    assert_eq!(headers["authorization"], "Bearer local-test");
                    Json(json!({"choices":[{"message":{"content":"ok"}}],
                    "usage":{"prompt_tokens":2,"completion_tokens":1}}))
                }),
            )
            .route(
                "/denied/chat/completions",
                post(|| async {
                    (
                        axum::http::StatusCode::UNAUTHORIZED,
                        "private upstream detail",
                    )
                }),
            )
            .route(
                "/model/chat/completions",
                post(|| async {
                    (
                        axum::http::StatusCode::NOT_FOUND,
                        Json(
                            json!({"error":{"code":"model_not_found","message":"private detail"}}),
                        ),
                    )
                }),
            )
            .route(
                "/quota/chat/completions",
                post(|| async {
                    (
                        axum::http::StatusCode::TOO_MANY_REQUESTS,
                        Json(json!({"error":{"type":"insufficient_quota"}})),
                    )
                }),
            )
            .route("/invalid/chat/completions", post(|| async { "not JSON" }))
            .route(
                "/other/chat/completions",
                post(|| async { Redirect::temporary("/v1/chat/completions") }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, model).await.unwrap() });
        let client = |path: &str| {
            Target {
                workspace_id: "test".into(),
                adapter: "OPENAI_COMPATIBLE".into(),
                base: format!("http://{address}/{path}"),
            }
            .acquire()
            .unwrap()
        };
        let reply = client("v1")
            .invoke_checked("local-test", json!({}), false)
            .await
            .unwrap();
        assert_eq!(reply.text, "ok");
        for (path, code) in [
            ("other", "AI_PROVIDER_REDIRECT"),
            ("denied", "AI_PROVIDER_AUTH"),
            ("invalid", "AI_INVALID_JSON"),
            ("missing", "AI_PROVIDER_NOT_FOUND"),
            ("model", "AI_PROVIDER_MODEL"),
            ("quota", "AI_PROVIDER_QUOTA"),
        ] {
            let result = client(path)
                .invoke_checked("local-test", json!({}), true)
                .await;
            assert_eq!(result.err(), Some(code));
        }
        server.abort();
    }
}
