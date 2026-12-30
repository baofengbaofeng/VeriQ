//! One verifier for offline assignments viewed by Desktop and executed by the Agent.
use anyhow::{Result, ensure};
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use uuid::Uuid;

/// Limit the entire serialized envelope, including its encoded payload and signature. File readers can
/// enforce the same bound before allocating a buffer.
pub const MAX_BYTES: usize = 768 * 1024;

/// Produce the lowercase digest used by the assignment and cache contracts. The caller chooses between
/// the script bytes and the complete signed payload depending on what is being identified.
fn digest(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Preserve the signed payload as a string through envelope parsing. Re-encoding a JSON object could
/// change field order or whitespace before signature verification.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: String,
    signature: String,
}

/// Decoded claims of an offline assignment. Deserializing this type directly establishes no authority.
/// Use [verify] for execution, then bind the signed identities to the active profile and check local
/// replay state.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Package {
    /// Version one is executable. Version two exposes publication metadata for inspection only.
    pub v: u8,
    /// Identify a particular issued assignment across local journal writes and report import.
    pub package_id: Uuid,
    /// Link to the upstream publication when present. Legacy assignments may have only the package
    /// identity.
    pub publication_id: Option<Uuid>,
    /// Bind the assignment to the intended device independently of the workspace and user.
    pub runtime_id: Uuid,
    /// Limit the assignment to the workspace selected when the authorization was issued.
    pub workspace_id: Uuid,
    /// Compare the signed server identity with the profile before accepting an offline run.
    pub server: String,
    /// Identify the intended local principal even on a device shared by several profiles.
    pub user: String,
    /// Reject future issuance even when inspecting an expired entry in the cache.
    #[serde(with = "veriq_clock")]
    pub issued_at: OffsetDateTime,
    /// Exclusive end of the authorization window. Expired records may still need to be identified for
    /// removal.
    #[serde(with = "veriq_clock")]
    pub expires_at: OffsetDateTime,
    /// Select the execution contract that must agree with the caller's supported engine.
    pub engine_id: String,
    pub title: String,
    /// Digest of the exact script bytes. The verifier separately returns the identity of the full
    /// payload, which also covers the assignment metadata.
    pub sha256: String,
    pub script: String,
    /// Require an object at the wire boundary. Its contents still need the checks appropriate to the
    /// selected engine and package version.
    pub data: Value,
    /// Limit the execution budget to the signed interval accepted by the offline runner.
    pub timeout_ms: u64,
}

/// Authenticate an unexpired, executable assignment with the selected public key. Return the payload
/// digest alongside its claims for journal correlation. The caller owns issuer selection, local identity
/// checks and single-use enforcement.
pub fn verify(raw: &[u8], key: &[u8], engine: &str) -> Result<(Package, String)> {
    let verified = inspect(raw, key, engine)?;
    ensure!(verified.0.v == 1, "inspection-only package");
    Ok(verified)
}

/// v2 allows inspecting a signed publication and its credential references.
/// Execution and report import only accept v1.
/// Use this entry point for a current preview. A successful inspection alone cannot authorize execution
/// because its accepted versions include inspection-only publications.
pub fn inspect(raw: &[u8], key: &[u8], engine: &str) -> Result<(Package, String)> {
    let result = inspect_cached(raw, key, engine)?;
    ensure!(
        result.0.expires_at > OffsetDateTime::now_utc(),
        "expired offline authorization"
    );
    Ok(result)
}

/// Only for cache inventory and deletion, including expired packages.
/// Verify the signature, script integrity, engine and issuance window without requiring remaining
/// lifetime. This lets maintenance identify an expired package without treating unreadable or untrusted
/// bytes as a known cache entry.
/// Use an ephemeral test issuer to exercise the three admission decisions with authentic claims.
/// The time margins keep this example independent of timestamp rounding during serialization.
/// ```
/// use ring::signature::{Ed25519KeyPair, KeyPair};
/// use serde_json::json;
/// use sha2::{Digest, Sha256};
/// use time::{Duration, OffsetDateTime};
/// use uuid::Uuid;
/// use veriq_desktop_contract::offline::{inspect, inspect_cached, verify, Package};
/// let rng = ring::rand::SystemRandom::new();
/// let encoded = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
/// let issuer = Ed25519KeyPair::from_pkcs8(encoded.as_ref()).unwrap();
/// let public_key = issuer.public_key().as_ref();
/// let envelope = |package: &Package| {
///     let payload = serde_json::to_string(package).unwrap();
///     let signature = issuer.sign(payload.as_bytes());
///     serde_json::to_vec(&json!({
///         "payload": payload,
///         "signature": hex::encode(signature.as_ref())
///     })).unwrap()
/// };
/// let now = OffsetDateTime::now_utc();
/// let script = "return true;";
/// let mut assignment = Package {
///     v: 1,
///     package_id: Uuid::from_u128(1),
///     publication_id: Some(Uuid::from_u128(2)),
///     workspace_id: Uuid::from_u128(3),
///     runtime_id: Uuid::from_u128(4),
///     user: "operator".into(),
///     server: "https://control.example".into(),
///     issued_at: now - Duration::hours(2),
///     expires_at: now + Duration::hours(1),
///     engine_id: "test-engine".into(),
///     title: "Read-only smoke check".into(),
///     script: script.into(),
///     sha256: hex::encode(Sha256::digest(script.as_bytes())),
///     data: json!({}),
///     timeout_ms: 5000,
/// };
/// let executable = envelope(&assignment);
/// assert!(verify(&executable, public_key, "test-engine").is_ok());
/// assert!(verify(&executable, public_key, "another-engine").is_err());
/// assignment.v = 2;
/// let preview = envelope(&assignment);
/// assert!(inspect(&preview, public_key, "test-engine").is_ok());
/// assert!(verify(&preview, public_key, "test-engine").is_err());
/// assignment.expires_at = now - Duration::hours(1);
/// let expired = envelope(&assignment);
/// assert!(inspect_cached(&expired, public_key, "test-engine").is_ok());
/// assert!(inspect(&expired, public_key, "test-engine").is_err());
/// ```
pub fn inspect_cached(raw: &[u8], key: &[u8], engine: &str) -> Result<(Package, String)> {
    ensure!(raw.len() <= MAX_BYTES, "package too large");
    let envelope: Envelope = serde_json::from_slice(raw)?;
    // The issuer signed the UTF-8 payload inside the envelope. Hash and verify those same bytes so
    // changes in outer JSON escaping do not create another package identity.
    let bytes = envelope.payload.as_bytes();
    UnparsedPublicKey::new(&ED25519, key)
        .verify(bytes, &hex::decode(envelope.signature)?)
        .map_err(|_| anyhow::anyhow!("signature verification failed"))?;
    // Interpret the claims only after signature verification. A valid signature still requires a
    // supported engine, a coherent time window and an intact executable payload.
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
