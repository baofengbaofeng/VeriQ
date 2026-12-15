//! HTTP dataset declarations select a version of an operator-approved connection.
//! Untrusted input never supplies an origin, DNS resolution or credential value.
use super::*;
use sqlx::query_scalar;
use std::collections::BTreeSet;
mod mapping;
mod signing;
mod wire;
pub use wire::{Pending, Prepared};
const DENIED: AssetError = AssetError {
    status: 422,
    code: "DATASET_UNAVAILABLE",
};
fn text(v: &Value) -> Result<&str> {
    v.as_str().ok_or(DENIED)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Connection {
    workspace_id: Uuid,
    user_ids: BTreeSet<Uuid>,
    environment_version_id: Option<Uuid>,
    origin: String,
    address: std::net::IpAddr,
    ca_pem: Option<String>,
    routes: BTreeMap<String, BTreeSet<String>>,
    #[serde(default)]
    request_headers: BTreeSet<String>,
    signature_header: Option<String>,
    auth_kinds: BTreeSet<String>,
    #[serde(default)]
    credentials: BTreeMap<String, Grant>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Grant {
    version_id: Uuid,
    purposes: BTreeSet<String>,
}
pub struct Preview {
    doc: Value,
    arguments: Value,
    params: signing::Strings,
    connection: Connection,
    alias: String,
    workspace: i64,
    response: Sha256,
    mapper: mapping::Mapper,
    number: u64,
    cursor: Option<String>,
    remaining: usize,
}
fn allowed_header(name: &str) -> bool {
    let key = name.to_ascii_lowercase();
    (key.starts_with("x-")
        || matches!(key.as_str(), "accept" | "accept-language" | "if-none-match"))
        && !key.starts_with("x-forwarded-")
        && !matches!(
            key.as_str(),
            "x-real-ip"
                | "x-http-method-override"
                | "x-original-url"
                | "x-rewrite-url"
                | "x-method-override"
        )
        && reqwest::header::HeaderName::from_bytes(key.as_bytes()).is_ok()
}
impl Preview {
    pub async fn bind(workspace: i64, wid: &str, document: Value, args: Value) -> Result<Self> {
        let (mut checked, _) = validate_draft(
            "DATASET".into(),
            json!({"kind":"DATASET","document":document}),
        )
        .await?;
        Self::configured(workspace, wid, checked["document"].take(), Some(args))
    }
    /// Frozen editor documents are already validated. Check their policy on
    /// every compilation and again at publication, including transitive inputs.
    pub async fn authorize_publication(
        db: &mut MySqlConnection,
        workspace: i64,
        wid: &str,
        uid: i64,
        doc: &Value,
    ) -> Result<()> {
        Self::configured(workspace, wid, doc.clone(), None)?
            .authorize(db, uid)
            .await
    }
    fn configured(workspace: i64, wid: &str, doc: Value, args: Option<Value>) -> Result<Self> {
        let publishing = args.is_none();
        let args = args.unwrap_or(Value::Null);
        let source = &doc["source"];
        if source["kind"] != "HTTP" || !portable(&args, 0) || args.to_string().len() > 65536 {
            return Err(DENIED);
        }
        let alias = text(&source["connectionRef"])?.to_owned();
        let mut registry: BTreeMap<String, Connection> =
            serde_json::from_str(&std::env::var("VERIQ_HTTP_DATASETS").map_err(|_| DENIED)?)
                .map_err(|_| DENIED)?;
        let connection = registry.remove(&alias).ok_or(DENIED)?;
        let url = reqwest::Url::parse(&connection.origin).map_err(|_| DENIED)?;
        let path = text(&source["path"])?;
        let method = text(&source["method"])?;
        if url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || url.host_str().is_none()
            || path.starts_with("//")
            || path.split('/').any(|s| matches!(s, "." | ".."))
            || connection.workspace_id.to_string() != wid
            || source["environmentVersionId"] != json!(connection.environment_version_id)
            || !connection
                .routes
                .get(path)
                .is_some_and(|methods| methods.contains(method))
            || (method == "GET" && !source["body"].is_null())
        {
            return Err(DENIED);
        }
        if url.domain().is_none()
            && url
                .host_str()
                .and_then(|s| s.trim_matches(['[', ']']).parse::<std::net::IpAddr>().ok())
                != Some(connection.address)
        {
            return Err(DENIED);
        }
        let mapping = &source["mapping"];
        let fields = doc["fields"].as_object().ok_or(DENIED)?;
        let values = mapping["values"].as_object().ok_or(DENIED)?;
        if fields.len() != values.len()
            || fields.keys().any(|k| !values.contains_key(k))
            || ["order", "parentKey"]
                .iter()
                .any(|k| mapping.get(k).is_some() != (doc["shape"] == "TREE"))
        {
            return Err(DENIED);
        }
        let mut headers = BTreeSet::new();
        for name in source["headers"].as_object().ok_or(DENIED)?.keys() {
            let key = name.to_ascii_lowercase();
            if !allowed_header(&key)
                || !headers.insert(key.clone())
                || !connection.request_headers.contains(&key)
            {
                return Err(DENIED);
            }
        }
        let auth = &source["auth"];
        let purpose = text(auth.get("algorithm").unwrap_or(&auth["kind"]))?;
        if !connection.auth_kinds.contains(purpose) {
            return Err(DENIED);
        }
        if purpose != "NONE" {
            let grant = connection
                .credentials
                .get(text(&auth["secretRef"])?)
                .ok_or(DENIED)?;
            if auth["secretVersionId"] != json!(grant.version_id)
                || !grant.purposes.contains(purpose)
            {
                return Err(DENIED);
            }
            if let Some(header) = auth.get("header") {
                let name = text(header)?.to_ascii_lowercase();
                if !allowed_header(&name)
                    || headers.contains(&name)
                    || connection.signature_header.as_ref() != Some(&name)
                {
                    return Err(DENIED);
                }
            }
        }
        let params = if publishing {
            BTreeMap::new()
        } else {
            wire::parameters(source, &args)?
        };
        Ok(Self {
            doc,
            arguments: args,
            params,
            connection,
            alias,
            workspace,
            response: Sha256::new(),
            mapper: mapping::Mapper::new(),
            number: 1,
            cursor: None,
            remaining: 2 * 1024 * 1024,
        })
    }
    pub fn fingerprint(&self, rid: &str) -> Result<Vec<u8>> {
        crate::versions::sample_digest(&crate::editor_hash(&json!([rid, self.doc, self.arguments])))
    }
    pub async fn authorize(&self, db: &mut MySqlConnection, uid: i64) -> Result<()> {
        let account: String =
            query_scalar("SELECT public_id FROM accounts WHERE id=? AND deleted=0 FOR SHARE")
                .bind(uid)
                .fetch_one(&mut *db)
                .await?;
        if !self
            .connection
            .user_ids
            .contains(&Uuid::parse_str(&account).map_err(|_| DENIED)?)
        {
            return Err(DENIED);
        }
        if let Some(env) = self.connection.environment_version_id {
            sqlx::query("SELECT v.id FROM resource_versions v JOIN authoring_resources r ON r.id=v.resource_id AND r.workspace_id=v.workspace_id
                WHERE v.workspace_id=? AND v.public_id=? AND v.deleted=0 AND r.kind='ENVIRONMENT' AND r.deleted=0 AND r.archived=0 FOR SHARE")
                .bind(self.workspace).bind(env.to_string()).fetch_optional(&mut *db).await?.ok_or(DENIED)?;
        }
        let auth = &self.doc["source"]["auth"];
        if auth["kind"] != "NONE" {
            let purpose = text(auth.get("algorithm").unwrap_or(&auth["kind"]))?;
            let version = text(&auth["secretVersionId"])?;
            let identity = format!("dataset:{}", self.alias);
            sqlx::query("SELECT id FROM asset_versions WHERE workspace_id=? AND asset_key=? AND public_id=? AND kind='CREDENTIAL' AND deleted=0 AND JSON_CONTAINS(body,JSON_QUOTE(?),'$.allowedIdentities') FOR SHARE")
                .bind(self.workspace).bind(text(&auth["secretRef"])?).bind(version).bind(&identity).fetch_optional(&mut *db).await?.ok_or(DENIED)?;
            if !self.connection.auth_kinds.contains(purpose) {
                return Err(DENIED);
            }
        }
        Ok(())
    }
    pub async fn next(&mut self, pending: Pending) -> Result<bool> {
        let page = pending
            .send(&mut self.remaining, &mut self.response)
            .await?;
        self.cursor = self.mapper.append(&self.doc, &page)?;
        if self.cursor.is_some() {
            self.number += 1;
            if self.number
                > self.doc["source"]["pagination"]["maxPages"]
                    .as_u64()
                    .ok_or(DENIED)?
            {
                return Err(mapping::PARTIAL);
            }
        }
        Ok(self.cursor.is_some())
    }
    /// Only the lease-bound runtime service consumes raw mapped values.
    pub fn runtime_rows(self) -> Result<(Vec<Value>, Vec<u8>, u64)> {
        if self.cursor.is_some() {
            return Err(mapping::PARTIAL);
        }
        let rows = self.mapper.validated(&self.doc)?;
        if serde_json::to_vec(&rows).map_err(|_| DENIED)?.len() > 512 * 1024 {
            return Err(LIMIT);
        }
        Ok((rows, self.response.finalize().to_vec(), self.number))
    }
    pub fn finish(&mut self) -> Result<Value> {
        std::mem::replace(&mut self.mapper, mapping::Mapper::new()).finish(&self.doc)
    }
}
