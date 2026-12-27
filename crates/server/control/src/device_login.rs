//! A human can approve one device without transmitting its polling secret to the browser.
use super::*;
use crate::service_accounts::{Capabilities, name};
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    name: String,
    capabilities: Capabilities,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Inspect {
    user_code: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Poll {
    device_code: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Approve {
    user_code: String,
    workspace_id: Uuid,
    private: bool,
    shared_with_user_ids: Vec<Uuid>,
}

fn code_hash(code: &str) -> Result<Vec<u8>> {
    checked(
        code.len() == 12
            && code
                .bytes()
                .all(|b| b.is_ascii_uppercase() || matches!(b, b'2'..=b'7')),
        INVALID,
    )?;
    Ok(digest(code))
}

async fn start(db: &mut Db, r: &Request<'_>) -> Result<Response> {
    let data: Start = parse(r.body)?;
    let display = name(&data.name)?;
    data.capabilities.inventory()?;
    let user: String = digest(secret())
        .into_iter()
        .take(12)
        .map(|b| b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[(b & 31) as usize] as char)
        .collect();
    let key = secret();
    let public = id();
    // An approval that was never redeemed must not leave a provisional device.
    let expired: Vec<i64> = query_scalar(
        "SELECT id FROM veriq_device_login_requests WHERE \
            expires_at<=UTC_TIMESTAMP(6) ORDER BY expires_at LIMIT 64 FOR UPDATE SKIP LOCKED",
    )
    .fetch_all(&mut *db)
    .await?;
    if !expired.is_empty() {
        let ids = json!(expired);
        query("UPDATE veriq_runtimes d JOIN veriq_device_login_requests r ON d.id=r.runtime_id SET d.deleted=1 \
                WHERE d.enrolled=0 AND r.consumed_at IS NULL AND JSON_CONTAINS(?,CAST(r.id AS JSON))")
            .bind(&ids).execute(&mut *db).await?;
        query("DELETE FROM veriq_device_login_requests WHERE JSON_CONTAINS(?,CAST(id AS JSON))")
            .bind(ids)
            .execute(&mut *db)
            .await?;
    }
    let pending: i64 =
        query_scalar("SELECT COUNT(*) FROM veriq_device_login_requests WHERE consumed_at IS NULL")
            .fetch_one(&mut *db)
            .await?;
    checked(pending < 1024, BUSY)?;
    query(
        "INSERT INTO veriq_device_login_requests(public_id,user_hash,device_hash,name,capabilities,\
            expires_at) VALUES(?,?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 10 MINUTE)",
    )
    .bind(&public)
    .bind(code_hash(&user)?)
    .bind(digest(&key))
    .bind(display)
    .bind(json!(data.capabilities))
    .execute(&mut *db)
    .await?;
    let expiry =
        query_scalar("SELECT expires_at FROM veriq_device_login_requests WHERE public_id=?")
            .bind(&public)
            .fetch_one(db)
            .await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "id": public,
            "deviceCode": key,
            "userCode": user,
            "intervalSeconds": 5,
            "expiresAt": timestamp(expiry),
            "verificationUrl": format!("{}/runtimes",r.app.origin)
        })),
    )
        .into_response())
}

async fn approve(db: &mut Db, r: &Request<'_>, request: &str) -> Result<Response> {
    let data: Approve = parse(r.body)?;
    let wid = data.workspace_id.to_string();
    let uid = auth::actor(db, r).await?;
    let a = auth::access(db, uid, &wid).await?;
    checked(a.environment && !a.archived, FORBIDDEN)?;
    checked(
        data.shared_with_user_ids.len() <= 100
            && (!data.private || data.shared_with_user_ids.is_empty()),
        INVALID,
    )?;
    let mut members = std::collections::BTreeSet::new();
    for person in data.shared_with_user_ids {
        let pk:i64=query_scalar("SELECT u.id FROM veriq_effective_memberships m JOIN veriq_accounts u ON \
                u.id=m.account_id AND u.deleted=0
            WHERE m.workspace_id=? AND u.public_id=? AND NOT EXISTS(SELECT 1 FROM veriq_account_security s \
                WHERE s.account_id=u.id AND s.disabled=1 FOR SHARE) FOR SHARE")
            .bind(a.w).bind(person.to_string()).fetch_optional(&mut *db).await?.ok_or(INVALID)?;
        checked(pk != uid && members.insert(person.to_string()), INVALID)?;
    }
    let req = query(
        "SELECT id,name,capabilities FROM veriq_device_login_requests WHERE public_id=? AND \
            user_hash=? AND runtime_id IS NULL AND expires_at>UTC_TIMESTAMP(6) FOR UPDATE",
    )
    .bind(Uuid::parse_str(request).map_err(|_| INVALID)?.to_string())
    .bind(code_hash(&data.user_code)?)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(MISSING)?;
    let caps: Capabilities =
        serde_json::from_value(req.try_get("capabilities")?).map_err(|_| INVALID)?;
    let revision: i64 = query_scalar(
        "SELECT revision FROM veriq_effective_memberships WHERE workspace_id=? AND \
            account_id=? FOR SHARE",
    )
    .bind(a.w)
    .bind(uid)
    .fetch_one(&mut *db)
    .await?;
    let did = id();
    let runtime = query(
        "INSERT INTO veriq_runtimes(workspace_id,name,public_id,token_hash,engine,enrolled,quota,\
            created_by,updated_by) VALUES(?,?,?,?,?,0,1,?,?)",
    )
    .bind(a.w)
    .bind(req.get::<String, _>("name"))
    .bind(&did)
    .bind(digest(secret()))
    .bind(caps.inventory()?)
    .bind(uid)
    .bind(uid)
    .execute(&mut *db)
    .await?
    .last_insert_id();
    query("INSERT INTO veriq_device_permissions(workspace_id,runtime_id,owner_id,workspace_access,member_ids,\
            created_by,updated_by) VALUES(?,?,?,?,?,?,?)")
        .bind(a
            .w)
        .bind(runtime)
        .bind(uid)
        .bind(!data
            .private&&members
            .is_empty())
        .bind(json!(members))
        .bind(uid)
        .bind(uid)
        .execute(&mut *db).await?;
    query("UPDATE veriq_device_login_requests SET runtime_id=?,membership_revision=?,updated_by=? WHERE id=?")
        .bind(runtime).bind(revision).bind(uid).bind(req.get::<i64,_>("id")).execute(&mut *db).await?;
    audit(db, a.w, &uid.to_string(), "device.approved", &did, r.rid).await?;
    Ok(response(json!({"runtimeId":did})))
}

async fn poll(db: &mut Db, r: &Request<'_>) -> Result<Response> {
    let data: Poll = parse(r.body)?;
    checked(
        data.device_code.len() == 64
            && data
                .device_code
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')),
        INVALID,
    )?;
    let row=query("SELECT id,runtime_id,membership_revision,updated_by FROM veriq_device_login_requests WHERE \
            device_hash=? AND consumed_at IS NULL AND expires_at>UTC_TIMESTAMP(6) FOR UPDATE")
        .bind(digest(data.device_code)).fetch_optional(&mut *db).await?.ok_or(UNAUTH)?;
    let Some(pk) = row.get::<Option<i64>, _>("runtime_id") else {
        return Ok((StatusCode::ACCEPTED, Json(json!({"status":"PENDING"}))).into_response());
    };
    let d=query("SELECT d.public_id,d.workspace_id FROM veriq_runtimes d JOIN veriq_workspaces w ON \
            w.id=d.workspace_id AND w.deleted=0
        JOIN veriq_device_permissions p ON p.runtime_id=d.id AND p.workspace_id=d.workspace_id AND p.deleted=0
        JOIN veriq_accounts u ON u.id=p.owner_id AND u.deleted=0
        JOIN veriq_effective_memberships m ON m.workspace_id=d.workspace_id AND m.account_id=u.id
        WHERE d.id=? AND u.id=? AND m.revision=? AND d.enrolled=0 AND d.deleted=0 AND \
            JSON_CONTAINS(m.permissions,JSON_QUOTE('manage_environment'))
        AND NOT EXISTS(SELECT 1 FROM veriq_account_security s WHERE s.account_id=u.id AND s.disabled=1 FOR \
            SHARE) FOR UPDATE")
        .bind(pk)
        .bind(row
            .get::<i64,_>("updated_by"))
        .bind(row
            .get::<i64,_>("membership_revision"))
        .fetch_optional(&mut *db).await?
        .ok_or(UNAUTH)?;
    let token = secret();
    let did: String = d.get("public_id");
    let n = query(
        "UPDATE veriq_device_login_requests SET consumed_at=UTC_TIMESTAMP(6) WHERE id=? AND \
            expires_at>UTC_TIMESTAMP(6)",
    )
    .bind(row.get::<i64, _>("id"))
    .execute(&mut *db)
    .await?;
    checked(n.rows_affected() == 1, UNAUTH)?;
    query("UPDATE veriq_runtimes SET enrolled=1,token_hash=? WHERE id=?")
        .bind(digest(&token))
        .bind(pk)
        .execute(&mut *db)
        .await?;
    audit(
        db,
        d.get("workspace_id"),
        &did,
        "device.enroll",
        &did,
        r.rid,
    )
    .await?;
    Ok(response(json!({"runnerId":did,"deviceToken":token})))
}

pub(super) async fn handle(r: &Request<'_>, path: &[&str]) -> Result<Response> {
    checked(r.query.is_empty() && r.body.len() <= 16384, INVALID)?;
    let mut tx = r.app.pool.begin().await?;
    let response = match path {
        [] => start(&mut tx, r).await?,
        ["poll"] => poll(&mut tx, r).await?,
        ["inspect"] => {
            let form: Inspect = parse(r.body)?;
            auth::actor(&mut tx, r).await?;
            let row = query(
                "SELECT public_id,name,capabilities FROM veriq_device_login_requests WHERE \
                    user_hash=? AND runtime_id IS NULL AND expires_at>UTC_TIMESTAMP(6)",
            )
            .bind(code_hash(&form.user_code)?)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(MISSING)?;
            response(json!({
                "id": row.get::<String,_>("public_id"),
                "name": row.get::<String,_>("name"),
                "capabilities": row.get::<Value,_>("capabilities")
            }))
        }
        [request, "approve"] => approve(&mut tx, r, request).await?,
        _ => return Err(MISSING),
    };
    tx.commit().await?;
    Ok(response)
}
