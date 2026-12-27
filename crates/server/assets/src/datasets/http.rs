//! A published environment is sufficient for an HTTP dataset. Legacy named
//! connections retain their endpoint pins, credential and workspace bindings.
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
pub(super) struct Connection {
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
    connection: Option<Connection>,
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
    /// Only disclose the two public identifiers. Preview and publication still check all grants.
    pub fn connection_bindings(wid: &str, account: &str) -> Result<Vec<(String, Option<Uuid>)>> {
        let raw = match std::env::var("VERIQ_HTTP_DATASETS") {
            Ok(raw) => raw,
            Err(std::env::VarError::NotPresent) => return Ok(Vec::new()),
            Err(_) => return Err(DENIED),
        };
        let account = Uuid::parse_str(account).map_err(|_| DENIED)?;
        let registry: BTreeMap<String, Connection> =
            serde_json::from_str(&raw).map_err(|_| DENIED)?;
        Ok(registry
            .into_iter()
            .filter(|(id, entry)| {
                entry.workspace_id.to_string() == wid
                    && entry.user_ids.contains(&account)
                    && Uuid::parse_str(id)
                        .is_ok_and(|uuid| uuid.hyphenated().to_string().eq_ignore_ascii_case(id))
            })
            .map(|(id, entry)| (id, entry.environment_version_id))
            .collect())
    }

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
        let path = text(&source["path"])?;
        let method = text(&source["method"])?;
        if path.starts_with("//")
            || path.split('/').any(|s| matches!(s, "." | ".."))
            || (method == "GET" && !source["body"].is_null())
        {
            return Err(DENIED);
        }
        let alias = text(if source["connectionRef"].is_null() {
            &source["environmentVersionId"]
        } else {
            &source["connectionRef"]
        })?
        .to_owned();
        let connection = if source["connectionRef"].is_null() {
            Uuid::parse_str(&alias).map_err(|_| DENIED)?;
            None
        } else {
            let mut registry: BTreeMap<String, Connection> =
                serde_json::from_str(&std::env::var("VERIQ_HTTP_DATASETS").map_err(|_| DENIED)?)
                    .map_err(|_| DENIED)?;
            let entry = registry.remove(&alias).ok_or(DENIED)?;
            let url = reqwest::Url::parse(&entry.origin).map_err(|_| DENIED)?;
            if url.scheme() != "https"
                || !url.username().is_empty()
                || url.password().is_some()
                || url.path() != "/"
                || url.query().is_some()
                || url.fragment().is_some()
                || url.host_str().is_none()
                || entry.workspace_id.to_string() != wid
                || source["environmentVersionId"] != json!(entry.environment_version_id)
                || !entry
                    .routes
                    .get(path)
                    .is_some_and(|methods| methods.contains(method))
                || (url.domain().is_none()
                    && url
                        .host_str()
                        .and_then(|s| s.trim_matches(['[', ']']).parse::<std::net::IpAddr>().ok())
                        != Some(entry.address))
            {
                return Err(DENIED);
            }
            Some(entry)
        };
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
                || connection
                    .as_ref()
                    .is_some_and(|c| !c.request_headers.contains(&key))
            {
                return Err(DENIED);
            }
        }
        let auth = &source["auth"];
        let purpose = text(auth.get("algorithm").unwrap_or(&auth["kind"]))?;
        if connection
            .as_ref()
            .is_some_and(|c| !c.auth_kinds.contains(purpose))
        {
            return Err(DENIED);
        }
        if purpose != "NONE" {
            if let Some(connection) = &connection {
                let grant = connection
                    .credentials
                    .get(text(&auth["secretRef"])?)
                    .ok_or(DENIED)?;
                if auth["secretVersionId"] != json!(grant.version_id)
                    || !grant.purposes.contains(purpose)
                {
                    return Err(DENIED);
                }
            }
            if let Some(header) = auth.get("header") {
                let name = text(header)?.to_ascii_lowercase();
                if !allowed_header(&name)
                    || headers.contains(&name)
                    || connection
                        .as_ref()
                        .is_some_and(|c| c.signature_header.as_ref() != Some(&name))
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
        self.authorized_source(db, uid).await.map(|_| ())
    }
    async fn authorized_source(&self, db: &mut MySqlConnection, uid: i64) -> Result<Source> {
        let account: String =
            query_scalar("SELECT public_id FROM veriq_accounts WHERE id=? AND deleted=0 FOR SHARE")
                .bind(uid)
                .fetch_one(&mut *db)
                .await?;
        let account = Uuid::parse_str(&account).map_err(|_| DENIED)?;
        let env = &self.doc["source"]["environmentVersionId"];
        let api: Option<Value> = if let Some(id) = env.as_str() {
            Some(query_scalar("SELECT JSON_EXTRACT(d.content, '$.document.apiBaseURL') FROM \
                    veriq_resource_versions v
                JOIN veriq_authoring_resources r ON r.id=v.resource_id AND r.workspace_id=v.workspace_id
                JOIN veriq_draft_validations q ON q.workspace_id=v.workspace_id AND q.resource_id=v.resource_id \
                    AND q.id=v.validation_id
                JOIN veriq_authoring_drafts d ON d.workspace_id=v.workspace_id AND d.resource_id=v.resource_id \
                    AND d.id=q.draft_id
                WHERE v.workspace_id=? AND v.public_id=? AND v.deleted=0 AND q.deleted=0 AND d.deleted=0 AND \
                    r.kind='ENVIRONMENT' AND r.deleted=0 AND r.archived=0 FOR SHARE")
                .bind(self.workspace).bind(id).fetch_optional(&mut *db).await?.ok_or(DENIED)?)
        } else {
            None
        };
        let source = if let Some(c) = &self.connection {
            if !c.user_ids.contains(&account) {
                return Err(DENIED);
            }
            json!({"kind":"HTTP","workspace":self.workspace,"url":c.origin,"address":c.address,"caPem":c.ca_pem})
        } else {
            let url = reqwest::Url::parse(text(&api.ok_or(DENIED)?)?).map_err(|_| DENIED)?;
            if !matches!(url.scheme(), "https" | "http")
                || !url.username().is_empty()
                || url.password().is_some()
                || url.host().is_none()
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return Err(DENIED);
            }
            json!({"kind":"HTTP","workspace":self.workspace,"url":url.origin().ascii_serialization()})
        };
        let auth = &self.doc["source"]["auth"];
        if auth["kind"] != "NONE" {
            let version = text(&auth["secretVersionId"])?;
            let identity = format!("dataset:{}", self.alias);
            sqlx::query("SELECT id FROM veriq_asset_versions WHERE workspace_id=? AND asset_key=? AND \
                    public_id=? AND kind='CREDENTIAL' AND deleted=0 AND JSON_CONTAINS(body,JSON_QUOTE(?),\
                    '$.allowedIdentities') FOR SHARE")
                .bind(self
                    .workspace)
                .bind(text(&auth["secretRef"])?)
                .bind(version)
                .bind(&identity)
                .fetch_optional(&mut *db).await?
                .ok_or(DENIED)?;
        }
        serde_json::from_value(source).map_err(|_| DENIED)
    }
    pub async fn next(&mut self, pending: Pending) -> Result<bool> {
        let page = pending
            .send(&mut self.remaining, &mut self.response)
            .await?;
        self.cursor = self.mapper.append(&self.doc, &page)?;
        if self.cursor.is_some() {
            self.number += 1;
            if self.doc["source"]["pagination"]["maxPages"]
                .as_u64()
                .is_some_and(|limit| self.number > limit)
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
