//! Employee resource tokens. Only a subject explicitly mapped by the operator
//! may enter a local account. No issuer, identity or JWKS URL comes from a caller.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ring::signature;
use std::{
    collections::BTreeMap,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

const REJECT: IdentityError = IdentityError {
    code: "OAUTH_TOKEN_INVALID",
    status: 401,
};
const DOWN: IdentityError = IdentityError {
    code: "OAUTH_UNAVAILABLE",
    status: 503,
};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    issuer: String,
    audience: String,
    client_id: String,
    scope: String,
    jwks_url: String,
    introspection_url: String,
    introspection_client_id: String,
    introspection_secret: String,
    subjects: BTreeMap<String, Uuid>,
}

fn text(s: &str, max: usize) -> bool {
    !s.is_empty() && s.trim() == s && s.len() <= max && !s.chars().any(char::is_control)
}

/// Accept fixed issuer endpoints with no embedded credentials, query or fragment. Local development can
/// opt into plain HTTP only for the explicit IPv4 loopback host.
fn endpoint(s: &str, local: bool) -> bool {
    reqwest::Url::parse(s).is_ok_and(|u| {
        u.has_host()
            && u.username().is_empty()
            && u.password().is_none()
            && u.query().is_none()
            && u.fragment().is_none()
            && (u.scheme() == "https"
                || (local && u.scheme() == "http" && u.host_str() == Some("127.0.0.1")))
    })
}

/// No credential or private lookup map is serializable. The only cached data
/// is the issuer's public keys, never its token activity decisions.
pub struct Verifier {
    cfg: Config,
    client: reqwest::Client,
    keys: Mutex<Option<(Instant, Vec<Value>)>>,
    permits: tokio::sync::Semaphore,
}
#[derive(Deserialize)]
struct Header {
    alg: String,
    kid: String,
    #[serde(default)]
    crit: Vec<String>,
    b64: Option<bool>,
}
#[derive(Deserialize)]
struct Claims {
    sub: String,
    iss: String,
    aud: Value,
    exp: i64,
    iat: i64,
    auth_time: i64,
    grant_id: String,
    workspace_id: Uuid,
    operations: Vec<String>,
    client_id: String,
    scope: String,
    nbf: Option<i64>,
}

/// The family key is domain separated from the random 64-character secrets
/// used by first-party sessions. Its digest alone is persisted.
pub struct Employee {
    account: Uuid,
    workspace: String,
    operations: Vec<String>,
    key: String,
    exp: i64,
    authorized: i64,
}
impl Employee {
    /// Return the public workspace selected by the verified grant. Bind resource requests to this value
    /// even when the employee has other local memberships.
    pub fn workspace(&self) -> &str {
        &self.workspace
    }
    /// Check the exact operation advertised by the issuer. Local workspace authorization still applies
    /// independently when resolving the requested resource.
    pub fn permits(&self, operation: &str) -> bool {
        self.operations.iter().any(|op| op == operation)
    }
    /// Identify a grant family across access-token refreshes. Treat this value as session material and
    /// persist only its digest when attaching a local session.
    pub fn session_key(&self) -> &str {
        &self.key
    }
    /// Resolve the account under a lock after introspection. Password recovery
    /// invalidates even a previously unseen grant issued before the reset.
    /// An existing logout tombstone is never cleared by a refreshed token.
    pub async fn bind(&self, db: &mut Db) -> Result<i64> {
        // Check expiry on the database clock after the outbound call. Compare password recovery and
        // account revocation with the original authentication time so a refreshed token cannot cross an
        // earlier logout boundary.
        let uid: i64 = query_scalar(
            "SELECT a.id FROM veriq_accounts a
            JOIN veriq_effective_memberships m ON m.account_id=a.id AND m.deleted=0
            JOIN veriq_workspaces w ON w.id=m.workspace_id AND w.deleted=0
            WHERE w.public_id=? AND a.public_id=? AND a.deleted=0 AND UTC_TIMESTAMP(6)<FROM_UNIXTIME(?)
            AND NOT EXISTS(SELECT 1 FROM veriq_account_security s WHERE s.account_id=a.id
                AND (s.disabled=1 OR s.revoked_at>=FROM_UNIXTIME(?)) FOR SHARE)
            AND NOT EXISTS(SELECT 1 FROM veriq_access_links l WHERE l.email=a.email AND l.purpose='RESET'
              AND l.consumed_at>=FROM_UNIXTIME(?) FOR SHARE) FOR SHARE",
        )
        .bind(&self.workspace)
        .bind(self.account.to_string())
        .bind(self.exp)
        .bind(self.authorized)
        .bind(self.authorized)
        .fetch_optional(&mut *db)
        .await?
        .ok_or(REJECT)?;
        // Refreshes may arrive out of order. Let a live session for this account keep the later expiry
        // while preserving the state of any deleted or differently owned row.
        query("INSERT INTO veriq_sessions(account_id,token_hash,expires_at) VALUES(?,?,FROM_UNIXTIME(?))
          ON DUPLICATE KEY UPDATE expires_at=IF(deleted=0 AND account_id=?,GREATEST(expires_at,\
                FROM_UNIXTIME(?)),expires_at)")
            .bind(uid).bind(digest(&self.key)).bind(self.exp).bind(uid).bind(self.exp)
            .execute(&mut *db).await?;
        Ok(uid)
    }
}

fn decode(s: &str) -> Result<Vec<u8>> {
    B64.decode(s).map_err(|_| REJECT)
}
fn field(key: &Value, name: &str) -> Result<Vec<u8>> {
    decode(key[name].as_str().ok_or(REJECT)?)
}
fn signed(header: &Header, jwk: &Value, input: &[u8], sig: &[u8]) -> Result<()> {
    if jwk.get("use").is_some_and(|v| v != "sig")
        || jwk.get("alg").is_some_and(|v| v != &header.alg)
        || jwk.get("key_ops").is_some_and(|ops| {
            !ops.as_array()
                .is_some_and(|a| a.iter().any(|op| op == "verify"))
        })
    {
        return Err(REJECT);
    }
    match (header.alg.as_str(), jwk["kty"].as_str()) {
        ("RS256", Some("RSA")) => signature::RsaPublicKeyComponents {
            n: field(jwk, "n")?,
            e: field(jwk, "e")?,
        }
        .verify(&signature::RSA_PKCS1_2048_8192_SHA256, input, sig),
        ("ES256", Some("EC")) if jwk["crv"] == "P-256" => {
            let x = field(jwk, "x")?;
            let y = field(jwk, "y")?;
            if x.len() != 32 || y.len() != 32 {
                return Err(REJECT);
            }
            let point = [&[4u8][..], &x, &y].concat();
            signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, point)
                .verify(input, sig)
        }
        _ => return Err(REJECT),
    }
    .map_err(|_| REJECT)
}

/// Fetch issuer metadata or activity under the captured settings generation. Bound the streamed response
/// before JSON parsing and treat a configuration change during I/O as unavailable.
async fn request(req: reqwest::RequestBuilder) -> Result<Value> {
    if !veriq_settings::current().await {
        return Err(DOWN);
    }
    let mut res = req.send().await.map_err(|_| DOWN)?;
    if res.status() != 200 {
        return Err(DOWN);
    }
    let mut data = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| DOWN)? {
        if data.len() + chunk.len() > 256 * 1024 {
            return Err(DOWN);
        }
        data.extend_from_slice(&chunk);
    }
    if !veriq_settings::current().await {
        return Err(DOWN);
    }
    serde_json::from_slice(&data).map_err(|_| DOWN)
}
impl Verifier {
    /// Use the current task's operator-supplied OAuth profile. Absence disables this integration. A
    /// present but invalid profile must surface a configuration error.
    pub fn configured(local: bool) -> Result<Option<Self>> {
        let Some(cfg) = veriq_settings::profile("OAUTH") else {
            return Ok(None);
        };
        Self::from_settings(&cfg, local)
    }
    /// Validate a complete issuer configuration and construct an isolated client. The caller controls
    /// whether local development endpoints are allowed. No endpoint or subject mapping is inferred from
    /// an incoming token.
    pub fn from_settings(cfg: &str, local: bool) -> Result<Option<Self>> {
        let cfg: Config = serde_json::from_str(cfg).map_err(|_| INVALID)?;
        if ![&cfg.issuer, &cfg.jwks_url, &cfg.introspection_url]
            .iter()
            .all(|s| endpoint(s, local))
            || ![
                &cfg.audience,
                &cfg.client_id,
                &cfg.scope,
                &cfg.introspection_client_id,
            ]
            .iter()
            .all(|s| text(s, 1024))
            || cfg.scope.contains(char::is_whitespace)
            || cfg.introspection_client_id.contains(':')
            || cfg.subjects.is_empty()
            || cfg.subjects.keys().any(|s| !text(s, 256))
            || !text(&cfg.introspection_secret, 4096)
        {
            return Err(INVALID);
        }
        // Keep the selected destination fixed for requests carrying introspection credentials. An
        // issuer redirect cannot move these credentials to another origin.
        let client = reqwest::Client::builder()
            .pool_max_idle_per_host(8)
            .pool_idle_timeout(Duration::from_secs(60))
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|_| DOWN)?;
        Ok(Some(Self {
            cfg,
            client,
            keys: Mutex::new(None),
            permits: tokio::sync::Semaphore::new(16),
        }))
    }

    /// Expose only the discovery values required by clients. Keep subject mappings, service credentials
    /// and private lookup endpoints out of the public projection.
    pub fn public(&self) -> Value {
        json!({
            "issuer": self.cfg.issuer,
            "audience": self.cfg.audience,
            "clientId": self.cfg.client_id,
            "scope": self.cfg.scope
        })
    }
    /// Serialize public-key refreshes across concurrent verifications. Permit an early refresh for a new
    /// key ID after one second while retaining known keys for up to five minutes.
    async fn lookup(&self, kid: &str) -> Result<Value> {
        let mut cache = self.keys.lock().await;
        if cache.as_ref().is_none_or(|(at, keys)| {
            at.elapsed() >= Duration::from_secs(300)
                || (at.elapsed() >= Duration::from_secs(1) && !keys.iter().any(|j| j["kid"] == kid))
        }) {
            let data = request(self.client.get(&self.cfg.jwks_url)).await?;
            let keys = data["keys"]
                .as_array()
                .filter(|keys| keys.len() <= 100)
                .ok_or(DOWN)?;
            *cache = Some((Instant::now(), keys.clone()));
        }
        // Require an unambiguous key selection. Choosing the first of several matches would make
        // acceptance depend on the issuer's array ordering.
        let mut matches = cache
            .as_ref()
            .ok_or(DOWN)?
            .1
            .iter()
            .filter(|j| j["kid"] == kid);
        let key = matches.next().ok_or(REJECT)?;
        if matches.next().is_some() {
            return Err(REJECT);
        }
        Ok(key.clone())
    }
    /// Validate the signed audience, employee and grant before sending a token
    /// to the fixed introspection endpoint. Never follow redirects with secrets.
    pub async fn verify(&self, token: &str) -> Result<Employee> {
        // Bound the complete verification operation, including callers waiting for a key refresh.
        // Return a dependency error on saturation so local overload is not reported as an invalid
        // employee identity.
        let _permit = self.permits.try_acquire().map_err(|_| DOWN)?;
        if token.len() > 16384 {
            return Err(REJECT);
        }
        let (input, sig) = token.rsplit_once('.').ok_or(REJECT)?;
        let (header, payload) = input.split_once('.').ok_or(REJECT)?;
        let h: Header = serde_json::from_slice(&decode(header)?).map_err(|_| REJECT)?;
        if !text(&h.kid, 128)
            || !h.crit.is_empty()
            || h.b64 == Some(false)
            || !matches!(h.alg.as_str(), "RS256" | "ES256")
        {
            return Err(REJECT);
        }
        let sig = decode(sig)?;
        let c: Claims = serde_json::from_slice(&decode(payload)?).map_err(|_| REJECT)?;
        let cfg = &self.cfg;
        // The configured subject map is the only link to a local account. This lookup can reject an
        // unknown subject early, but its result has no authority until all verification steps succeed.
        let account = *cfg.subjects.get(&c.sub).ok_or(REJECT)?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| DOWN)?
            .as_secs() as i64;
        // Treat OAuth scope as a set of whitespace-separated names. The configured scope must be
        // present in both the signed grant and the current activity response.
        let scoped = |s: &str| s.split_ascii_whitespace().any(|v| v == cfg.scope);
        if c.iss != cfg.issuer
            || c.client_id != cfg.client_id
            || !scoped(&c.scope)
            || !text(&c.grant_id, 256)
            || !(1..=128).contains(&c.operations.len())
            || c.operations.iter().any(|s| !text(s, 200))
            || c.exp <= now
            || c.exp > 2147483647
            || c.iat > now
            || c.auth_time < 0
            || c.auth_time > c.iat
            || c.nbf.is_some_and(|n| n > now)
            || !(c.aud == cfg.audience
                || c.aud.as_array().is_some_and(|v| {
                    v.iter().all(Value::is_string) && v.iter().any(|s| s == &cfg.audience)
                }))
        {
            return Err(REJECT);
        }
        signed(&h, &self.lookup(&h.kid).await?, input.as_bytes(), &sig)?;
        let live = request(
            self.client
                .post(&cfg.introspection_url)
                .basic_auth(
                    &cfg.introspection_client_id,
                    Some(&cfg.introspection_secret),
                )
                .form(&[("token", token)]),
        )
        .await?;
        // An active flag alone cannot identify the grant being authorized. Require the issuer's current
        // view of the principal, operation list, workspace and lifetime to agree with the signed
        // claims.
        if live["active"] != true
            || live["sub"] != c.sub
            || live["aud"] != c.aud
            || live["client_id"] != c.client_id
            || live["grant_id"] != c.grant_id
            || live["workspace_id"] != c.workspace_id.to_string()
            || live["operations"] != json!(&c.operations)
            || live["auth_time"] != c.auth_time
            || live["exp"] != c.exp
            || live.get("iss").is_some_and(|s| s != &c.iss)
            || !live["scope"].as_str().is_some_and(scoped)
        {
            return Err(REJECT);
        }
        // Base logout identity on stable grant attributes. A token refresh can change expiration while
        // remaining subject to a tombstone for the same grant family.
        let family = json!([c.iss, c.sub, c.client_id, c.grant_id]).to_string();
        Ok(Employee {
            account,
            workspace: c.workspace_id.to_string(),
            operations: c.operations,
            key: format!("oauth:{}", B64.encode(digest(&family))),
            exp: c.exp,
            authorized: c.auth_time,
        })
    }
}
