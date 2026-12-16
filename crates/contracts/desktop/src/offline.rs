//! One verifier for offline assignments viewed by Desktop and executed by the Agent.
use anyhow::{Result, ensure};
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use uuid::Uuid;

pub const MAX_BYTES: usize = 768 * 1024;

fn digest(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Package {
    pub v: u8,
    pub package_id: Uuid,
    pub publication_id: Option<Uuid>,
    pub runtime_id: Uuid,
    pub workspace_id: Uuid,
    pub server: String,
    pub user: String,
    #[serde(with = "veriq_clock")]
    pub issued_at: OffsetDateTime,
    #[serde(with = "veriq_clock")]
    pub expires_at: OffsetDateTime,
    pub engine_id: String,
    pub title: String,
    pub sha256: String,
    pub script: String,
    pub data: Value,
    pub timeout_ms: u64,
}

pub fn verify(raw: &[u8], key: &[u8], engine: &str) -> Result<(Package, String)> {
    let verified = inspect(raw, key, engine)?;
    ensure!(verified.0.v == 1, "inspection-only package");
    Ok(verified)
}

/// v2 allows inspecting a signed publication and its credential references.
/// Execution and report import only accept v1.
pub fn inspect(raw: &[u8], key: &[u8], engine: &str) -> Result<(Package, String)> {
    let result = inspect_cached(raw, key, engine)?;
    ensure!(
        result.0.expires_at > OffsetDateTime::now_utc(),
        "expired offline authorization"
    );
    Ok(result)
}

/// Only for cache inventory and deletion, including expired packages.
pub fn inspect_cached(raw: &[u8], key: &[u8], engine: &str) -> Result<(Package, String)> {
    ensure!(raw.len() <= MAX_BYTES, "package too large");
    let envelope: Envelope = serde_json::from_slice(raw)?;
    let bytes = envelope.payload.as_bytes();
    UnparsedPublicKey::new(&ED25519, key)
        .verify(bytes, &hex::decode(envelope.signature)?)
        .map_err(|_| anyhow::anyhow!("signature verification failed"))?;
    let p: Package = serde_json::from_slice(bytes)?;
    ensure!(
        matches!(p.v, 1 | 2)
            && p.engine_id == engine
            && p.sha256 == digest(&p.script)
            && !p.script.trim().is_empty()
            && !p.title.trim().is_empty()
            && p.data.is_object()
            && (101..=60000).contains(&p.timeout_ms)
            && p.issued_at <= OffsetDateTime::now_utc()
            && p.expires_at > p.issued_at,
        "invalid offline authorization"
    );
    Ok((p, digest(bytes)))
}
