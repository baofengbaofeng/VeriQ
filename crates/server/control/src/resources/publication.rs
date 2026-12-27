use super::*;
use snapshot::VERSION;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Validation {
    revision: i64,
    source_hash: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Publish {
    revision: i64,
    validation_receipt_id: Uuid,
}
pub(super) async fn preview(db: &mut Db, a: &Access, wid: &str, rid: &str) -> Result<Response> {
    let s = snapshot::load(db, a, wid, rid).await?;
    Ok(response(json!({
        "resourceId": rid,
        "candidateVersionId": s.candidate,
        "documentHash": s.document,
        "sourceHash": hex::encode(s.hash),
        "engineVersion": VERSION,
        "revision": s.rev
    })))
}

pub(super) async fn enqueue(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    rid: &str,
) -> Result<Response> {
    let input: Validation = parse(r.body)?;
    checked(
        input.revision > 0
            && input.source_hash.len() == 64
            && input
                .source_hash
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
        INVALID,
    )?;
    let s = snapshot::load(db, a, wid, rid).await?;
    checked(
        s.rev == input.revision && input.source_hash == hex::encode(&s.hash),
        CONFLICT,
    )?;
    let source = s.input.to_string();
    checked(source.len() <= 12 * 1024 * 1024, INVALID)?;
    let cid = id();
    let pk=query("INSERT INTO veriq_compilations(workspace_id,public_id,title,source,dependencies,timeout_ms,\
            state,engine,created_by) VALUES(?,?,?,?,JSON_ARRAY(),90000,'QUEUED',?,?)")
        .bind(a
            .w)
        .bind(&cid)
        .bind(s
            .name)
        .bind(source)
        .bind(editor_engine())
        .bind(a
            .uid)
        .execute(&mut *db).await?
        .last_insert_id() as i64;
    query("INSERT INTO veriq_draft_validations(workspace_id,resource_id,draft_id,compilation_id,candidate_id,\
            source_hash,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?)")
        .bind(a
            .w)
        .bind(s
            .pk)
        .bind(s
            .draft)
        .bind(pk)
        .bind(s
            .candidate)
        .bind(s
            .hash)
        .bind(a
            .uid)
        .bind(a
            .uid)
        .execute(&mut *db).await?;
    audit(
        db,
        a.w,
        &a.uid.to_string(),
        "resource.validate",
        &cid,
        r.rid,
    )
    .await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"id":cid,"workspaceId":wid,"kind":"VALIDATE","state":"QUEUED"})),
    )
        .into_response())
}

pub(crate) async fn status(
    db: &mut Db,
    a: &Access,
    wid: &str,
    cid: &str,
    proof: bool,
) -> Result<Response> {
    let row=query("SELECT c.state,c.diagnostics,c.created_by,r.public_id,r.kind,d.revision,q.source_hash,\
            q.bundle_hash,q.receipt_id,q.validated_at
        FROM veriq_compilations c JOIN veriq_draft_validations q ON q.workspace_id=c.workspace_id AND \
            q.compilation_id=c.id
        JOIN veriq_authoring_resources r ON r.workspace_id=q.workspace_id AND r.id=q.resource_id
        JOIN veriq_authoring_drafts d ON d.workspace_id=q.workspace_id AND d.id=q.draft_id
        WHERE c.workspace_id=? AND c.public_id=? AND c.deleted=0 AND q.deleted=0 AND r.deleted=0 AND d.deleted=0")
        .bind(a.w).bind(cid).fetch_one(db).await?;
    if !a.publish {
        checked(a.uid == row.try_get::<i64, _>("created_by")?, FORBIDDEN)?;
        may_edit(a, row.try_get("kind")?)?;
    }
    let state: &str = row.try_get("state")?;
    if proof {
        checked(state == "VALIDATED", MISSING)?;
        return Ok(response(json!({
                "id": row.try_get::<String,_>("receipt_id")?,
                "workspaceId": wid,
                "resourceId": row.try_get::<String,_>("public_id")?,
            "revision": row.try_get::<i64,_>("revision")?,
                "engineVersion": VERSION,
                "jobId": cid,
                "serverCompilationId": cid,
                "compilerTrust": "MANAGED",
            "sourceHash": hex::encode(row.try_get::<Vec<u8>,_>("source_hash")?),
                "compiledBundleSha256": hex::encode(row.try_get::<Vec<u8>,_>("bundle_hash")?),
            "validatedAt":timestamp(row.try_get("validated_at")?)})));
    }
    let mut body = json!({"id":cid,"workspaceId":wid,"kind":"VALIDATE","state":"FINISHED"});
    match state {
        "QUEUED" => body["state"] = json!("QUEUED"),
        "COMPILING" => body["state"] = json!("RUNNING"),
        "VALIDATED" => body["outcome"] = json!("PASSED"),
        _ => {
            body["outcome"] = json!("FAILED");
            body["errorCode"] = json!("VALIDATION_FAILED");
            body["diagnostics"] = row
                .try_get::<Option<String>, _>("diagnostics")?
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or(json!([]));
        }
    }
    Ok(response(body))
}

pub(crate) async fn publish(r: &Request<'_>, a: &Access, wid: &str, rid: &str) -> Result<Response> {
    checked(a.publish, FORBIDDEN)?;
    let request: Publish = parse(r.body)?;
    checked(
        request.revision > 0 && !request.validation_receipt_id.is_nil(),
        INVALID,
    )?;
    let hash:Vec<u8>=query_scalar("SELECT q.bundle_hash FROM veriq_draft_validations q JOIN \
            veriq_authoring_resources r ON r.workspace_id=q.workspace_id AND r.id=q.resource_id
        WHERE q.workspace_id=? AND r.public_id=? AND q.receipt_id=? AND q.deleted=0 AND q.bundle_hash IS NOT NULL")
        .bind(a
            .w)
        .bind(rid)
        .bind(request
            .validation_receipt_id
            .to_string())
        .fetch_optional(&r
            .app
            .pool).await?
        .ok_or(CONFLICT)?;
    let bundle = sources::object(r.app, &hash).await?;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let current = auth::access(&mut tx, uid, wid).await?;
    checked(
        current.uid == a.uid && current.w == a.w && current.publish,
        FORBIDDEN,
    )?;
    let a = &current;
    let db: &mut Db = &mut tx;
    let row=query("SELECT q.id,q.bundle_hash,q.resource_id,q.draft_id,q.candidate_id,q.source_hash,q.created_by,\
            c.engine,d.revision FROM veriq_draft_validations q
        JOIN veriq_compilations c ON c.workspace_id=q.workspace_id AND c.id=q.compilation_id
        JOIN veriq_authoring_drafts d ON d.workspace_id=q.workspace_id AND d.id=q.draft_id
        JOIN veriq_authoring_resources r ON r.workspace_id=q.workspace_id AND r.id=q.resource_id
        WHERE q.workspace_id=? AND r.public_id=? AND q.receipt_id=? AND q.bundle_hash IS NOT NULL AND \
            c.state='VALIDATED' AND q.deleted=0 AND c.deleted=0 AND d.deleted=0")
        .bind(a
            .w)
        .bind(rid)
        .bind(request
            .validation_receipt_id
            .to_string())
        .fetch_optional(&mut *db).await?
        .ok_or(CONFLICT)?;
    checked(
        hash == row.try_get::<Vec<u8>, _>("bundle_hash")?
            && request.revision == row.try_get::<i64, _>("revision")?
            && row.try_get::<&str, _>("engine")? == editor_engine(),
        CONFLICT,
    )?;
    let s = snapshot::load(db, a, wid, rid).await?;
    checked(
        s.rev == request.revision
            && s.draft == row.try_get::<i64, _>("draft_id")?
            && s.hash == row.try_get::<Vec<u8>, _>("source_hash")?
            && s.candidate == row.try_get::<&str, _>("candidate_id")?,
        CONFLICT,
    )?;
    let author = row.try_get("created_by")?;
    let access = auth::access(db, author, wid).await?;
    may_edit(
        &access,
        s.input["assets"][0]["kind"].as_str().ok_or(INVALID)?,
    )?;
    checked(
        query(
            "SELECT a.id FROM veriq_accounts a LEFT JOIN veriq_account_security sec ON \
            sec.account_id=a.id WHERE a.id=? AND a.deleted=0 AND COALESCE(sec.disabled,0)=0 FOR \
            SHARE",
        )
        .bind(author)
        .fetch_optional(&mut *db)
        .await?
        .is_some(),
        FORBIDDEN,
    )?;
    let prior = query(
        "SELECT created_by,validation_id FROM veriq_resource_versions WHERE workspace_id=? AND \
            public_id=? FOR UPDATE",
    )
    .bind(a.w)
    .bind(&s.candidate)
    .fetch_optional(&mut *db)
    .await?;
    let proof: i64 = row.try_get("id")?;
    if let Some(prior) = prior {
        checked(
            prior.try_get::<i64, _>("created_by")? == a.uid
                && prior.try_get::<i64, _>("validation_id")? == proof,
            CONFLICT,
        )?;
    } else {
        let n: Option<i64> = query_scalar(
            "SELECT version_no FROM veriq_resource_versions WHERE workspace_id=? AND \
                resource_id=? ORDER BY version_no DESC LIMIT 1 FOR UPDATE",
        )
        .bind(a.w)
        .bind(s.pk)
        .fetch_optional(&mut *db)
        .await?;
        let version = query(
            "INSERT INTO veriq_resource_versions(workspace_id,resource_id,public_id,validation_id,\
                version_no,created_by,updated_by) VALUES(?,?,?,?,?,?,?)",
        )
        .bind(a.w)
        .bind(s.pk)
        .bind(&s.candidate)
        .bind(proof)
        .bind(n.unwrap_or(0) + 1)
        .bind(a.uid)
        .bind(a.uid)
        .execute(&mut *db)
        .await?
        .last_insert_id() as i64;
        execution::register(db, a, &s, proof, n.unwrap_or(0) + 1, &bundle).await?;
        if !s.edges.is_empty() {
            query("INSERT INTO veriq_resource_dependencies(workspace_id,version_id,dependency_id,created_by,\
                    updated_by) SELECT ?,?,pk,?,? FROM JSON_TABLE(?,'$[*]' COLUMNS(pk BIGINT PATH '$')) AS t")
                .bind(a.w).bind(version).bind(a.uid).bind(a.uid).bind(json!(s.edges)).execute(&mut *db).await?;
        }
        audit(
            db,
            a.w,
            &a.uid.to_string(),
            "resource.publish",
            &s.candidate,
            r.rid,
        )
        .await?;
    }
    let mut result = history(db, r, a, wid, rid, Some(&s.candidate)).await?;
    tx.commit().await?;
    *result.status_mut() = StatusCode::CREATED;
    Ok(result)
}

pub(super) async fn history(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    rid: &str,
    vid: Option<&str>,
) -> Result<Response> {
    let (page, size) = r.page()?;
    let pk: i64 = query_scalar(
        "SELECT id FROM veriq_authoring_resources WHERE workspace_id=? AND public_id=? AND deleted=0",
    )
    .bind(a.w)
    .bind(rid)
    .fetch_one(&mut *db)
    .await?;
    let total: i64 = query_scalar(
        "SELECT COUNT(*) FROM veriq_resource_versions WHERE workspace_id=? AND \
            resource_id=? AND deleted=0",
    )
    .bind(a.w)
    .bind(pk)
    .fetch_one(&mut *db)
    .await?;
    let rows=query("SELECT v.public_id,v.version_no,v.created_at,d.document_hash,d.content FROM \
            veriq_resource_versions v
        JOIN veriq_draft_validations q ON v.workspace_id=q.workspace_id AND v.validation_id=q.id
        JOIN veriq_authoring_drafts d ON d.workspace_id=q.workspace_id AND d.id=q.draft_id
        WHERE v.workspace_id=? AND v.resource_id=? AND (? IS NULL OR v.public_id=?) AND v.deleted=0 ORDER BY \
            v.version_no DESC LIMIT ? OFFSET ?")
        .bind(a.w).bind(pk).bind(vid).bind(vid).bind(size).bind((page-1)*size).fetch_all(db).await?;
    let mut items = vec![];
    for row in rows {
        items.push(json!({
            "id": row.try_get::<String,_>("public_id")?,
            "versionNo": row.try_get::<i64,_>("version_no")?,
            "workspaceId": wid,
            "resourceId": rid,
            "schemaVersion": "1.0",
        "content": row.try_get::<Value,_>("content")?,
            "sha256": hex::encode(row.try_get::<Vec<u8>,_>("document_hash")?),
            "publishedAt": timestamp(row.try_get("created_at")?)
        }));
    }
    if vid.is_some() {
        return Ok(response(items.pop().ok_or(MISSING)?));
    }
    Ok(response(
        json!({"page":page,"size":size,"total":total,"totalPages":(total+size-1)/size,"items":items}),
    ))
}
