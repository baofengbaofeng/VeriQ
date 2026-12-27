//! The managed compiler signs off on a particular draft, never a script
//! supplied by the client. No publication is created by a trial.
use super::*;
use veriq_assets::execution::trial::Trial;

pub(crate) async fn create(r: &Request<'_>, a: &Access, wid: &str) -> Result<Response> {
    checked(a.edit && a.execute, FORBIDDEN)?;
    let trial: Trial = parse(r.body)?;
    trial.validate()?;
    let key = header(r.headers, "idempotency-key").ok_or(INVALID)?;
    checked(
        r.headers.get_all("idempotency-key").iter().count() == 1
            && Uuid::parse_str(key).is_ok_and(|id| !id.is_nil() && id.to_string() == key)
            && r.body.len() <= 131072,
        INVALID,
    )?;
    let hash = digest(veriq_crypto::canonical_json(parse::<Value>(r.body)?));
    let job = trial.draft_validation_job_id.to_string();
    let (bundle_hash,resource_id):(Vec<u8>,String)=sqlx::query_as("SELECT q.bundle_hash,r.public_id FROM \
            veriq_draft_validations q
        JOIN veriq_compilations c ON c.workspace_id=q.workspace_id AND c.id=q.compilation_id
        JOIN veriq_authoring_resources r ON r.workspace_id=q.workspace_id AND r.id=q.resource_id
        WHERE q.workspace_id=? AND c.public_id=? AND q.created_by=? AND q.deleted=0 AND q.bundle_hash IS NOT NULL")
        .bind(a.w).bind(&job).bind(a.uid).fetch_optional(&r.app.pool).await?.ok_or(CONFLICT)?;
    let bundle = sources::object(r.app, &bundle_hash).await?;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let current = auth::access(&mut tx, uid, wid).await?;
    checked(
        current.uid == a.uid && current.w == a.w && current.edit && current.execute,
        FORBIDDEN,
    )?;
    let a = &current;
    let db: &mut Db = &mut tx;
    let device:i64=query_scalar("SELECT d.id FROM veriq_runtimes d JOIN veriq_device_permissions dp ON \
            dp.workspace_id=d.workspace_id AND dp.runtime_id=d.id
        JOIN veriq_accounts u ON u.id=? AND u.deleted=0
        WHERE d.workspace_id=? AND d.public_id=? AND d.enrolled=1 AND d.deleted=0 AND d.engine=?
        AND dp.deleted=0 AND dp.managed=1 AND dp.credential_delivery=1
        AND NOT EXISTS(SELECT 1 FROM veriq_account_security sec WHERE sec.account_id=dp.owner_id AND \
            sec.disabled=1 FOR SHARE)
        AND (dp.owner_id=u.id OR dp.workspace_access=1 OR JSON_CONTAINS(dp.member_ids,JSON_QUOTE(u.public_id))) \
            FOR SHARE")
        .bind(uid)
        .bind(a
            .w)
        .bind(trial
            .runtime_ids[0]
            .to_string())
        .bind(editor_engine())
        .fetch_optional(&mut *db).await?
        .ok_or(FORBIDDEN)?;
    // Lock the resource by public ID before joining its validation by primary
    // key. Taking a shared lock in the opposite order deadlocks concurrent
    // replays when both upgrade the same row for the snapshot.
    let s = snapshot::load(db, a, wid, &resource_id).await?;
    let row=query("SELECT q.id,q.draft_id,q.source_hash,q.candidate_id FROM veriq_draft_validations q
        JOIN veriq_compilations c ON c.workspace_id=q.workspace_id AND c.id=q.compilation_id
        JOIN veriq_authoring_resources r ON r.workspace_id=q.workspace_id AND r.id=q.resource_id
        WHERE q.workspace_id=? AND c.public_id=? AND q.created_by=? AND q.bundle_hash=? AND q.receipt_id IS NOT NULL
        AND c.state='VALIDATED' AND c.engine=? AND r.kind='CASE' AND r.public_id=? AND q.deleted=0 AND \
            c.deleted=0 AND r.deleted=0 FOR SHARE")
        .bind(a
            .w)
        .bind(&job)
        .bind(uid)
        .bind(bundle_hash)
        .bind(editor_engine())
        .bind(&resource_id)
        .fetch_optional(&mut *db).await?
        .ok_or(CONFLICT)?;
    checked(
        s.draft == row.try_get::<i64, _>("draft_id")?
            && s.hash == row.try_get::<Vec<u8>, _>("source_hash")?
            && s.candidate == row.try_get::<&str, _>("candidate_id")?,
        CONFLICT,
    )?;
    let (script, resource, _) = execution::compile_case(a, &s, &bundle)?;
    let run = id();
    query("INSERT INTO veriq_runs(workspace_id,public_id,request_key,digest,created_by) VALUES(?,?,?,?,?) ON \
            DUPLICATE KEY UPDATE id=id")
        .bind(a.w).bind(&run).bind(key).bind(&hash).bind(uid).execute(&mut *db).await?;
    let original = query(
        "SELECT id,public_id,digest FROM veriq_runs WHERE workspace_id=? AND created_by=? AND \
            request_key=? FOR UPDATE",
    )
    .bind(a.w)
    .bind(uid)
    .bind(key)
    .fetch_one(&mut *db)
    .await?;
    checked(original.get::<Vec<u8>, _>("digest") == hash, CONFLICT)?;
    let public: String = original.get("public_id");
    if public == run {
        let pk = original.get("id");
        query("INSERT INTO veriq_draft_trials(workspace_id,run_id,runtime_id,resource_id,validation_id,\
                public_id,title,script,digest,resource_key,timeout_ms,engine,created_by,updated_by)
            VALUES(?,?,?,?,?,?,?,?,?,?,120000,?,?,?)")
            .bind(a.w).bind(pk).bind(device).bind(s.pk).bind(row.get::<i64,_>("id")).bind(&s.candidate)
            .bind(s.input["assets"][0]["document"]["title"].as_str().unwrap_or(&s.name))
            .bind(&script)
            .bind(digest(&script))
            .bind(resource)
            .bind(editor_engine())
            .bind(uid)
            .bind(uid)
            .execute(&mut *db).await?;
        trial.enqueue(db, a.w, uid, &run, pk, s.input).await?;
        audit(db, a.w, &uid.to_string(), "run.trial", &run, key).await?;
    }
    tx.commit().await?;
    Ok(response(
        json!({"id":public,"workspaceId":wid,"triggerKind":"DEBUG"}),
    ))
}
