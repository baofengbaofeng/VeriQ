//! Only published dataset versions can cross workspaces. Neither the
//! directory nor the write accepts a caller-supplied document.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Search {
    source_workspace_id: Uuid,
    page: Option<i64>,
    size: Option<i64>,
    #[serde(default)]
    q: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CopyRequest {
    source_workspace_id: Uuid,
    source_dataset_version_id: Uuid,
    key: String,
    name: String,
}
async fn source(db: &mut Db, a: &Access, source: Uuid) -> Result<i64> {
    checked(a.edit, FORBIDDEN)?;
    let from = auth::access(db, a.uid, &source.to_string()).await?;
    checked(from.download, FORBIDDEN)?;
    Ok(from.w)
}
pub(crate) async fn catalog(db: &mut Db, r: &Request<'_>, a: &Access) -> Result<Response> {
    checked(a.edit && r.scope().is_none(), FORBIDDEN)?;
    let f: Search = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    let from = source(db, a, f.source_workspace_id).await?;
    let (page, size) = collection::pagination(f.page, f.size, &f.q)?;
    let term = f.q.trim().to_lowercase();
    let entries=query("WITH visible AS (
        SELECT ar.public_id AS resource_id,ar.resource_key,ar.name,v.public_id,v.version_no
        FROM veriq_authoring_resources ar JOIN veriq_resource_versions v ON ar.workspace_id=v.workspace_id AND \
            ar.id=v.resource_id
        WHERE ar.workspace_id=? AND ar.kind='DATASET' AND ar.deleted=0 AND v.deleted=0
        AND (LOCATE(?,LOWER(ar.resource_key))>0 OR LOCATE(?,LOWER(ar.name))>0
        OR LOCATE(?,v.public_id)>0 OR LOCATE(?,CAST(v.version_no AS CHAR))>0))
        SELECT counts.total,p.* FROM (SELECT COUNT(*) total FROM visible) counts
        LEFT JOIN (SELECT * FROM visible ORDER BY resource_key,version_no,public_id LIMIT ? OFFSET ?) p ON TRUE
        ORDER BY p.resource_key,p.version_no,p.public_id")
        .bind(from).bind(&term).bind(&term).bind(&term).bind(&term).bind(size).bind((page-1)*size).fetch_all(db).await?;
    let total = entries.first().ok_or(BUSY)?.try_get("total")?;
    let mut items = vec![];
    for row in entries {
        if let Some(id) = row.try_get::<Option<String>, _>("public_id")? {
            items.push(
                json!({"versionId":id,"versionNo":row.try_get::<i64,_>("version_no")?,
            "resourceId": row.try_get::<String,_>("resource_id")?,
            "key": row.try_get::<String,_>("resource_key")?.to_ascii_uppercase(),
            "name":row.try_get::<String,_>("name")?}),
            );
        }
    }
    Ok(response(collection::envelope(items, page, size, total)))
}

fn detach(content: &mut Value) {
    let doc = &mut content["document"];
    if doc["source"]["kind"] == "HTTP" {
        let s = &mut doc["source"];
        s["connectionRef"] = Value::Null;
        s["environmentVersionId"] = Value::Null;
        if s["auth"]["kind"] != "NONE" {
            s["auth"]["secretRef"] = Value::Null;
            s["auth"]["secretVersionId"] = Value::Null;
        }
    }
}

const PUBLISHED:&str=" FROM veriq_resource_versions v
    JOIN veriq_authoring_resources ar ON ar.workspace_id=v.workspace_id AND ar.id=v.resource_id
    JOIN veriq_draft_validations q ON v.workspace_id=q.workspace_id AND q.id=v.validation_id AND \
        q.resource_id=v.resource_id
    JOIN veriq_authoring_drafts d ON d.workspace_id=q.workspace_id AND d.id=q.draft_id AND \
        d.resource_id=v.resource_id
    WHERE v.workspace_id=? AND v.public_id=? AND ar.kind='DATASET' AND ar.deleted=0 AND v.deleted=0 AND \
        d.deleted=0 AND q.deleted=0 FOR SHARE";

pub(crate) async fn copy(r: &Request<'_>, prior: &Access, wid: &str) -> Result<Response> {
    let input: CopyRequest = parse(r.body)?;
    static COPIES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let _guard = COPIES
        .try_acquire()
        .map_err(|_| Fault(429, "VALIDATION_BUSY"))?;
    checked(
        r.query.is_empty() && valid_key(&input.key) && valid_name(&input.name),
        INVALID,
    )?;
    let version = input.source_dataset_version_id.to_string();
    let mut tx = r.app.pool.begin().await?;
    let from = source(&mut tx, prior, input.source_workspace_id).await?;
    let (mut content, sum): (Value, Vec<u8>) =
        sqlx::query_as(&format!("SELECT d.content,d.document_hash{PUBLISHED}"))
            .bind(from)
            .bind(&version)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(MISSING)?;
    tx.commit().await?;
    // Release the pooled connection during CPU-bound verification and validation.
    let (content, sum) = tokio::task::spawn_blocking(move || {
        checked(veriq_assets::editor_hash(&content) == sum, CONFLICT)?;
        detach(&mut content);
        Ok::<_, Fault>((content, sum))
    })
    .await
    .map_err(|_| BUSY)??;
    let (content, hash) = veriq_assets::validate_draft("DATASET".into(), content).await?;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let a = auth::access(&mut tx, uid, wid).await?;
    checked(
        uid == prior.uid
            && prior.w == a.w
            && source(&mut tx, &a, input.source_workspace_id).await? == from,
        FORBIDDEN,
    )?;
    let current: Vec<u8> = query_scalar(&format!("SELECT d.document_hash{PUBLISHED}"))
        .bind(from)
        .bind(&version)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MISSING)?;
    checked(current == sum, CONFLICT)?;
    if content["document"]["source"]["kind"] == "HTTP" {
        checked(veriq_settings::lock_current(&mut tx).await, CONFLICT)?;
    }
    let header = Header {
        key: input.key,
        name: input.name,
        request: None,
    };
    let (pk, rid, _) = create(&mut tx, &a, header, "DATASET", &hash).await?;
    environment_identity::pins(&mut tx, a.w, wid, &content, true).await?;
    snapshot::dependencies(&mut tx, a.w, pk, &content, true).await?;
    query("INSERT INTO veriq_authoring_drafts(workspace_id,resource_id,revision,content,document_hash,\
            created_by,updated_by) VALUES(?,?,1,?,?,?,?)")
        .bind(a.w).bind(pk).bind(content).bind(hash).bind(uid).bind(uid).execute(&mut *tx).await?;
    audit(
        &mut tx,
        a.w,
        &uid.to_string(),
        "dataset.copied",
        &rid,
        r.rid,
    )
    .await?;
    audit(
        &mut tx,
        from,
        &uid.to_string(),
        "dataset.exported",
        &version,
        r.rid,
    )
    .await?;
    let mut result = directory::detail(&mut tx, &a, wid, &rid).await?;
    tx.commit().await?;
    *result.status_mut() = StatusCode::CREATED;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn detach_only_workspace_references() {
        let mut doc = json!({
            "document": {
                "source": {
                "kind": "HTTP",
                "environmentVersionId": "env",
                "connectionRef": "connection",
        "auth":{"kind":"BEARER","secretRef":"credential","secretVersionId":"version"},"path":"/orders"}}});
        detach(&mut doc);
        assert_eq!(
            doc["document"]["source"],
            json!({"kind":"HTTP","connectionRef":null,"environmentVersionId":null,
        "auth":{"kind":"BEARER","secretRef":null,"secretVersionId":null},"path":"/orders"})
        );
    }
}
