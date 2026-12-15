//! Only installation-approved HTTPS routes may receive a workspace credential.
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
}

fn endpoint(base: &str) -> Result<Url> {
    let url = Url::parse(base).map_err(|_| INVALID)?;
    checked(
        base.starts_with("https://")
            && url.host_str().is_some()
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
    endpoint(base)?;
    let raw = std::env::var("VERIQ_AI_TARGETS").map_err(|_| FORBIDDEN)?;
    let entries: Vec<Target> = serde_json::from_str(&raw).map_err(|_| BUSY)?;
    checked(entries.len() <= 256, BUSY)?;
    let mut matched = entries
        .into_iter()
        .filter(|v| v.workspace_id == wid && cfg["adapter"] == v.adapter && base == v.base);
    let target = matched.next().ok_or(Fault(403, "AI_ENDPOINT_DENIED"))?;
    checked(matched.next().is_none(), BUSY)?;
    Ok(target)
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
                self.ca_pem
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
                .https_only(true)
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .timeout(Duration::from_secs(60))
                .connect_timeout(Duration::from_secs(5))
                .pool_idle_timeout(Duration::from_secs(60))
                .pool_max_idle_per_host(4);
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
            "http://example.test",
            "https://user@example.test",
            "https://example.test/a/../b",
            "https://example.test?key=bad",
            "https://example.test/#fragment",
            "https://example.test/%2e",
        ] {
            assert!(endpoint(url).is_err());
        }
        assert!(endpoint("https://example.test:8443/openai/v1").is_ok());
    }
}
