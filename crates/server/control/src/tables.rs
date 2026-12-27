//! Workspace-scoped transient editor queries. Only the owning employee can
//! replace, read, renew or close a context, including through another API.
use super::*;
use auth::Access;
use projection::{Entry, Projection, prepare};
mod page;
mod projection;
pub(super) use page::read;
pub(super) const LIMIT: usize = 64 * 1024 * 1024 + 4096;
const STALE: Fault = Fault(409, "STALE_TABLE_QUERY");
const LOST: Fault = Fault(404, "TABLE_QUERY_NOT_FOUND");
const OUTDATED: Fault = Fault(409, "STALE_REVISION");
const QUOTA: Fault = Fault(429, "TABLE_QUERY_LIMIT");
const INVALID: Fault = Fault(400, "INVALID_REQUEST");

pub(super) async fn receive(state: State<App>, request: axum::extract::Request) -> Response {
    static WRITERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let Ok(_permit) = WRITERS.try_acquire() else {
        return QUOTA.render(&id());
    };
    let (parts, body) = request.into_parts();
    match tokio::time::timeout(Duration::from_secs(90), axum::body::to_bytes(body, LIMIT)).await {
        Ok(Ok(body)) => http(state, parts.method, parts.uri, parts.headers, body).await,
        Ok(Err(_)) => projection::LARGE.render(&id()),
        Err(_) => Fault(408, "TABLE_QUERY_TIMEOUT").render(&id()),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Draft {
    resource_id: Uuid,
    revision: i64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    kind: String,
    #[serde(default, deserialize_with = "required_when_present")]
    rows: Option<Vec<Entry>>,
    #[serde(default, deserialize_with = "required_when_present")]
    draft: Option<Draft>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Replace {
    revision: i64,
    rows: Vec<Entry>,
}

async fn lock(db: &mut Db, a: &Access, id: &str) -> Result<MySqlRow> {
    let row=query("SELECT id,kind,step_count,revision,CAST(expires_at<=UTC_TIMESTAMP(6) AS SIGNED) AS expired
        FROM veriq_editor_queries WHERE workspace_id=? AND created_by=? AND public_id=? AND deleted=0 FOR UPDATE")
        .bind(a.w).bind(a.uid).bind(id).fetch_optional(db).await?.ok_or(LOST)?;
    checked(
        row.try_get::<i64, _>("expired")? == 0,
        Fault(410, "TABLE_QUERY_EXPIRED"),
    )?;
    Ok(row)
}

async fn snapshot(r: &Request<'_>, a: &Access, draft: &Draft) -> Result<Vec<Entry>> {
    checked(draft.revision > 0 && !draft.resource_id.is_nil(), INVALID)?;
    let data:Value=query_scalar("SELECT d.content->'$.document.source.rows' FROM veriq_authoring_resources ar
        JOIN veriq_authoring_drafts d ON d.workspace_id=ar.workspace_id AND d.resource_id=ar.id
        WHERE ar.workspace_id=? AND ar.public_id=? AND ar.kind='DATASET' AND ar.archived=0 AND ar.deleted=0
        AND d.revision=? AND d.deleted=0 AND d.content->>'$.document.source.kind'='STATIC'")
        .bind(a.w).bind(draft.resource_id.to_string()).bind(draft.revision)
        .fetch_optional(&r.app.pool).await?.ok_or(OUTDATED)?;
    let Value::Array(rows) = data else {
        return Err(INVALID);
    };
    Ok(rows
        .into_iter()
        .enumerate()
        .map(|(index, row)| {
            let mut value = serde_json::Map::new();
            value.insert("row".into(), row);
            value.insert("index".into(), json!(index));
            Entry {
                id: index.to_string(),
                value: Value::Object(value),
            }
        })
        .collect())
}
async fn replace(
    db: &mut Db,
    a: &Access,
    id: &str,
    revision: i64,
    kind: &str,
    projection: Projection,
) -> Result<Response> {
    let original = if revision == 0 {
        None
    } else {
        let row = lock(db, a, id).await?;
        checked(
            row.try_get::<i64, _>("revision")? == revision
                && row.try_get::<&str, _>("kind")? == kind,
            STALE,
        )?;
        Some(row.try_get::<i64, _>("id")?)
    };
    let (count,bytes):(i64,i64)=sqlx::query_as("SELECT COUNT(*),CAST(COALESCE(SUM(byte_count),0) AS SIGNED)
        FROM veriq_editor_queries WHERE created_by=? AND expires_at>UTC_TIMESTAMP(6) AND deleted=0 AND id<>?")
        .bind(a.uid).bind(original.unwrap_or(0)).fetch_one(&mut *db).await?;
    checked(
        count < 32 && bytes + projection.bytes <= 128 * 1024 * 1024,
        QUOTA,
    )?;
    let pk = if let Some(pk) = original {
        query("DELETE FROM veriq_editor_query_parts WHERE workspace_id=? AND query_id=?")
            .bind(a.w)
            .bind(pk)
            .execute(&mut *db)
            .await?;
        query("UPDATE veriq_editor_queries SET revision=revision+1,expires_at=UTC_TIMESTAMP(6)+INTERVAL 30 MINUTE,
            byte_count=?,step_count=? WHERE id=?")
            .bind(projection
                .bytes)
            .bind(projection
                .steps)
            .bind(pk)
            .execute(&mut *db).await?;
        pk
    } else {
        query("INSERT INTO veriq_editor_queries(workspace_id,public_id,kind,revision,expires_at,byte_count,\
                step_count,created_by,updated_by)
            VALUES(?,?,?,1,UTC_TIMESTAMP(6)+INTERVAL 30 MINUTE,?,?,?,?)")
            .bind(a.w).bind(id).bind(kind).bind(projection.bytes).bind(projection.steps).bind(a.uid).bind(a.uid)
            .execute(&mut *db).await?.last_insert_id() as i64
    };
    for (pos, block) in projection.parts {
        query("INSERT INTO veriq_editor_query_parts(workspace_id,query_id,first_position,entries,created_by,\
                updated_by)
            VALUES(?,?,?,?,?,?)")
            .bind(a
                .w)
            .bind(pk)
            .bind(pos)
            .bind(block)
            .bind(a
                .uid)
            .bind(a
                .uid)
            .execute(&mut *db).await?;
    }
    let expiry = query_scalar("SELECT expires_at FROM veriq_editor_queries WHERE id=?")
        .bind(pk)
        .fetch_one(db)
        .await?;
    Ok(response(
        json!({"id":id,"revision":revision+1,"expiresAt":timestamp(expiry)}),
    ))
}

pub(super) async fn write(
    r: &Request<'_>,
    prior: &Access,
    wid: &str,
    tail: &[&str],
) -> Result<Response> {
    let body = r.body.to_vec();
    let (id, revision, kind, rows, draft) = match (r.method, tail) {
        ("POST", ["import-preview"]) => {
            let report = tokio::task::spawn_blocking(move || veriq_assets::preflight(&body))
                .await
                .map_err(|_| BUSY)??;
            r.recheck().await?;
            let mut tx = r.app.pool.begin().await?;
            let uid = auth::actor(&mut tx, r).await?;
            checked(
                uid == prior.uid && auth::access(&mut tx, uid, wid).await?.w == prior.w,
                FORBIDDEN,
            )?;
            tx.commit().await?;
            return Ok(response(report));
        }
        ("POST", []) => {
            let input: Source = tokio::task::spawn_blocking(move || parse(&body))
                .await
                .map_err(|_| BUSY)??;
            let rows = match (input.rows, &input.draft) {
                (Some(rows), None) => rows,
                (None, Some(draft)) if input.kind == "DATASET_ROWS" => {
                    snapshot(r, prior, draft).await?
                }
                _ => return Err(INVALID),
            };
            (id(), 0, input.kind, rows, input.draft)
        }
        ("PUT", [id]) => {
            let data: Replace = tokio::task::spawn_blocking(move || parse(&body))
                .await
                .map_err(|_| BUSY)??;
            checked(data.revision > 0, INVALID)?;
            let kind = query_scalar(
                "SELECT kind FROM veriq_editor_queries WHERE workspace_id=? AND created_by=? \
                    AND public_id=? AND deleted=0",
            )
            .bind(prior.w)
            .bind(prior.uid)
            .bind(id)
            .fetch_optional(&r.app.pool)
            .await?
            .ok_or(LOST)?;
            (id.to_string(), data.revision, kind, data.rows, None)
        }
        _ => return Err(MISSING),
    };
    let (kind, projection) =
        tokio::task::spawn_blocking(move || prepare(&kind, rows).map(|p| (kind, p)))
            .await
            .map_err(|_| BUSY)??;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    // Acquire the exclusive quota lock before actor() requests its shared account lock.
    query("SELECT id FROM veriq_accounts WHERE id=? AND deleted=0 FOR UPDATE")
        .bind(prior.uid)
        .fetch_one(&mut *tx)
        .await?;
    let uid = auth::actor(&mut tx, r).await?;
    let a = auth::access(&mut tx, uid, wid).await?;
    checked(uid == prior.uid && a.w == prior.w, FORBIDDEN)?;
    if let Some(draft) = draft {
        let resource: i64 = query_scalar(
            "SELECT id FROM veriq_authoring_resources WHERE workspace_id=? AND \
                public_id=? AND archived=0 AND deleted=0 FOR SHARE",
        )
        .bind(a.w)
        .bind(draft.resource_id.to_string())
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(OUTDATED)?;
        let revision: Option<i64> = query_scalar(
            "SELECT MAX(revision) FROM veriq_authoring_drafts WHERE \
                workspace_id=? AND resource_id=? AND deleted=0",
        )
        .bind(a.w)
        .bind(resource)
        .fetch_one(&mut *tx)
        .await?;
        checked(revision == Some(draft.revision), OUTDATED)?;
    }
    let result = replace(&mut tx, &a, &id, revision, &kind, projection).await?;
    tx.commit().await?;
    Ok(result)
}

pub(super) async fn cleanup(pool: &MySqlPool) -> Result<()> {
    static NEXT: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
    use std::sync::atomic::Ordering::Relaxed;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    if NEXT
        .fetch_update(Relaxed, Relaxed, |v| (v <= now).then_some(now + 15))
        .is_err()
    {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    query("DELETE FROM veriq_http_preview_samples WHERE expires_at<=UTC_TIMESTAMP(6) ORDER BY expires_at LIMIT \
            32").execute(&mut *tx).await?;
    let expired: Vec<i64> = query_scalar(
        "SELECT id FROM veriq_editor_queries WHERE expires_at<=UTC_TIMESTAMP(6) \
            ORDER BY expires_at LIMIT 8 FOR UPDATE SKIP LOCKED",
    )
    .fetch_all(&mut *tx)
    .await?;
    for id in expired {
        query("DELETE FROM veriq_editor_queries WHERE id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}
