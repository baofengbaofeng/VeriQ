mod budget;
use anyhow::{Result, bail, ensure};
use budget::Budget;
use reqwest::{Client, RequestBuilder, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use time::OffsetDateTime;
use uuid::Uuid;
use veriq_telemetry::TraceContext;

fn default_ready() -> bool {
    true
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Presence {
    pub runtime_id: Uuid,
    pub workspace_id: Uuid,
    pub session_epoch: String,
    pub quota: u32,
    pub headless: Option<bool>,
    #[serde(default = "default_ready")]
    pub browser_ready: bool,
    #[serde(default)]
    rotation_due: bool,
    credential_version: Option<String>,
    rotation_revision: Option<String>,
}

pub struct Rotation {
    version: String,
    revision: i64,
}
impl Presence {
    pub fn rotation(&self) -> Result<Option<Rotation>> {
        if !self.rotation_due {
            return Ok(None);
        }
        let version = self.credential_version.as_deref().unwrap_or_default();
        let revision = self
            .rotation_revision
            .as_deref()
            .unwrap_or_default()
            .parse::<i64>()?;
        ensure!(
            version.parse::<i64>()? > 0 && (0..i64::MAX).contains(&revision),
            "invalid credential state"
        );
        Ok(Some(Rotation {
            version: version.to_owned(),
            revision,
        }))
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Assignment {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation: Option<String>,
    pub attempt_id: Uuid,
    pub job_id: Uuid,
    pub fencing_token: String,
    pub nonce: String,
    pub title: String,
    pub timeout_ms: u64,
    #[serde(default, skip_serializing)]
    pub lease_token: String,
    #[serde(default, skip_serializing)]
    pub script: String,
    #[serde(default, skip_serializing)]
    pub data: Value,
    pub sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    pub location_version: Option<u8>,
    pub phase: String,
    pub capacity: String,
    pub cancel: bool,
    pub receipt: Option<String>,
    #[serde(with = "veriq_clock")]
    pub server_time: OffsetDateTime,
    #[serde(with = "veriq_clock")]
    pub expires_at: OffsetDateTime,
}

pub fn boot_ms() -> u64 {
    veriq_platform_native::boot_ms().expect("native lease clock unavailable")
}

impl Reply {
    pub fn permits_execution(&self) -> bool {
        self.capacity == "HELD"
            && !self.cancel
            && matches!(self.phase.as_str(), "ACTIVATED" | "RUNNING")
    }

    pub fn deadline(&self, sent: u64) -> u64 {
        let granted = (self.expires_at - self.server_time)
            .whole_milliseconds()
            .clamp(0, 60000) as u64;
        sent + granted.saturating_sub(5000)
    }
}

#[derive(Debug)]
pub struct Rejection(pub u16, pub Option<Duration>);
impl std::fmt::Display for Rejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "runtime API rejected request ({})", self.0)
    }
}
impl std::error::Error for Rejection {}

#[derive(Clone)]
pub struct Api {
    control: Client,
    upload: Client,
    controls: Arc<Budget>,
    transfers: Arc<Budget>,
    pub server: String,
    // Process-local, not persisted in a profile or inherited by the Supervisor.
    instance: Uuid,
    token: Arc<String>,
    revoked: Arc<AtomicBool>,
    trace: TraceContext,
}
// Share the explicitly selected transport across both bounded clients.
// Machine-wide proxy environment variables cannot redirect device traffic.
fn device_proxy(value: &str, loopback: bool) -> Result<Option<reqwest::Proxy>> {
    if value.is_empty() || loopback {
        return Ok(None);
    }
    let valid = value.len() <= 2048
        && value.split_once("://").is_some_and(|(scheme, authority)| {
            matches!(scheme, "http" | "https")
                && authority
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".:[]-".contains(&b))
                && authority
                    .rsplit_once(':')
                    .is_some_and(|(_, port)| port.parse::<u16>().is_ok_and(|n| n > 0))
        })
        && Url::parse(value).is_ok_and(|u| u.has_host());
    ensure!(valid, "invalid device proxy");
    Ok(Some(reqwest::Proxy::all(value)?))
}

impl Api {
    pub fn new(server: String, token: String) -> Result<Self> {
        let url = Url::parse(&server)?;
        let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        ensure!(
            url.has_host()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && url.path() == "/"
                && (url.scheme() == "https" || (url.scheme() == "http" && loopback)),
            "expected HTTPS origin or loopback HTTP"
        );
        let proxy = device_proxy(
            &std::env::var("VERIQ_DEVICE_PROXY").unwrap_or_default(),
            loopback,
        )?;
        let client = |s, width| {
            let mut builder = Client::builder().no_proxy();
            if let Some(proxy) = &proxy {
                builder = builder.proxy(proxy.clone());
            }
            builder
                .pool_max_idle_per_host(width)
                .pool_idle_timeout(Duration::from_secs(60))
                .timeout(Duration::from_secs(s))
                .connect_timeout(Duration::from_secs(3))
                .redirect(reqwest::redirect::Policy::none())
                .build()
        };
        Ok(Self {
            control: client(5, 8)?,
            upload: client(25, 4)?,
            controls: Arc::new(Budget::new(8, 16)),
            transfers: Arc::new(Budget::new(4, 8)),
            server: url.origin().ascii_serialization(),
            instance: Uuid::new_v4(),
            token: Arc::new(token),
            revoked: Arc::default(),
            trace: TraceContext::new(),
        })
    }
    pub fn revoked(&self) -> bool {
        self.revoked.load(Ordering::Acquire)
    }
    pub fn for_attempt(&self) -> Self {
        Self {
            trace: TraceContext::new(),
            ..self.clone()
        }
    }
    fn path(&self, op: &str) -> String {
        format!("{}/api/v1/runtime/{op}", self.server)
    }
    async fn send(&self, req: RequestBuilder, operation: &'static str) -> Result<Option<Value>> {
        let req = req
            .header("x-veriq-instance", self.instance.to_string())
            .bearer_auth(self.token.as_str());
        let res = veriq_telemetry::control_request(&self.trace, operation, req).await;
        let status = res.as_ref().map_or(0, |r| r.status().as_u16());
        if !(200..300).contains(&status) {
            if status == 401 || status == 403 {
                self.revoked.store(true, Ordering::Release);
            }
            let retry = res.ok().and_then(|r| {
                r.headers()
                    .get("retry-after")?
                    .to_str()
                    .ok()?
                    .parse::<u64>()
                    .ok()
            });
            bail!(Rejection(
                status,
                retry.map(|s| Duration::from_secs(s.clamp(1, 3600)))
            ));
        }
        if status == 204 {
            return Ok(None);
        }
        let mut response = res?;
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                body.len() + chunk.len() <= 2 * 1024 * 1024,
                "response exceeds size limit"
            );
            body.extend(chunk);
        }
        Ok(Some(serde_json::from_slice(&body)?))
    }
    pub async fn register(&self) -> Result<Presence> {
        // The previous process may have crashed during a 15 second owner lease.
        // Only presence can acquire ownership. Do not send work while waiting.
        let started = boot_ms();
        loop {
            match self.presence().await {
                Err(error)
                    if boot_ms().saturating_sub(started) < 20_000
                        && matches!(error.downcast_ref::<Rejection>(), Some(Rejection(409, _))) =>
                {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
                result => return result,
            }
        }
    }
    pub async fn presence(&self) -> Result<Presence> {
        let _permit = self
            .controls
            .acquire(u64::MAX, Duration::from_secs(2))
            .await?;
        let result = self
            .send(
                self.control
                    .post(self.path("presence"))
                    .json(&crate::inventory::browser_status().await),
                "runtime.control_json",
            )
            .await?;
        let value = result.unwrap_or_default();
        if let Some(mode) = value["headless"].as_bool() {
            crate::inventory::requested(mode);
        }
        if let Some(engine) = value.get("engineId") {
            ensure!(engine == crate::ENGINE, "enrollment engine mismatch");
        }
        Ok(serde_json::from_value(value)?)
    }
    // No outstanding work may retain a snapshot of the old credential here.
    // Use the same bounded control client and instance for both exchanges.
    pub async fn rotate(&mut self, device: Uuid, epoch: &str, state: &Rotation) -> Result<()> {
        use ring::rand::{SecureRandom, SystemRandom};
        use sha2::{Digest, Sha256};
        let mut random = [0u8; 32];
        SystemRandom::new()
            .fill(&mut random)
            .map_err(|_| anyhow::anyhow!("credential randomness unavailable"))?;
        let next = hex::encode(random);
        let proposal = json!({
            "sessionEpoch": epoch,
            "credentialVersion": state.version,
            "rotationRevision": state.revision.to_string(),
            "nextTokenHash":hex::encode(Sha256::digest(next.as_bytes()))});
        {
            let _permit = self
                .controls
                .acquire(u64::MAX, Duration::from_secs(2))
                .await?;
            let ack = self
                .send(
                    self.control
                        .post(self.path("session/renew"))
                        .json(&proposal),
                    "runtime.control_json",
                )
                .await?;
            ensure!(
                ack == Some(
                    json!({"runtimeId":device,"sessionEpoch":epoch,"credentialVersion":state.version,
                "rotationRevision":(state.revision+1).to_string(),"pending":true})
                ),
                "unconfirmed rotation"
            );
        }
        let old = self.token.clone();
        let saved = tokio::task::spawn_blocking(move || {
            crate::profile::replace_token(&old, &next)?;
            Ok::<_, anyhow::Error>(next)
        })
        .await??;
        self.token = Arc::new(saved);
        Ok(())
    }

    pub async fn verify_local_token(&self) -> Result<()> {
        let current = tokio::task::spawn_blocking(crate::profile::token).await??;
        ensure!(
            *self.token == current,
            "credential state changed, restart required"
        );
        Ok(())
    }

    pub async fn offline(&self, report: String) -> Result<Uuid> {
        let _permit = self
            .transfers
            .acquire(u64::MAX, Duration::from_secs(2))
            .await?;
        let req = self
            .upload
            .post(self.path("offline"))
            .header("content-type", "application/json")
            .body(report);
        let result = self
            .send(req, "runtime.offline_upload")
            .await?
            .unwrap_or_default();
        let receipt = result["receipt"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow::anyhow!("missing acknowledgment"))?;
        ensure!(
            result["transfer"] == "CHUNKED",
            "offline evidence unsupported"
        );
        let id = Uuid::parse_str(receipt)?;
        ensure!(!id.is_nil(), "invalid offline receipt");
        Ok(id)
    }
    pub async fn claim(&self, body: String) -> Result<Option<Assignment>> {
        let _permit = self
            .controls
            .acquire(u64::MAX, Duration::from_secs(2))
            .await?;
        let req = self
            .control
            .post(self.path("claims"))
            .header("content-type", "application/json")
            .body(body);
        Ok(self
            .send(req, "runtime.control_json")
            .await?
            .map(serde_json::from_value)
            .transpose()?)
    }
    // Use the same bounded control client as heartbeat. Resolve only after
    // activation, with the active device epoch and per-attempt fence.
    /// The transfer budget is independent of lease renewal. A dynamic HTTP
    /// read must not be replayed after an uncertain response.
    pub async fn input(&self, attempt: Uuid, body: Value, deadline: u64) -> Result<Value> {
        let _permit = self
            .transfers
            .acquire(deadline, Duration::from_secs(2))
            .await?;
        let (endpoint, operation) = if body.get("part").is_some() {
            ("step-files", "runtime.step_file_read")
        } else {
            ("datasets", "runtime.dataset_read")
        };
        let req = self
            .upload
            .post(self.path(&format!("attempts/{attempt}/{endpoint}")))
            .json(&body);
        let budget = Duration::from_millis(deadline.saturating_sub(boot_ms()).min(12000));
        let response = tokio::time::timeout(budget, self.send(req, operation))
            .await??
            .ok_or_else(|| anyhow::anyhow!("dataset unavailable"))?;
        ensure!(
            serde_json::to_vec(&response)?.len() < 600000,
            "dataset response exceeds limit"
        );
        Ok(response)
    }
    pub async fn editor_secret(&self, a: &Assignment, epoch: &str, deadline: u64) -> Result<Value> {
        let _permit = self
            .controls
            .acquire(deadline, Duration::from_secs(2))
            .await?;
        let execution = &a.data["execution"];
        let pins = execution["secretVersions"]
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("missing credential bindings"))?;
        ensure!((1..=2).contains(&pins.len()), "invalid credential bindings");
        // Both reads share a short control permit and deadline. Never transmit
        // a partial set to the supervisor on timeout or revocation.
        let deadline = deadline.min(boot_ms().saturating_add(8000));
        let mut secrets = Vec::new();
        for (index, pin) in pins.iter().enumerate() {
            let identity = if index == 0 {
                &a.data["identity"]
            } else {
                &execution["environment"]["fixtureIdentity"]["allowedIdentityIds"][0]
            };
            let body = json!({
                "version": pin["versionId"],
                "identity": identity,
                "leaseToken": a.lease_token,
                "sessionEpoch": epoch,
                "fencingToken": a.fencing_token
            });
            let request = self
                .control
                .post(self.path(&format!("attempts/{}/credentials", a.attempt_id)))
                .json(&body);
            let budget = Duration::from_millis(deadline.saturating_sub(boot_ms()))
                .min(Duration::from_secs(8));
            let secret =
                tokio::time::timeout(budget, self.send(request, "runtime.credential_resolve"))
                    .await??
                    .ok_or_else(|| anyhow::anyhow!("credential unavailable"))?;
            ensure!(secret.is_object(), "credential unavailable");
            secrets.push(secret);
        }
        Ok(Value::Array(secrets))
    }
    pub async fn call(&self, a: &Assignment, epoch: &str, op: &str, body: Value) -> Result<Reply> {
        let _permit = self
            .controls
            .acquire(u64::MAX, Duration::from_secs(2))
            .await?;
        self.attempt(a, epoch, op, body).await
    }
    pub async fn renew(&self, a: &Assignment, epoch: &str, deadline: u64) -> Result<Reply> {
        // The caller has already deducted the safety margin from the lease.
        // Boot time includes suspend. Recheck it after every queue wait.
        let remaining = || Duration::from_millis(deadline.saturating_sub(boot_ms()));
        let _permit = self
            .controls
            .acquire(deadline, remaining().min(Duration::from_secs(2)))
            .await?;
        let budget = remaining();
        ensure!(!budget.is_zero(), "renewal deadline elapsed");
        tokio::time::timeout(budget, self.attempt(a, epoch, "heartbeat", json!({}))).await?
    }
    async fn attempt(
        &self,
        a: &Assignment,
        epoch: &str,
        op: &str,
        mut body: Value,
    ) -> Result<Reply> {
        body["sessionEpoch"] = json!(epoch);
        body["fencingToken"] = json!(a.fencing_token);
        if !a.lease_token.is_empty() {
            body["leaseToken"] = json!(a.lease_token);
        }
        if op == "events" && body["event"]["type"] == "CASE_RESULT" {
            ensure!(
                serde_json::to_vec(&body)?.len() <= 262144,
                "oversize CASE_RESULT"
            );
        }
        let req = self
            .control
            .post(self.path(&format!("attempts/{}/{op}", a.attempt_id)))
            .json(&body);
        // Activation prepares isolated source checkouts before any test code starts.
        let req = if op == "activate" {
            req.timeout(Duration::from_secs(25))
        } else {
            req
        };
        Ok(serde_json::from_value(
            self.send(
                req,
                if op == "credentials" {
                    "runtime.credential_resolve"
                } else {
                    "runtime.control_json"
                },
            )
            .await?
            .unwrap_or_default(),
        )?)
    }
    pub async fn transfer(
        &self,
        a: &Assignment,
        hash: &str,
        op: crate::uploads::Operation,
        receipt: Option<Uuid>,
    ) -> Result<crate::uploads::Cursor> {
        let _permit = self
            .transfers
            .acquire(u64::MAX, Duration::from_secs(2))
            .await?;
        use crate::uploads::Operation;
        let url = match receipt {
            Some(id) => format!("{}/api/v1/uploads/offline/{id}/{hash}", self.server),
            None => format!("{}/api/v1/uploads/{}/{hash}", self.server, a.attempt_id),
        };
        let (req, method) = match op {
            Operation::Query => (self.upload.get(url), "GET"),
            Operation::Put { offset, sum, bytes } => (
                self.upload
                    .put(url)
                    .header("content-type", "application/octet-stream")
                    .header("x-upload-offset", offset)
                    .header("x-chunk-sha256", sum)
                    .body(bytes),
                "PUT",
            ),
            Operation::Seal => (
                self.upload.post(url).timeout(Duration::from_secs(180)),
                "POST",
            ),
        };
        let req = if receipt.is_some() {
            req
        } else {
            req.header("x-lease-token", &a.lease_token)
                .header("x-fencing-token", &a.fencing_token)
        };
        Ok(serde_json::from_value(
            self.send(
                req,
                if method == "PUT" {
                    "runtime.control_binary"
                } else {
                    "runtime.control_json"
                },
            )
            .await?
            .unwrap_or_default(),
        )?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_proxy_cannot_receive_local_credentials_or_contain_secrets() {
        for value in ["https://proxy:8443", "http://[::1]:8888"] {
            assert!(device_proxy(value, false).unwrap().is_some());
            assert!(device_proxy(value, true).unwrap().is_none());
        }
        for value in [
            "https://proxy",
            "http://x:y@proxy:8080",
            "https://a:0",
            "http://proxy:88/extra",
            "socks5://server:55",
            "https://x:443?x",
        ] {
            assert!(device_proxy(value, false).is_err());
        }
    }

    #[test]
    fn lease_uses_request_start_and_a_capped_server_delta() {
        let mut reply = Reply {
            location_version: None,
            phase: "ACTIVATED".into(),
            capacity: "HELD".to_owned(),
            cancel: false,
            receipt: None,
            server_time: OffsetDateTime::now_utc(),
            expires_at: OffsetDateTime::now_utc(),
        };
        for (seconds, expected) in [(90, 55000), (25, 20000), (2, 0), (-3, 0)] {
            reply.expires_at = reply.server_time + time::Duration::seconds(seconds);
            assert_eq!(reply.deadline(200), 200 + expected);
        }
        assert!(Api::new("http://remote.example".into(), "token".into()).is_err());
    }
}
