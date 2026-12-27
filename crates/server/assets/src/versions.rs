//! One writer for immutable resource versions, exact dependency edges and publication closure.

use super::*;
use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, AeadCore, OsRng, Payload},
};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use zeroize::Zeroizing;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Save {
    pub key: String,
    pub title: String,
    pub expected_revision: i64,
    pub kind: String,
    pub body: Value,
    #[serde(default)]
    pub dependencies: Vec<Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Credential {
    key: String,
    title: String,
    expected_revision: i64,
    secret: Value,
    allowed_identities: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Environment {
    base_url: String,
    parameters: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Script {
    source: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    elements: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Suite {
    publication_ids: Vec<Uuid>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Dataset {
    rows: Vec<Value>,
}

fn unique(ids: &[Uuid]) -> Result<()> {
    if ids.len() > 1000 || ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err(INVALID);
    }
    Ok(())
}

pub(super) struct Version {
    internal: i64,
    public: String,
    key: String,
    payload: Value,
    edges: Vec<Uuid>,
}

impl Context<'_> {
    async fn version(&mut self, id: Uuid) -> Result<Version> {
        let row = sqlx::query(
            "SELECT id,asset_key,revision,title,kind,body,LOWER(HEX(digest)) AS sha
            FROM veriq_asset_versions WHERE workspace_id=? AND public_id=? AND deleted=0",
        )
        .bind(self.workspace)
        .bind(id.to_string())
        .fetch_one(&mut *self.tx)
        .await?;
        let internal: i64 = row.try_get("id")?;
        let key: String = row.try_get("asset_key")?;
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT v.public_id FROM veriq_asset_dependencies d
            JOIN veriq_asset_versions v ON v.workspace_id=d.workspace_id AND v.id=d.dependency_id
            WHERE d.workspace_id=? AND d.version_id=? ORDER BY d.position_index",
        )
        .bind(self.workspace)
        .bind(internal)
        .fetch_all(&mut *self.tx)
        .await?;
        let edges = parse(json!(ids))?;
        let payload = json!({"id":id,"key":key,"revision":row.try_get::<i64,_>("revision")?,
            "kind":row.try_get::<String,_>("kind")?,"title":row.try_get::<String,_>("title")?,
            "body":row.try_get::<Value,_>("body")?,"sha256":row.try_get::<String,_>("sha")?,
            "dependencies":ids});
        Ok(Version {
            internal,
            public: id.to_string(),
            key,
            payload,
            edges,
        })
    }

    // Traverse iteratively to avoid recursive async futures and bound memory even for
    // corrupt graphs. A revision of the root cannot depend on an older version of itself.
    pub(super) async fn closure(
        &mut self,
        roots: &[Uuid],
        owner: Option<&str>,
    ) -> Result<Vec<Version>> {
        unique(roots)?;
        let mut order = Vec::new();
        let mut visiting = HashMap::new();
        let mut visited = HashSet::new();
        let mut keys = HashSet::new();
        let mut stack = roots
            .iter()
            .rev()
            .map(|id| (*id, false))
            .collect::<Vec<_>>();
        let mut bytes = 0;
        while let Some((id, leaving)) = stack.pop() {
            if leaving {
                visited.insert(id);
                order.push(visiting.remove(&id).ok_or(INVALID)?);
                continue;
            }
            if visited.contains(&id) {
                continue;
            }
            if visiting.contains_key(&id) {
                return Err(conflict("DEPENDENCY_CYCLE"));
            }
            if visiting.len() >= 100 || keys.len() >= 1000 {
                return Err(bad("DEPENDENCY_LIMIT"));
            }
            let version = self.version(id).await?;
            if owner == Some(&version.key) {
                return Err(conflict("DEPENDENCY_CYCLE"));
            }
            if !keys.insert(version.key.clone()) {
                return Err(conflict("INCOMPATIBLE_REVISIONS"));
            }
            bytes += version.payload.to_string().len();
            if bytes > 16 * 1024 * 1024 {
                return Err(bad("DEPENDENCY_LIMIT"));
            }
            stack.push((id, true));
            stack.extend(version.edges.iter().rev().map(|edge| (*edge, false)));
            visiting.insert(id, version);
        }
        Ok(order)
    }

    pub(super) async fn seal(
        &mut self,
        publication: i64,
        dependencies: &[String],
    ) -> Result<Value> {
        let ids: Vec<Uuid> = parse(json!(dependencies))?;
        let mut payload = Vec::new();
        for (index, version) in self.closure(&ids, None).await?.into_iter().enumerate() {
            sqlx::query("INSERT INTO veriq_publication_assets
                (workspace_id,publication_id,version_id,position_index,created_by,updated_by) VALUES (?,?,?,?,?,?)")
                .bind(self.workspace).bind(publication).bind(version.internal).bind(index as i32)
                .bind(self.actor).bind(self.actor).execute(&mut *self.tx).await?;
            payload.push(version.payload);
        }
        Ok(Value::Array(payload))
    }

    pub(super) async fn save(&mut self, request: Save) -> Result<Value> {
        match request.kind.as_str() {
            "ENVIRONMENT" => {
                let env: Environment = parse(request.body.clone())?;
                let url = reqwest::Url::parse(&env.base_url).map_err(|_| INVALID)?;
                if !matches!(url.scheme(), "https" | "http")
                    || !url.username().is_empty()
                    || url.password().is_some()
                    || url.query().is_some()
                    || url.fragment().is_some()
                {
                    return Err(INVALID);
                }
                for (field, value) in env.parameters {
                    datasets::public_field(&field)?;
                    readable(&value, 4096)?;
                }
            }
            "DATASET" => {
                let dataset: Dataset = parse(request.body.clone())?;
                datasets::validate(&dataset.rows)?;
            }
            "ELEMENT_CATALOG" => {
                let catalog: Catalog = parse(request.body.clone())?;
                if catalog.elements.is_empty() {
                    return Err(INVALID);
                }
                for (key, locator) in catalog.elements {
                    readable(&key, 100)?;
                    readable(&locator, 1024)?;
                }
            }
            "CASE" | "SCRIPT" | "FLOW" | "ASSERTION" | "FIXTURE" => {
                let script: Script = parse(request.body.clone())?;
                readable(&script.source, 2 * 1024 * 1024)?;
                if request.kind == "CASE" && script.source.len() > 262144 {
                    return Err(INVALID);
                }
            }
            "SUITE" => {
                let suite: Suite = parse(request.body.clone())?;
                if suite.publication_ids.is_empty() {
                    return Err(INVALID);
                }
                unique(&suite.publication_ids)?;
                for id in suite.publication_ids {
                    self.publication(id).await?;
                }
            }
            _ => return Err(INVALID),
        }
        Ok(self.insert(request).await?.1)
    }

    pub(super) async fn insert(&mut self, request: Save) -> Result<(i64, Value)> {
        let Save {
            key,
            title,
            expected_revision,
            kind,
            body,
            dependencies,
        } = request;
        readable(
            &key,
            if matches!(kind.as_str(), "CREDENTIAL" | "REQUIREMENT") {
                160
            } else {
                100
            },
        )?;
        readable(&title, 200)?;
        if (!matches!(kind.as_str(), "CREDENTIAL" | "AUTH_ADAPTER") && !valid_resource_key(&key))
            || key.trim() != key
            || body.to_string().len()
                > if kind == "DATASET" {
                    10 << 20
                } else if kind == "REQUIREMENT" {
                    8 << 20
                } else {
                    2 << 20
                }
        {
            return Err(INVALID);
        }
        let current: Option<(i64, String)> = sqlx::query_as(
            "SELECT revision,kind FROM veriq_asset_versions
            WHERE workspace_id=? AND asset_key=? ORDER BY revision DESC LIMIT 1 FOR UPDATE",
        )
        .bind(self.workspace)
        .bind(&key)
        .fetch_optional(&mut *self.tx)
        .await?;
        if current.as_ref().map_or(0, |v| v.0) != expected_revision
            || current.is_some_and(|v| v.1 != kind)
        {
            return Err(STALE);
        }
        let closure = self.closure(&dependencies, Some(&key)).await?;
        let revision = expected_revision.checked_add(1).ok_or(STALE)?;
        let id = Uuid::new_v4().to_string();
        let digest = Sha256::digest(veriq_crypto::canonical_json(
            json!({"kind":kind,"body":body,"dependencies":dependencies}),
        ));
        let internal = sqlx::query(
            "INSERT INTO veriq_asset_versions
            (workspace_id,public_id,asset_key,title,kind,revision,body,digest,created_by,updated_by)
            VALUES (?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(self.workspace)
        .bind(&id)
        .bind(&key)
        .bind(title)
        .bind(kind)
        .bind(revision)
        .bind(body)
        .bind(digest.as_slice())
        .bind(self.actor)
        .bind(self.actor)
        .execute(&mut *self.tx)
        .await?
        .last_insert_id() as i64;
        for (index, dependency) in dependencies.iter().enumerate() {
            let public = dependency.to_string();
            let required = closure.iter().find(|v| v.public == public).ok_or(MISSING)?;
            sqlx::query("INSERT INTO veriq_asset_dependencies
                (workspace_id,version_id,dependency_id,position_index,created_by,updated_by) VALUES (?,?,?,?,?,?)")
                .bind(self.workspace).bind(internal).bind(required.internal).bind(index as i32)
                .bind(self.actor).bind(self.actor).execute(&mut *self.tx).await?;
        }
        Ok((
            internal,
            json!({"id":id,"key":key,"revision":revision,"sha256":hex::encode(digest)}),
        ))
    }

    pub(super) async fn detail(&mut self, id: Id) -> Result<Value> {
        Ok(self.version(id.id).await?.payload)
    }

    pub(super) async fn versions(&mut self, page: Page) -> Result<Value> {
        let rows = sqlx::query(
            "SELECT public_id,asset_key,revision,title,kind FROM veriq_asset_versions
            WHERE workspace_id=? AND deleted=0 AND (LOCATE(LOWER(?),LOWER(title))>0 OR
            LOCATE(LOWER(?),LOWER(asset_key))>0) ORDER BY id DESC LIMIT ? OFFSET ?",
        )
        .bind(self.workspace)
        .bind(&page.q)
        .bind(&page.q)
        .bind(page.size)
        .bind(page.offset()?)
        .fetch_all(&mut *self.tx)
        .await?;
        let mut items = Vec::new();
        for row in rows {
            items.push(json!({"id":row.try_get::<String,_>("public_id")?,"key":row.try_get::<String,_>("asset_key")?,
                "revision":row.try_get::<i64,_>("revision")?,"title":row.try_get::<String,_>("title")?,
                "kind":row.try_get::<String,_>("kind")?}));
        }
        let total: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM veriq_asset_versions WHERE workspace_id=? AND deleted=0
            AND (LOCATE(LOWER(?),LOWER(title))>0 OR LOCATE(LOWER(?),LOWER(asset_key))>0)",
        )
        .bind(self.workspace)
        .bind(&page.q)
        .bind(&page.q)
        .fetch_one(&mut *self.tx)
        .await?;
        Ok(json!({"items":items,"page":page.page,"size":page.size,"total":total}))
    }

    pub(super) async fn rotate(&mut self, request: Credential) -> Result<Value> {
        validate_credential(&request)?;
        let cipher = vault()?;
        let (version, response) = self
            .insert(Save {
                key: request.key,
                title: request.title,
                expected_revision: request.expected_revision,
                kind: "CREDENTIAL".into(),
                dependencies: vec![],
                body: json!({"allowedIdentities":request.allowed_identities}),
            })
            .await?;
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let plaintext = Zeroizing::new(request.secret.to_string());
        let aad = format!("veriq:{}:{}", self.workspace, version);
        let ciphertext = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext.as_bytes(),
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| VAULT_ERROR)?;
        sqlx::query(
            "INSERT INTO veriq_credential_secrets
            (workspace_id,version_id,nonce,ciphertext,created_by,updated_by) VALUES (?,?,?,?,?,?)",
        )
        .bind(self.workspace)
        .bind(version)
        .bind(nonce.as_slice())
        .bind(ciphertext)
        .bind(self.actor)
        .bind(self.actor)
        .execute(&mut *self.tx)
        .await?;
        Ok(response)
    }
}

fn validate_credential(request: &Credential) -> Result<()> {
    let secret = request.secret.as_object().ok_or(INVALID)?;
    if secret.is_empty()
        || request.secret.to_string().len() > 32768
        || request.allowed_identities.is_empty()
    {
        return Err(INVALID);
    }
    for identity in &request.allowed_identities {
        readable(identity, 100)?
    }
    for (field, value) in secret {
        readable(field, 100)?;
        if matches!(field.as_str(), "username" | "password" | "token" | "apiKey")
            || value.is_string()
        {
            readable(value.as_str().ok_or(INVALID)?, 32768)?;
        }
    }
    Ok(())
}

const VAULT_ERROR: AssetError = AssetError {
    status: 503,
    code: "VAULT_UNAVAILABLE",
};

fn vault() -> Result<Aes256Gcm> {
    let key = Zeroizing::new(std::env::var("VERIQ_ASSET_KEY").map_err(|_| VAULT_ERROR)?);
    let raw = Zeroizing::new(hex::decode(key.as_bytes()).map_err(|_| VAULT_ERROR)?);
    Aes256Gcm::new_from_slice(&raw).map_err(|_| VAULT_ERROR)
}

/// Resolve an exact secret version for an authenticated attempt under its current lease lock.
/// The device adapter independently validates the session, device, epoch, fence and lease token.
/// Never cache, log or persist this return value in a receipt or audit payload.
pub async fn resolve(
    tx: &mut MySqlConnection,
    workspace: i64,
    attempt: i64,
    version: Uuid,
    identity: &str,
) -> Result<Value> {
    readable(identity, 100)?;
    let row=sqlx::query("SELECT s.version_id,s.nonce,s.ciphertext,v.body,j.payload,b.context_hash,\
            IF(v.id=b.credential_version,b.identity_hash,f.identity_hash) AS identity_hash,\
            IF(v.id=f.credential_version,1,0) AS fixture
        FROM veriq_attempts a JOIN veriq_jobs j ON j.workspace_id=a.workspace_id AND j.id=a.job_id AND \
            a.fence=j.fence
        LEFT JOIN veriq_execution_bindings b ON b.workspace_id=j.workspace_id AND b.job_id=j.id
        LEFT JOIN veriq_fixture_bindings f ON f.workspace_id=j.workspace_id AND f.job_id=j.id
        JOIN veriq_asset_versions v ON v.workspace_id=j.workspace_id AND v.kind='CREDENTIAL'
        AND ((b.id IS NULL AND EXISTS (SELECT 1 FROM veriq_publication_assets pa WHERE \
            pa.workspace_id=j.workspace_id AND pa.publication_id=j.publication_id AND pa.version_id=v.id AND \
            pa.deleted=0))
            OR (b.id IS NOT NULL AND b.deleted=0 AND f.deleted=0 AND f.credential_version=v.id AND \
            EXISTS(SELECT 1 FROM veriq_asset_versions adapter WHERE adapter.id=f.adapter_version AND \
            adapter.workspace_id=j.workspace_id AND adapter.deleted=0))
            OR (b.id IS NOT NULL AND b.deleted=0 AND b.credential_version=v.id AND EXISTS(SELECT 1 FROM \
            veriq_asset_versions adapter WHERE adapter.id=b.adapter_version AND \
            adapter.workspace_id=j.workspace_id AND adapter.deleted=0)))
        JOIN veriq_credential_secrets s ON s.workspace_id=v.workspace_id AND s.version_id=v.id
        WHERE a.workspace_id=? AND a.id=? AND v.public_id=? AND a.phase IN ('ACTIVATED','RUNNING')
        AND a.expires_at>UTC_TIMESTAMP(6) AND a.cancel=0 AND a.capacity='HELD'
        AND a.deleted=0 AND j.deleted=0 AND v.deleted=0 AND s.deleted=0 FOR SHARE")
        .bind(workspace).bind(attempt).bind(version.to_string()).fetch_optional(tx).await?.ok_or(FORBIDDEN)?;
    let body: Value = row.try_get("body")?;
    let job: Value = row.try_get("payload")?;
    if let Some(hash) = row.try_get::<Option<Vec<u8>>, _>("context_hash")?
        && (hash != crate::editor_hash(&job)
            || row.try_get::<Vec<u8>, _>("identity_hash")?
                != Sha256::digest(identity.as_bytes()).to_vec())
    {
        return Err(FORBIDDEN);
    }
    let expected = if row.try_get::<i64, _>("fixture")? == 1 {
        &job["execution"]["environment"]["fixtureIdentity"]["allowedIdentityIds"][0]
    } else {
        &job["identity"]
    };
    if expected.as_str() != Some(identity)
        || !body["allowedIdentities"]
            .as_array()
            .is_some_and(|list| list.iter().any(|v| v == identity))
    {
        return Err(FORBIDDEN);
    }
    decrypt(workspace, &row)
}
pub(crate) fn sample_digest(hash: &[u8]) -> Result<Vec<u8>> {
    keyed_digest(b"veriq-http-preview-v1", hash)
}
pub fn config_fingerprint(hash: &[u8]) -> Result<Vec<u8>> {
    keyed_digest(b"veriq-system-profile-v1", hash)
}
fn keyed_digest(domain: &[u8], hash: &[u8]) -> Result<Vec<u8>> {
    use hmac::{Hmac, Mac};
    let key = Zeroizing::new(std::env::var("VERIQ_ASSET_KEY").map_err(|_| VAULT_ERROR)?);
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key.as_bytes()).map_err(|_| VAULT_ERROR)?;
    mac.update(domain);
    mac.update(hash);
    Ok(mac.finalize().into_bytes().to_vec())
}
pub(crate) async fn dataset_secret(
    db: &mut MySqlConnection,
    workspace: i64,
    version: &str,
) -> Result<Value> {
    let row=sqlx::query("SELECT s.version_id,s.nonce,s.ciphertext FROM veriq_asset_versions v JOIN \
            veriq_credential_secrets s ON s.workspace_id=v.workspace_id AND s.version_id=v.id
        WHERE v.public_id=? AND v.workspace_id=? AND v.deleted=0 AND v.kind='CREDENTIAL' AND s.deleted=0 FOR SHARE")
        .bind(version).bind(workspace).fetch_optional(db).await?.ok_or(FORBIDDEN)?;
    decrypt(workspace, &row)
}
fn decrypt(workspace: i64, row: &sqlx::mysql::MySqlRow) -> Result<Value> {
    let id: i64 = row.try_get("version_id")?;
    let nonce: [u8; 12] = row
        .try_get::<Vec<u8>, _>("nonce")?
        .try_into()
        .map_err(|_| VAULT_ERROR)?;
    let ciphertext: Vec<u8> = row.try_get("ciphertext")?;
    let aad = format!("veriq:{workspace}:{id}");
    let plaintext = Zeroizing::new(
        vault()?
            .decrypt(
                &nonce.into(),
                Payload {
                    msg: &ciphertext,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| VAULT_ERROR)?,
    );
    serde_json::from_slice(&plaintext).map_err(|_| VAULT_ERROR)
}

/// A sealed password cannot be replayed across connection or workspace boundaries.
pub fn seal_connection(workspace: i64, id: &str, password: &str) -> Result<Vec<u8>> {
    seal_scoped("evidence", workspace, id, password)
}
pub fn seal_model_key(workspace: i64, id: &str, password: &str) -> Result<Vec<u8>> {
    seal_scoped("model", workspace, id, password)
}
fn seal_scoped(scope: &str, workspace: i64, id: &str, password: &str) -> Result<Vec<u8>> {
    if password.is_empty() || password.len() > 16384 || password.contains('\0') {
        return Err(INVALID);
    }
    seal_bytes(scope, workspace, id, password.as_bytes())
}
pub fn seal_config(binding: &str, bytes: &[u8]) -> Result<Vec<u8>> {
    seal_bytes("system-config-v1", 0, binding, bytes)
}
pub fn open_config(binding: &str, sealed: &[u8]) -> Result<Zeroizing<String>> {
    open_scoped("system-config-v1", 0, binding, sealed)
}
pub fn seal_upload_chunk(workspace: i64, scope: &str, bytes: &[u8]) -> Result<Vec<u8>> {
    seal_bytes("upload", workspace, scope, bytes)
}
pub fn open_upload_chunk(workspace: i64, scope: &str, sealed: &[u8]) -> Result<Vec<u8>> {
    open_bytes("upload", workspace, scope, sealed)
}
pub fn seal_assistant_file(
    workspace: i64,
    owner: i64,
    turn: &str,
    file: &str,
    bytes: &[u8],
) -> Result<Vec<u8>> {
    seal_bytes(
        "assistant",
        workspace,
        &format!("{owner}:{turn}:{file}"),
        bytes,
    )
}
fn seal_bytes(scope: &str, workspace: i64, id: &str, bytes: &[u8]) -> Result<Vec<u8>> {
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let aad = format!("veriq:{scope}:{workspace}:{id}");
    let mut sealed = nonce.to_vec();
    sealed.extend(
        vault()?
            .encrypt(
                &nonce,
                Payload {
                    msg: bytes,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| VAULT_ERROR)?,
    );
    Ok(sealed)
}
pub fn connection_secret(workspace: i64, id: &str, sealed: &[u8]) -> Result<Zeroizing<String>> {
    open_scoped("evidence", workspace, id, sealed)
}
pub fn model_key(workspace: i64, id: &str, sealed: &[u8]) -> Result<Zeroizing<String>> {
    open_scoped("model", workspace, id, sealed)
}
fn open_scoped(scope: &str, workspace: i64, id: &str, sealed: &[u8]) -> Result<Zeroizing<String>> {
    let bytes = open_bytes(scope, workspace, id, sealed)?;
    Ok(Zeroizing::new(
        String::from_utf8(bytes).map_err(|_| VAULT_ERROR)?,
    ))
}
pub fn assistant_file(
    workspace: i64,
    owner: i64,
    turn: &str,
    file: &str,
    sealed: &[u8],
) -> Result<Vec<u8>> {
    open_bytes(
        "assistant",
        workspace,
        &format!("{owner}:{turn}:{file}"),
        sealed,
    )
}
fn open_bytes(scope: &str, workspace: i64, id: &str, sealed: &[u8]) -> Result<Vec<u8>> {
    let (nonce, msg) = sealed.split_at_checked(12).ok_or(VAULT_ERROR)?;
    let aad = format!("veriq:{scope}:{workspace}:{id}");
    let bytes = vault()?
        .decrypt(
            nonce.into(),
            Payload {
                msg,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| VAULT_ERROR)?;
    Ok(bytes)
}

#[cfg(test)]
mod input_tests {
    use super::*;

    fn credential(secret: Value) -> Credential {
        Credential {
            key: "fixture".into(),
            title: "Fixture".into(),
            expected_revision: 0,
            secret,
            allowed_identities: vec!["browser".into()],
        }
    }

    // Creation and rotation use the same gate before the first version or
    // any replacement is written. Keep custom login objects intact.
    #[test]
    fn credential_shape_keeps_custom_login_json_and_checks_every_standard_field() {
        let input = credential(json!({"custom":{"flow":["prompt", 3]}, "enabled":true}));
        assert!(validate_credential(&input).is_ok());
        for invalid in [json!([]), json!({}), Value::Null, json!({" ":"value"})] {
            assert_eq!(validate_credential(&credential(invalid)), Err(INVALID));
        }
        for key in ["username", "password", "token", "apiKey"] {
            for invalid in [json!(""), json!("  "), json!(42), json!({}), Value::Null] {
                let mut input = credential(json!({(key):invalid}));
                for revision in [0, 1] {
                    input.expected_revision = revision;
                    assert_eq!(validate_credential(&input), Err(INVALID));
                }
            }
        }
    }

    #[test]
    fn credential_limits_count_payload_bytes_and_identity_characters_separately() {
        let remaining = 32768 - json!({"custom":""}).to_string().len();
        let mut entry = credential(json!({"custom":"x".repeat(remaining)}));
        entry.allowed_identities = vec!["人".repeat(100)];
        assert_eq!(validate_credential(&entry), Ok(()));
        entry.secret = json!({"custom":"x".repeat(remaining - 1) + "人"});
        assert_eq!(validate_credential(&entry), Err(INVALID));
        entry.secret = json!({"custom":"login"});
        for names in [
            vec![],
            vec!["x".into(), "  ".into()],
            vec!["人".repeat(101)],
        ] {
            entry.allowed_identities = names;
            assert_eq!(validate_credential(&entry), Err(INVALID));
        }
    }

    #[test]
    fn dependency_ids_must_be_unique_even_at_the_supported_batch_boundary() {
        let mut keys: Vec<_> = (1..=1000).map(Uuid::from_u128).collect();
        assert_eq!(unique(&keys), Ok(()));
        keys.push(Uuid::from_u128(1001));
        assert_eq!(unique(&keys), Err(INVALID));
        keys.pop();
        keys[999] = keys[0];
        assert_eq!(unique(&keys), Err(INVALID));
    }
}
