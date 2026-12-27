//! Each page is authorized immediately before preparing the request. No
//! database connection is retained during socket I/O or response mapping.
use super::*;
use veriq_assets::HttpPreview;

const LOST: Fault = Fault(404, "TABLE_QUERY_NOT_FOUND");
const LIMIT: Fault = Fault(429, "DATASET_BUSY");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConnectionQuery {
    page: Option<i64>,
    size: Option<i64>,
    #[serde(default)]
    q: String,
}

pub(crate) async fn connections(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
) -> Result<Response> {
    checked(a.edit && !a.archived, FORBIDDEN)?;
    let f: ConnectionQuery = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    let (page, size) = collection::pagination(f.page, f.size.or(Some(25)), &f.q)?;
    let account: String =
        query_scalar("SELECT public_id FROM veriq_accounts WHERE id=? AND deleted=0 FOR SHARE")
            .bind(a.uid)
            .fetch_one(&mut *db)
            .await?;
    let bindings = HttpPreview::connection_bindings(wid, &account)?;
    if bindings.is_empty() {
        return Ok(response(collection::envelope(vec![], page, size, 0)));
    }
    // Apply the same environment visibility rules as preview before counting and paging.
    let rows = query(
        "WITH visible AS (
        SELECT c.ref_id,c.env_id FROM JSON_TABLE(?, '$[*]' COLUMNS(
            ref_id VARCHAR(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs PATH '$[0]',
            env_id VARCHAR(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs PATH '$[1]')) c
        WHERE LOCATE(LOWER(?),LOWER(c.ref_id))>0 AND (c.env_id IS NULL OR EXISTS (
            SELECT 1 FROM veriq_resource_versions v JOIN veriq_authoring_resources res
            ON res.id=v.resource_id AND res.workspace_id=v.workspace_id
            WHERE v.workspace_id=? AND v.public_id=c.env_id AND v.deleted=0
            AND res.kind='ENVIRONMENT' AND res.deleted=0 AND res.archived=0)))
        SELECT counts.total,p.* FROM (SELECT COUNT(*) total FROM visible) counts
        LEFT JOIN (SELECT * FROM visible ORDER BY ref_id LIMIT ? OFFSET ?) p ON TRUE
        ORDER BY p.ref_id",
    )
    .bind(json!(bindings))
    .bind(f.q.trim())
    .bind(a.w)
    .bind(size)
    .bind((page - 1) * size)
    .fetch_all(db)
    .await?;
    let total = rows.first().ok_or(BUSY)?.try_get("total")?;
    let mut items = vec![];
    for row in rows {
        if let Some(id) = row.try_get::<Option<String>, _>("ref_id")? {
            items.push(
                json!({"id":id,"environmentVersionId":row.try_get::<Option<String>, _>("env_id")?}),
            );
        }
    }
    Ok(response(collection::envelope(items, page, size, total)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Input {
    document: Value,
    arguments: Value,
    #[serde(default, deserialize_with = "required_when_present")]
    verify_signature: Option<Probe>,
    #[serde(default, deserialize_with = "required_when_present")]
    sample_page: Option<Sample>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Probe {
    #[serde(with = "veriq_clock")]
    at: time::OffsetDateTime,
    expected: String,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Sample {
    Existing(Page),
    New(Empty),
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    id: Uuid,
    revision: i64,
    page: Option<i64>,
    size: Option<i64>,
    #[serde(default)]
    q: String,
    sort: Option<String>,
}
struct Scope<'a> {
    prior: &'a Access,
    wid: &'a str,
    rid: &'a str,
}
impl Scope<'_> {
    async fn authorize(&self, db: &mut Db, r: &Request<'_>) -> Result<i64> {
        let uid = auth::actor(db, r).await?;
        let a = auth::access(db, uid, self.wid).await?;
        checked(
            uid == self.prior.uid && self.prior.w == a.w && a.edit,
            FORBIDDEN,
        )?;
        query_scalar(
            "SELECT id FROM veriq_authoring_resources WHERE workspace_id=? AND public_id=? AND \
                kind='DATASET' AND archived=0 AND deleted=0 FOR SHARE",
        )
        .bind(a.w)
        .bind(self.rid)
        .fetch_optional(db)
        .await?
        .ok_or(MISSING)
    }
}
async fn page(db: &mut Db, a: &Access, resource: i64, hash: &[u8], p: Page) -> Result<Response> {
    let (page, size) = collection::pagination(p.page, p.size.or(Some(25)), &p.q)?;
    checked(
        p.q.chars().count() <= 254
            && matches!(
                p.sort.as_deref(),
                None | Some("position:asc" | "position:desc")
            ),
        INVALID,
    )?;
    let (pk,values):(i64,Value)=sqlx::query_as("SELECT id,samples FROM veriq_http_preview_samples WHERE \
            workspace_id=? AND resource_id=? AND created_by=? AND public_id=? AND input_hash=? AND deleted=0 \
            AND expires_at>UTC_TIMESTAMP(6) FOR UPDATE")
        .bind(a
            .w)
        .bind(resource)
        .bind(a
            .uid)
        .bind(p
            .id
            .to_string())
        .bind(hash)
        .fetch_optional(&mut *db).await?
        .ok_or(LOST)?;
    checked(p.revision == 1, Fault(409, "STALE_TABLE_QUERY"))?;
    let q = p.q.trim().to_lowercase();
    let mut items = vec![];
    for (pos, item) in values.as_array().ok_or(BUSY)?.iter().enumerate() {
        if q.is_empty()
            || item["fields"]
                .as_array()
                .ok_or(BUSY)?
                .iter()
                .any(|v| v.as_str().is_some_and(|s| s.to_lowercase().contains(&q)))
        {
            items.push(json!({"id":pos.to_string(),"value":item}));
        }
    }
    if p.sort.as_deref() == Some("position:desc") {
        items.reverse()
    }
    let total = items.len() as i64;
    let window = items
        .into_iter()
        .skip(((page - 1) * size) as usize)
        .take(size as usize)
        .collect();
    let mut result = collection::envelope(window, page, size, total);
    result["revision"] = json!(1);
    query(
        "UPDATE veriq_http_preview_samples SET expires_at=UTC_TIMESTAMP(6)+INTERVAL 30 MINUTE WHERE id=?",
    )
    .bind(pk)
    .execute(db)
    .await?;
    Ok(response(result))
}

async fn store(
    db: &mut Db,
    a: &Access,
    resource: i64,
    scope: &[u8],
    data: &Value,
) -> Result<Value> {
    let count: i64 = query_scalar(
        "SELECT COUNT(*) FROM veriq_http_preview_samples WHERE created_by=? AND \
            expires_at>UTC_TIMESTAMP(6) AND deleted=0",
    )
    .bind(a.uid)
    .fetch_one(&mut *db)
    .await?;
    checked(count < 32, LIMIT)?;
    let id = id();
    query("INSERT INTO veriq_http_preview_samples(workspace_id,public_id,resource_id,input_hash,samples,\
            expires_at,created_by,updated_by)
        VALUES(?,?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 30 MINUTE,?,?)")
        .bind(a
            .w)
        .bind(&id)
        .bind(resource)
        .bind(scope)
        .bind(&data["sample"])
        .bind(a
            .uid)
        .bind(a
            .uid)
        .execute(&mut *db).await?;
    let deadline =
        query_scalar("SELECT expires_at FROM veriq_http_preview_samples WHERE public_id=?")
            .bind(&id)
            .fetch_one(db)
            .await?;
    Ok(
        json!({"rowCount":data["rowCount"],"context":{"id":id,"revision":1,"expiresAt":timestamp(deadline)}}),
    )
}

pub(crate) async fn run(r: &Request<'_>, a: &Access, wid: &str, rid: &str) -> Result<Response> {
    static READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
    let _slot = READS.try_acquire().map_err(|_| LIMIT)?;
    let Input {
        document,
        arguments,
        verify_signature,
        sample_page,
    } = parse(r.body)?;
    checked(verify_signature.is_none() || sample_page.is_none(), INVALID)?;
    let scope = Scope { prior: a, wid, rid };
    let mut client = HttpPreview::bind(a.w, wid, document, arguments).await?;
    let hash = client.fingerprint(rid)?;
    if let Some(Sample::Existing(p)) = sample_page {
        r.recheck().await?;
        let mut tx = r.app.pool.begin().await?;
        let resource = scope.authorize(&mut tx, r).await?;
        client.authorize(&mut tx, a.uid).await?;
        let result = page(&mut tx, a, resource, &hash, p).await?;
        tx.commit().await?;
        return Ok(result);
    }
    let probe = verify_signature
        .as_ref()
        .map(|v| (v.at.unix_timestamp(), v.expected.as_str()));
    let verified = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            r.recheck().await?;
            let mut tx = r.app.pool.begin().await?;
            scope.authorize(&mut tx, r).await?;
            let pending = client.prepare(&mut tx, a.uid, probe).await?;
            tx.commit().await?;
            match pending {
                veriq_assets::PreparedPreview::Verified(matched) => {
                    return Ok::<_, Fault>(Some(matched));
                }
                veriq_assets::PreparedPreview::Send(request) => {
                    if !client.next(*request).await? {
                        return Ok(None);
                    }
                }
            }
        }
    })
    .await
    .map_err(|_| Fault(504, "DATASET_REQUEST_TIMEOUT"))??;
    let data = match verified {
        Some(matched) => json!({"signatureMatches":matched}),
        None => client.finish()?,
    };
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    if sample_page.is_some() {
        query("SELECT id FROM veriq_accounts WHERE id=? AND deleted=0 FOR UPDATE")
            .bind(a.uid)
            .fetch_one(&mut *tx)
            .await?;
    }
    let resource = scope.authorize(&mut tx, r).await?;
    client.authorize(&mut tx, a.uid).await?;
    audit(
        &mut tx,
        a.w,
        &a.uid.to_string(),
        "dataset.http.previewed",
        rid,
        r.rid,
    )
    .await?;
    let data = if sample_page.is_some() {
        store(&mut tx, a, resource, &hash, &data).await?
    } else {
        data
    };
    tx.commit().await?;
    Ok(response(data))
}
