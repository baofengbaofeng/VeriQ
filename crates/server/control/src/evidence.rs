//! Evidence from operator-registered read-only sources. Recheck the session and the
//! selected defect after external I/O. Receipt, attachment and audit commit together.
use super::*;
use source::Selection;
pub(super) mod attempts;
pub(crate) mod collectors;
pub(super) mod connections;
pub(crate) mod destinations;
pub(super) mod logs;
pub(super) mod observations;
pub(super) mod policy;
pub(crate) mod source;
pub(super) use source::context as repair_context;

const CHECK_TIMEOUT: Fault = Fault(503, "EVIDENCE_CHECK_TIMEOUT");

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Capture {
    defect_id: Uuid,
    expected_revision: i64,
    request_id: Uuid,
    selection: Selection,
}

struct Target {
    pk: i64,
    fingerprint: Vec<u8>,
    replay: Option<Value>,
}

impl Capture {
    async fn target(&self, db: &mut Db, a: &auth::Access) -> Result<Target> {
        // Serialize concurrent captures for the same defect, even across API instances.
        let (pk, revision): (i64, i64) = sqlx::query_as(
            "SELECT id,revision FROM veriq_defects WHERE workspace_id=? \
                AND public_id=? AND deleted=0 FOR UPDATE",
        )
        .bind(a.w)
        .bind(self.defect_id.to_string())
        .fetch_one(&mut *db)
        .await?;
        let fingerprint = digest(serde_json::to_vec(self).map_err(|_| INVALID)?);
        let old=query("SELECT r.request_hash,r.content_hash,f.public_id,f.defect_id,f.deleted
          FROM veriq_source_receipts r JOIN veriq_defect_attachments f ON f.workspace_id=r.workspace_id AND \
                f.id=r.attachment_id
          WHERE r.workspace_id=? AND r.created_by=? AND r.request_key=? AND r.deleted=0 FOR SHARE")
          .bind(a.w).bind(a.uid).bind(self.request_id.to_string()).fetch_optional(&mut *db).await?;
        let replay = if let Some(row) = old {
            checked(
                row.get::<i64, _>("defect_id") == pk
                    && row.get::<Vec<u8>, _>("request_hash") == fingerprint,
                CONFLICT,
            )?;
            checked(row.get::<i8, _>("deleted") == 0, MISSING)?;
            Some(receipt(
                &row.get::<String, _>("public_id"),
                &row.get::<Vec<u8>, _>("content_hash"),
            ))
        } else {
            checked(revision == self.expected_revision, CONFLICT)?;
            None
        };
        Ok(Target {
            pk,
            fingerprint,
            replay,
        })
    }
}

fn receipt(key: &str, hash: &[u8]) -> Value {
    json!({"attachmentId":key,"sha256":hex::encode(hash)})
}

pub(super) async fn handle(
    r: &Request<'_>,
    wid: &str,
    a: &auth::Access,
    action: &str,
) -> Result<Response> {
    checked(a.edit && a.database_query, FORBIDDEN)?;
    let capture = match action {
        "capture-evidence" => Some(parse::<Capture>(r.body)?),
        "check-evidence" => None,
        _ => return Err(MISSING),
    };
    let selection = match &capture {
        Some(c) => c.selection.clone(),
        None => parse(r.body)?,
    };
    let authorize = |current: &auth::Access| {
        checked(
            current.w == a.w && current.uid == a.uid && current.edit && current.database_query,
            FORBIDDEN,
        )
    };
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    authorize(&auth::access(&mut tx, uid, wid).await?)?;
    if let Some(c) = &capture
        && let Some(existing) = c.target(&mut tx, a).await?.replay
    {
        tx.commit().await?;
        return Ok(response(existing));
    }
    let workspace = Uuid::parse_str(wid).map_err(|_| INVALID)?;
    let source = source::registered(workspace, &selection)?;
    audit(
        &mut tx,
        a.w,
        &uid.to_string(),
        "evidence.read",
        &selection.source,
        r.rid,
    )
    .await?;
    tx.commit().await?;

    let value = source.read(workspace, &selection).await?;

    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    authorize(&auth::access(&mut tx, uid, wid).await?)?;
    checked(
        source == source::registered(workspace, &selection)?,
        FORBIDDEN,
    )?;
    let Some(c) = capture else {
        tx.commit().await?;
        return Ok(response(
            json!({"kind":value["kind"],"target":value["target"]}),
        ));
    };
    let target = c.target(&mut tx, a).await?;
    if let Some(existing) = target.replay {
        tx.commit().await?;
        return Ok(response(existing));
    }
    let key = id();
    let bytes = veriq_crypto::canonical_json(value.clone()).into_bytes();
    let hash = digest(&bytes);
    let attachment=query("INSERT INTO veriq_defect_attachments
        (workspace_id,public_id,defect_id,filename,content,created_by,updated_by) VALUES (?,?,?,?,?,?,?)")
        .bind(a.w).bind(&key).bind(target.pk).bind(format!("evidence-{key}.json")).bind(bytes).bind(uid).bind(uid)
        .execute(&mut *tx).await?.last_insert_id();
    query("INSERT INTO veriq_source_receipts
       (workspace_id,attachment_id,request_key,request_hash,content_hash,created_by,updated_by) VALUES (?,?,?,?,?,?,?)")
       .bind(a
           .w)
        .bind(attachment)
        .bind(c
           .request_id
           .to_string())
        .bind(target
           .fingerprint)
        .bind(&hash)
        .bind(uid)
        .bind(uid)
       .execute(&mut *tx).await?;
    audit(
        &mut tx,
        a.w,
        &uid.to_string(),
        "evidence.publish",
        &key,
        r.rid,
    )
    .await?;
    tx.commit().await?;
    Ok(response(receipt(&key, &hash)))
}
