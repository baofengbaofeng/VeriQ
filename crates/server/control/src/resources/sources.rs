//! Read compiled files from the verified descriptor. A path from a caller is
//! always a map key and never a storage path.
use super::*;
static READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
pub(super) async fn object(app: &App, hash: &[u8]) -> Result<Vec<u8>> {
    let _permit = READS
        .try_acquire()
        .map_err(|_| Fault(429, "COMPILED_SOURCE_BUSY"))?;
    let bytes = app.store.get(&compiler::key(hash)).await?;
    checked(
        bytes.len() <= 16 * 1024 * 1024 && digest(&bytes) == hash,
        Fault(410, "COMPILED_BUNDLE_MISMATCH"),
    )?;
    Ok(bytes)
}

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct Browse {
    page: Option<usize>,
    size: Option<usize>,
    q: String,
    exact_path: Option<String>,
    sort: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    path: String,
}

fn render(bundle: Value, hash: &[u8], paged: bool, query: &str) -> Result<Response> {
    let files = bundle["files"].as_object().ok_or(BUSY)?;
    if !paged && !query.is_empty() {
        let file: File = serde_urlencoded::from_str(query).map_err(|_| INVALID)?;
        checked(!file.path.is_empty() && file.path.len() <= 512, INVALID)?;
        let text = files
            .get(&file.path)
            .and_then(Value::as_str)
            .ok_or(MISSING)?;
        return Ok((
            [
                ("content-type", "text/plain; charset=utf-8"),
                ("x-content-type-options", "nosniff"),
                ("cache-control", "private, no-store"),
            ],
            text.to_owned(),
        )
            .into_response());
    }
    let filter: Browse = serde_urlencoded::from_str(query).map_err(|_| INVALID)?;
    let page = filter.page.unwrap_or(1);
    let size = filter.size.unwrap_or(25);
    checked(
        (1..=1000000).contains(&page)
            && (1..=100).contains(&size)
            && filter.q.len() <= 512
            && filter
                .exact_path
                .as_ref()
                .is_none_or(|p| !p.is_empty() && p.len() <= 512),
        INVALID,
    )?;
    let search = filter.q.to_lowercase();
    let mut items = vec![];
    for (path, text) in files {
        if filter.exact_path.as_ref().is_some_and(|p| path != p)
            || !path.to_lowercase().contains(&search)
        {
            continue;
        }
        let bytes = text.as_str().ok_or(BUSY)?.as_bytes();
        items
            .push(json!({"path":path,"sha256":hex::encode(digest(bytes)),"sizeBytes":bytes.len()}));
    }
    let descriptor = hex::encode(hash);
    if !paged {
        return Ok(response(
            json!({"descriptorSha256":descriptor,"files":items}),
        ));
    }
    match filter.sort.as_str() {
        "" => {}
        "sizeBytes:asc" => items.sort_by_key(|e| e["sizeBytes"].as_u64()),
        "sizeBytes:desc" => items.sort_by_key(|e| std::cmp::Reverse(e["sizeBytes"].as_u64())),
        _ => return Err(INVALID),
    }
    let total = items.len();
    let items: Vec<Value> = items
        .into_iter()
        .skip((page - 1) * size)
        .take(size)
        .collect();
    Ok(response(json!({
        "descriptorSha256": descriptor,
        "items": items,
        "page": page,
        "size": size,
        "total": total,
        "totalPages": total.div_ceil(size)
    })))
}
pub(crate) async fn get(
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    rid: &str,
    vid: &str,
    paged: bool,
) -> Result<Response> {
    checked(a.download, FORBIDDEN)?;
    let sql="SELECT q.bundle_hash FROM veriq_resource_versions v JOIN veriq_draft_validations q ON \
            q.workspace_id=v.workspace_id AND q.id=v.validation_id
        JOIN veriq_authoring_resources r ON r.workspace_id=v.workspace_id AND r.id=v.resource_id
        WHERE v.workspace_id=? AND r.public_id=? AND v.public_id=? AND v.deleted=0 AND q.deleted=0 AND r.deleted=0";
    let hash: Vec<u8> = query_scalar(sql)
        .bind(a.w)
        .bind(rid)
        .bind(vid)
        .fetch_one(&r.app.pool)
        .await?;
    let bytes = object(r.app, &hash).await?;
    let result = render(
        serde_json::from_slice(&bytes).map_err(|_| BUSY)?,
        &hash,
        paged,
        r.query,
    )?;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let access = auth::access(&mut tx, uid, wid).await?;
    checked(
        access.w == a.w && access.uid == a.uid && access.download,
        FORBIDDEN,
    )?;
    let current: Vec<u8> = query_scalar(sql)
        .bind(a.w)
        .bind(rid)
        .bind(vid)
        .fetch_one(&mut *tx)
        .await?;
    checked(current == hash, CONFLICT)?;
    tx.commit().await?;
    Ok(result)
}
