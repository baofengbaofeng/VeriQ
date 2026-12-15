//! Read only configured data sources outside the asset transaction. Clients supply a name,
//! never SQL, a host or connection credentials. Imported rows are copied into immutable versions.

use super::*;
use sha2::{Digest, Sha256};
use sqlx::Connection;
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    workspace: i64,
    kind: String,
    url: String,
    #[serde(rename = "caPem")]
    ca_pem: Option<String>,
    #[cfg(feature = "oracle")]
    username: Option<String>,
    #[cfg(feature = "oracle")]
    password: Option<String>,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Import {
    key: String,
    title: String,
    expected_revision: i64,
    source: String,
    expected_sha256: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Captured {
    request: Import,
    kind: String,
    rows: Vec<Value>,
    observed_at: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Rows {
    rows: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Replace {
    id: Uuid,
    expected_revision: i64,
    rows: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Preview {
    id: Uuid,
    expected_revision: i64,
    page: i64,
    size: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Freeze {
    id: Uuid,
    expected_revision: i64,
    key: String,
    title: String,
    expected_asset_revision: i64,
}

const SOURCE_ERROR: AssetError = AssetError {
    code: "SOURCE_UNAVAILABLE",
    status: 502,
};
const LIMIT: AssetError = bad("DATASET_LIMIT");

pub(super) fn public_field(name: &str) -> Result<()> {
    readable(name, 100)?;
    let normalized = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    if [
        "password",
        "passwd",
        "secret",
        "token",
        "authorization",
        "cookie",
        "apikey",
        "privatekey",
        "credential",
    ]
    .iter()
    .any(|word| normalized.contains(word))
    {
        return Err(bad("SENSITIVE_FIELD"));
    }
    Ok(())
}

pub(super) fn validate(rows: &[Value]) -> Result<()> {
    if rows.is_empty() || rows.len() > 10_000 {
        return Err(LIMIT);
    }
    let mut keys = HashSet::new();
    let mut bytes = 0;
    for row in rows {
        let fields = row.as_object().ok_or(INVALID)?;
        if fields.len() > 256 {
            return Err(LIMIT);
        }
        let key = row["key"].as_str().ok_or(INVALID)?;
        readable(key, 100)?;
        if !keys.insert(key) {
            return Err(bad("DUPLICATE_ROW_KEY"));
        }
        bytes += row.to_string().len();
        if bytes > 10 * 1024 * 1024 {
            return Err(LIMIT);
        }
        for (field, value) in fields {
            public_field(field)?;
            match value {
                Value::String(_) | Value::Bool(_) | Value::Null => {}
                Value::Number(n)
                    if n.as_i64()
                        .is_some_and(|i| i.unsigned_abs() <= 9_007_199_254_740_991) => {}
                _ => return Err(bad("INVALID_CELL")),
            }
        }
    }
    Ok(())
}

pub(super) fn precheck(request: Rows) -> Result<Value> {
    validate(&request.rows)?;
    Ok(json!({"rowCount":request.rows.len()}))
}

async fn http_rows(source: &Source) -> Result<Vec<Value>> {
    let url = reqwest::Url::parse(&source.url).map_err(|_| SOURCE_ERROR)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(SOURCE_ERROR);
    }
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .no_proxy();
    // A private root applies only to this registered endpoint. Disable public
    // roots in this mode so that a public certificate cannot replace the pin.
    if let Some(pem) = &source.ca_pem {
        if pem.len() > 65536 {
            return Err(SOURCE_ERROR);
        }
        let ca = reqwest::Certificate::from_pem(pem.as_bytes()).map_err(|_| SOURCE_ERROR)?;
        builder = builder
            .tls_built_in_root_certs(false)
            .add_root_certificate(ca);
    }
    let client = builder.build().map_err(|_| SOURCE_ERROR)?;
    let mut response = client.get(url).send().await.map_err(|_| SOURCE_ERROR)?;
    if !response.status().is_success() {
        return Err(SOURCE_ERROR);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| SOURCE_ERROR)? {
        if bytes.len() + chunk.len() > 10 * 1024 * 1024 {
            return Err(LIMIT);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| INVALID)
}

#[derive(Default)]
struct Snapshot {
    bytes: usize,
    rows: Vec<Value>,
}

impl Snapshot {
    fn push(&mut self, row: Value) -> Result<()> {
        self.bytes += row.to_string().len();
        if self.bytes > 10 * 1024 * 1024 || self.rows.len() >= 10_000 {
            return Err(LIMIT);
        }
        self.rows.push(row);
        Ok(())
    }
}

async fn collect<E>(
    mut stream: impl futures_util::TryStream<Ok = Value, Error = E> + Unpin,
) -> Result<Vec<Value>> {
    use futures_util::TryStreamExt;
    let mut snapshot = Snapshot::default();
    while let Some(row) = stream.try_next().await.map_err(|_| SOURCE_ERROR)? {
        snapshot.push(row)?;
    }
    Ok(snapshot.rows)
}

#[cfg(feature = "mongodb")]
async fn mongo(source: &Source) -> Result<Vec<Value>> {
    use mongodb::{Client, bson::doc};
    let client = Client::with_uri_str(&source.url)
        .await
        .map_err(|_| SOURCE_ERROR)?;
    let collection = client
        .default_database()
        .ok_or(SOURCE_ERROR)?
        .collection::<Value>("veriq_dataset");
    let cursor = collection
        .find(doc! {})
        .projection(doc! {"_id":0})
        .sort(doc! {"key":1})
        .limit(10_001)
        .max_time(Duration::from_secs(8))
        .await
        .map_err(|_| SOURCE_ERROR)?;
    collect(cursor).await
}

#[cfg(feature = "oracle")]
async fn oracle_rows(source: &Source) -> Result<Vec<Value>> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = SLOTS.try_acquire().map_err(|_| SOURCE_ERROR)?;
    let url = source.url.clone();
    let user = source.username.clone().ok_or(SOURCE_ERROR)?;
    let password = zeroize::Zeroizing::new(source.password.clone().ok_or(SOURCE_ERROR)?);
    // Keep a separate permit inside the blocking closure so that a dropped HTTP request
    // cannot bypass the limit while Oracle's native connection setup is still in progress.
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let start = std::time::Instant::now();
        let conn = oracle::Connection::connect(&user, password.as_str(), &url)
            .map_err(|_| SOURCE_ERROR)?;
        conn.set_call_timeout(Some(Duration::from_secs(5)))
            .map_err(|_| SOURCE_ERROR)?;
        let rows = conn
            .query_as::<String>(
                "SELECT row_json FROM veriq_dataset ORDER BY row_key FETCH FIRST 10001 ROWS ONLY",
                &[],
            )
            .map_err(|_| SOURCE_ERROR)?;
        let mut snapshot = Snapshot::default();
        for row in rows {
            if start.elapsed() > Duration::from_secs(10) {
                return Err(SOURCE_ERROR);
            }
            snapshot.push(
                serde_json::from_str(&row.map_err(|_| SOURCE_ERROR)?).map_err(|_| INVALID)?,
            )?;
        }
        Ok(snapshot.rows)
    })
    .await
    .map_err(|_| SOURCE_ERROR)?
}

async fn read(source: &Source) -> Result<Vec<Value>> {
    // The operator provisions a read-only view returning a JSON object per row.
    // The sentinel row turns overflow into an error instead of publishing a truncated table.
    let statement = "SELECT row_json FROM veriq_dataset ORDER BY row_key LIMIT 10001";
    if source.ca_pem.is_some() && source.kind != "HTTP" {
        return Err(SOURCE_ERROR);
    }
    match source.kind.as_str() {
        "HTTP" => http_rows(source).await,
        #[cfg(feature = "mongodb")]
        "MONGODB" => mongo(source).await,
        #[cfg(feature = "oracle")]
        "ORACLE" => oracle_rows(source).await,
        "MYSQL" => {
            let mut db = MySqlConnection::connect(&source.url)
                .await
                .map_err(|_| SOURCE_ERROR)?;
            collect(sqlx::query_scalar(statement).fetch(&mut db)).await
        }
        "POSTGRESQL" => {
            let mut db = sqlx::PgConnection::connect(&source.url)
                .await
                .map_err(|_| SOURCE_ERROR)?;
            collect(sqlx::query_scalar(statement).fetch(&mut db)).await
        }
        _ => Err(INVALID),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckSource {
    source: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewSource {
    source: String,
    expected_sha256: String,
    page: i64,
    size: i64,
}

// Keep browser-visible results behind the caller's second authorization check.
// The wire parser accepts only the source alias and bounded paging parameters.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Observation {
    kind: String,
    sha256: String,
    row_count: usize,
    rows: Option<Vec<Value>>,
    observed_at: String,
}

pub(super) fn observed(data: Observation) -> Value {
    let mut result = json!({"kind":data.kind,"sha256":data.sha256,"rowCount":data.row_count,"observedAt":data.observed_at});
    if let Some(rows) = data.rows {
        result["rows"] = Value::Array(rows);
    }
    result
}

async fn capture(
    workspace: i64,
    alias: &str,
    expected: Option<&str>,
) -> Result<(String, Vec<Value>, String)> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
    readable(alias, 100)?;
    if let Some(digest) = expected
        && (digest.len() != 64
            || !digest
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
    {
        return Err(INVALID);
    }
    let registry: BTreeMap<String, Source> =
        serde_json::from_str(&std::env::var("VERIQ_ASSET_SOURCES").map_err(|_| SOURCE_ERROR)?)
            .map_err(|_| SOURCE_ERROR)?;
    let source = registry
        .get(alias)
        .filter(|s| s.workspace == workspace)
        .ok_or(MISSING)?;
    let _slot = SLOTS.try_acquire().map_err(|_| AssetError {
        code: "SOURCE_BUSY",
        status: 429,
    })?;
    let rows = tokio::time::timeout(Duration::from_secs(10), read(source))
        .await
        .map_err(|_| SOURCE_ERROR)??;
    validate(&rows)?;
    let digest = hex::encode(Sha256::digest(veriq_crypto::canonical_json(json!(&rows))));
    if expected.is_some_and(|e| e != digest) {
        return Err(conflict("SOURCE_CHANGED"));
    }
    Ok((source.kind.clone(), rows, digest))
}

pub(super) async fn inspect(workspace: i64, action: &str, input: Value) -> Result<Value> {
    let (alias, window, expected) = match action {
        "check-dataset" => (parse::<CheckSource>(input)?.source, None, None),
        "preview-dataset" => {
            let p: PreviewSource = parse(input)?;
            let offset = Page {
                page: p.page,
                size: p.size,
                q: String::new(),
            }
            .offset()?;
            (
                p.source,
                Some((offset as usize, p.size as usize)),
                Some(p.expected_sha256),
            )
        }
        _ => return Err(INVALID),
    };
    let (kind, rows, sha256) = capture(workspace, &alias, expected.as_deref()).await?;
    let row_count = rows.len();
    let page = window.map(|(offset, limit)| {
        rows.into_iter()
            .skip(offset)
            .take(limit)
            .collect::<Vec<_>>()
    });
    Ok(
        json!({"kind":kind,"sha256":sha256,"row_count":row_count,"rows":page,"observed_at":chrono::Utc::now()}),
    )
}

pub(super) async fn external(workspace: i64, input: Value) -> Result<Value> {
    if input.get("expectedSha256").is_some_and(Value::is_null) {
        return Err(INVALID);
    }
    let request: Import = parse(input)?;
    readable(&request.key, 100)?;
    readable(&request.title, 200)?;
    if request.expected_revision < 0 {
        return Err(INVALID);
    }
    let (kind, rows, _) = capture(
        workspace,
        &request.source,
        request.expected_sha256.as_deref(),
    )
    .await?;
    Ok(json!({"request":request,"kind":kind,"rows":rows,"observedAt":chrono::Utc::now()}))
}

impl Context<'_> {
    pub(super) async fn save_import(&mut self, captured: Captured) -> Result<Value> {
        validate(&captured.rows)?;
        let Import {
            key,
            title,
            expected_revision,
            source,
            expected_sha256,
        } = captured.request;
        let digest = Sha256::digest(veriq_crypto::canonical_json(json!(&captured.rows)));
        if expected_sha256.is_some_and(|expected| expected != hex::encode(digest)) {
            return Err(conflict("SOURCE_CHANGED"));
        }
        let body = json!({"rows":captured.rows,"provenance":{"source":source,"kind":captured.kind,
            "policy":"SNAPSHOT","observedAt":captured.observed_at,"sha256":hex::encode(digest)}});
        Ok(self
            .insert(versions::Save {
                key,
                title,
                expected_revision,
                kind: "DATASET".into(),
                body,
                dependencies: vec![],
            })
            .await?
            .1)
    }

    pub(super) async fn copy(&mut self, request: Id) -> Result<Value> {
        // Serialize active-copy quotas per account before allocating another temporary table.
        sqlx::query("SELECT id FROM accounts WHERE id=? FOR UPDATE")
            .bind(self.actor)
            .fetch_one(&mut *self.tx)
            .await?;
        sqlx::query("DELETE FROM table_copies WHERE workspace_id=? AND created_by=? AND expires_at<=UTC_TIMESTAMP(6)")
            .bind(self.workspace).bind(self.actor).execute(&mut *self.tx).await?;
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM table_copies WHERE workspace_id=? AND created_by=?",
        )
        .bind(self.workspace)
        .bind(self.actor)
        .fetch_one(&mut *self.tx)
        .await?;
        if count >= 32 {
            return Err(LIMIT);
        }
        let id = Uuid::new_v4();
        let result=sqlx::query("INSERT INTO table_copies
            (workspace_id,public_id,revision,expires_at,row_data,created_by,updated_by)
            SELECT workspace_id,?,1,UTC_TIMESTAMP(6)+INTERVAL 30 MINUTE,body->'$.rows',?,?
            FROM asset_versions WHERE workspace_id=? AND public_id=? AND kind='DATASET' AND deleted=0")
            .bind(id.to_string()).bind(self.actor).bind(self.actor).bind(self.workspace).bind(request.id.to_string())
            .execute(&mut *self.tx).await?;
        if result.rows_affected() != 1 {
            return Err(MISSING);
        }
        Ok(json!({"id":id,"revision":1}))
    }

    async fn working_table(&mut self, id: Uuid, expected: i64) -> Result<i64> {
        let (internal, revision): (i64, i64) = sqlx::query_as(
            "SELECT id,revision FROM table_copies
            WHERE workspace_id=? AND created_by=? AND public_id=? AND deleted=0
            AND expires_at>UTC_TIMESTAMP(6) FOR UPDATE",
        )
        .bind(self.workspace)
        .bind(self.actor)
        .bind(id.to_string())
        .fetch_one(&mut *self.tx)
        .await?;
        if revision != expected {
            return Err(STALE);
        }
        Ok(internal)
    }

    pub(super) async fn replace(&mut self, request: Replace) -> Result<Value> {
        validate(&request.rows)?;
        let internal = self
            .working_table(request.id, request.expected_revision)
            .await?;
        sqlx::query(
            "UPDATE table_copies SET row_data=?,revision=revision+1,
            expires_at=UTC_TIMESTAMP(6)+INTERVAL 30 MINUTE WHERE id=?",
        )
        .bind(Value::Array(request.rows))
        .bind(internal)
        .execute(&mut *self.tx)
        .await?;
        Ok(json!({"id":request.id,"revision":request.expected_revision+1}))
    }

    pub(super) async fn preview(&mut self, request: Preview) -> Result<Value> {
        let offset = Page {
            page: request.page,
            size: request.size,
            q: String::new(),
        }
        .offset()?;
        let internal = self
            .working_table(request.id, request.expected_revision)
            .await?;
        let count: i64 = sqlx::query_scalar(
            "SELECT CAST(JSON_LENGTH(row_data) AS SIGNED) FROM table_copies WHERE id=?",
        )
        .bind(internal)
        .fetch_one(&mut *self.tx)
        .await?;
        let rows: Vec<Value> = sqlx::query_scalar(
            "SELECT JSON_EXTRACT(t.row_data,CONCAT('$[',r.idx-1,']'))
            FROM table_copies t JOIN JSON_TABLE(t.row_data,'$[*]' COLUMNS(idx FOR ORDINALITY)) r
            WHERE t.id=? ORDER BY r.idx LIMIT ? OFFSET ?",
        )
        .bind(internal)
        .bind(request.size)
        .bind(offset)
        .fetch_all(&mut *self.tx)
        .await?;
        Ok(json!({"rows":rows,"revision":request.expected_revision,"total":count}))
    }

    pub(super) async fn freeze(&mut self, request: Freeze) -> Result<Value> {
        let internal = self
            .working_table(request.id, request.expected_revision)
            .await?;
        let rows: Value = sqlx::query_scalar("SELECT row_data FROM table_copies WHERE id=?")
            .bind(internal)
            .fetch_one(&mut *self.tx)
            .await?;
        self.save(versions::Save {
            key: request.key,
            title: request.title,
            kind: "DATASET".into(),
            expected_revision: request.expected_asset_revision,
            dependencies: vec![],
            body: json!({"rows":rows}),
        })
        .await
    }
}
