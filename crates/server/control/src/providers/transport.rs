//! Public HTTP and HTTPS endpoints work without an installation entry. Private routes require explicit trust.
//! Pool identities include the trust root, address pin and workspace. No request
//! headers live on the client and in-flight pools cannot be evicted.
use super::*;
use reqwest::{Client, Url};
use std::{collections::VecDeque, net::IpAddr, sync::Mutex};
use tokio::sync::Semaphore;
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Target {
    workspace_id: String,
    adapter: String,
    #[serde(rename = "baseURL")]
    base: String,
    address: Option<IpAddr>,
    ca_pem: Option<String>,
    #[serde(skip)]
    public_only: bool,
}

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
pub(super) fn approved(wid: &str, cfg: &Value) -> Result<Target> {
    let base = cfg["baseURL"].as_str().ok_or(INVALID)?;
    let url = endpoint(base)?;
    const DENIED: Fault = Fault(403, "AI_ENDPOINT_DENIED");
    // A deployment may atomically replace an operator-owned file as workspaces
    // are provisioned. The path never comes from the request or the provider.
    let raw = match (
        std::env::var_os("VERIQ_AI_TARGETS_FILE"),
        std::env::var_os("VERIQ_AI_TARGETS"),
    ) {
        (Some(file), None) => {
            use std::io::Read;
            let mut text = String::new();
            let file = std::fs::File::open(file).map_err(|_| BUSY)?;
            checked(file.metadata().map_err(|_| BUSY)?.is_file(), BUSY)?;
            file.take(1_048_577)
                .read_to_string(&mut text)
                .map_err(|_| BUSY)?;
            checked(text.len() <= 1_048_576, BUSY)?;
            text
        }
        (None, Some(raw)) => raw.into_string().map_err(|_| BUSY)?,
        (None, None) => "[]".to_owned(),
        _ => return Err(BUSY),
    };
    let entries: Vec<Target> = serde_json::from_str(&raw).map_err(|_| BUSY)?;
    checked(entries.len() <= 256, BUSY)?;
    let mut matched = entries
        .into_iter()
        .filter(|v| v.workspace_id == wid && cfg["adapter"] == v.adapter && base == v.base);
    let Some(target) = matched.next() else {
        let host = url.host_str().ok_or(INVALID)?.trim_matches(['[', ']']);
        if let Ok(ip) = host.parse::<IpAddr>() {
            checked(public_address(ip), DENIED)?;
        }
        return Ok(Target {
            workspace_id: wid.to_owned(),
            adapter: cfg["adapter"].as_str().ok_or(INVALID)?.to_owned(),
            base: base.to_owned(),
            address: None,
            ca_pem: None,
            public_only: true,
        });
    };
    checked(matched.next().is_none(), BUSY)?;
    Ok(target)
}
// Filter the socket addresses used by the connection itself. A preliminary
// DNS check followed by another lookup would leave a rebinding window.
fn public_address(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v) => {
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_documentation()
                && !matches!(
                    v.octets(),
                    [0, ..]
                        | [224..=255, ..]
                        | [100, 64..=127, ..]
                        | [198, 18..=19, ..]
                        | [192, 0, 0, _]
                        | [192, 88, 99, _]
                )
        }
        IpAddr::V6(v) => {
            matches!(v.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    v.segments(),
                    [0x2001, 0..=0x1ff, ..] | [0x2001, 0xdb8, ..] | [0x2002, ..] | [0x3fff, ..]
                )
        }
    }
}
struct PublicDns;
impl reqwest::dns::Resolve for PublicDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let addresses: Vec<_> = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .filter(|addr| public_address(addr.ip()))
                .collect();
            if addresses.is_empty() {
                return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied).into());
            }
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}
struct Pool {
    key: Vec<u8>,
    origin: String,
    client: Client,
}
static POOLS: Mutex<VecDeque<Arc<Pool>>> = Mutex::new(VecDeque::new());
static CAP: Semaphore = Semaphore::const_new(8);
pub(super) struct Lease {
    pool: Arc<Pool>,
    _permit: tokio::sync::SemaphorePermit<'static>,
    url: String,
    anthropic: bool,
}
impl Target {
    pub(super) fn acquire(self) -> Result<Lease> {
        let permit = CAP.try_acquire().map_err(|_| BUSY)?;
        let parsed = endpoint(&self.base)?;
        let origin = parsed.origin().ascii_serialization();
        let key = digest(
            json!([
                self.workspace_id,
                self.adapter,
                self.base,
                self.address,
                self.ca_pem,
                self.public_only
            ])
            .to_string(),
        );
        let mut pools = POOLS.lock().map_err(|_| BUSY)?;
        let active: usize = pools
            .iter()
            .filter(|p| p.origin == origin)
            .map(|p| Arc::strong_count(p) - 1)
            .sum();
        checked(active < 4, BUSY)?;
        let pool = if let Some(i) = pools.iter().position(|p| p.key == key) {
            pools.remove(i).ok_or(BUSY)?
        } else {
            let mut builder = Client::builder()
                .https_only(parsed.scheme() == "https")
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .timeout(Duration::from_secs(60))
                .connect_timeout(Duration::from_secs(5))
                .pool_idle_timeout(Duration::from_secs(60))
                .pool_max_idle_per_host(4);
            if self.public_only {
                builder = builder.dns_resolver(Arc::new(PublicDns));
            }
            if let Some(ip) = self.address {
                let host = parsed.host_str().ok_or(INVALID)?;
                if let Ok(literal) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
                    checked(literal == ip, BUSY)?;
                } else {
                    builder = builder.resolve(
                        host,
                        (ip, parsed.port_or_known_default().ok_or(INVALID)?).into(),
                    );
                }
            }
            if let Some(pem) = self.ca_pem {
                builder = builder.tls_built_in_root_certs(false).add_root_certificate(
                    reqwest::Certificate::from_pem(pem.as_bytes()).map_err(|_| BUSY)?,
                );
            }
            let client = builder.build().map_err(|_| BUSY)?;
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
pub(super) struct Reply {
    pub text: String,
    pub input: i64,
    pub output: i64,
}
impl Lease {
    pub(super) async fn invoke(self, key: &str, body: Value) -> Option<Reply> {
        let request = self.pool.client.post(&self.url).json(&body);
        let request = if self.anthropic {
            let mut value = reqwest::header::HeaderValue::from_str(key).ok()?;
            value.set_sensitive(true);
            request
                .header("x-api-key", value)
                .header("anthropic-version", "2023-06-01")
        } else {
            request.bearer_auth(key)
        };
        let mut res = request.send().await.ok()?;
        if !res.status().is_success() {
            return None;
        }
        let mut raw = Vec::new();
        while let Some(chunk) = res.chunk().await.ok()? {
            if raw.len() + chunk.len() > 1048576 {
                return None;
            }
            raw.extend_from_slice(&chunk);
        }
        let v: Value = serde_json::from_slice(&raw).ok()?;
        let (text, input, output) = if self.anthropic {
            (&v["content"][0]["text"], "input_tokens", "output_tokens")
        } else {
            (
                &v["choices"][0]["message"]["content"],
                "prompt_tokens",
                "completion_tokens",
            )
        };
        Some(Reply {
            text: text.as_str().unwrap_or_default().to_string(),
            input: v["usage"][input].as_i64()?,
            output: v["usage"][output].as_i64()?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
            "169.254.169.254",
            "::1",
            "::ffff:10.0.0.1",
            "fc00::1",
        ] {
            assert!(!public_address(address.parse().unwrap()));
        }
        assert!(public_address("8.8.8.8".parse().unwrap()));
        let config =
            json!({"adapter":"OPENAI_COMPATIBLE","baseURL":"https://models.example.org/custom"});
        assert!(approved("unlisted", &config).unwrap().public_only);
        let mut http = config;
        http["baseURL"] = json!("http://models.example.org/custom");
        assert!(approved("unlisted", &http).unwrap().public_only);
        http["baseURL"] = json!("http://127.0.0.1:11434/v1");
        assert!(approved("unlisted", &http).is_err());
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
                address: Some(address.ip()),
                ca_pem: None,
                public_only: false,
            }
            .acquire()
            .unwrap()
        };
        let reply = client("v1").invoke("local-test", json!({})).await.unwrap();
        assert_eq!(reply.text, "ok");
        assert!(
            client("other")
                .invoke("local-test", json!({}))
                .await
                .is_none()
        );
        server.abort();
    }
}
