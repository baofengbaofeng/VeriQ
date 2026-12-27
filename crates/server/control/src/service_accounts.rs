//! Noninteractive principals. Single-use device codes and scoped execution
//! grants use separate storage and cannot be exchanged for each other.
use super::*;
use auth::Access;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Directory {
    page: Option<i64>,
    size: Option<i64>,
    id: Option<Uuid>,
    disabled: Option<bool>,
    #[serde(default)]
    q: String,
    #[serde(default)]
    sort: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Issue {
    purpose: String,
}

pub(super) fn name(value: &str) -> Result<&str> {
    checked(
        !value.trim().is_empty()
            && value.chars().count() <= 160
            && !value.chars().any(char::is_control),
        INVALID,
    )?;
    Ok(value.trim())
}

fn created(value: Value) -> Response {
    (StatusCode::CREATED, Json(value)).into_response()
}

pub(super) const LIVE: &str =
    "t.deleted=0 AND t.consumed_at IS NULL AND t.expires_at>UTC_TIMESTAMP(6)
 AND EXISTS(SELECT 1 FROM veriq_effective_memberships m WHERE m.account_id=t.created_by AND \
        m.workspace_id=t.workspace_id
 AND m.revision=t.issuer_revision AND JSON_CONTAINS(m.permissions,JSON_QUOTE('manage_workspace')))";

async fn list(db: &mut Db, a: &Access, wid: &str, raw: &str) -> Result<Response> {
    let p: Directory = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let page = p.page.unwrap_or(1);
    let size = p.size.unwrap_or(25);
    checked(
        (1..=10000000).contains(&page) && (1..=100).contains(&size) && p.q.len() <= 512,
        INVALID,
    )?;
    let mut terms = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    if !p.sort.is_empty() {
        for field in p.sort.split(',') {
            let (key, dir) = field.split_once(':').ok_or(INVALID)?;
            checked(seen.insert(key), INVALID)?;
            let column = match key {
                "createdAt" => "created_at",
                "disabled" => "disabled",
                _ => return Err(INVALID),
            };
            let dir = match dir {
                "asc" => "ASC",
                "desc" => "DESC",
                _ => return Err(INVALID),
            };
            terms.push(format!("{column} {dir}"));
        }
    }
    if !seen.contains("createdAt") {
        terms.push("created_at DESC".into());
    }
    terms.push("id DESC".into());
    let order = terms.join(",");
    let target = p.id.map(|id| id.to_string());
    // Page first. Only the selected accounts require token and device aggregates.
    let rows=query(&format!("WITH matching AS (
      SELECT s.id,s.account_id,s.name,s.disabled,s.created_at,s.created_by,u.public_id FROM veriq_service_accounts s
      JOIN veriq_accounts u ON u.id=s.account_id AND u.deleted=0 WHERE s.workspace_id=? AND s.deleted=0
      AND (? IS NULL OR u.public_id=?) AND (? IS NULL OR s.disabled=?)
      AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',s.name,u.public_id)))>0),
      windowed AS (SELECT *,ROW_NUMBER() OVER(ORDER BY {order}) AS pos FROM matching ORDER BY {order} LIMIT ? \
            OFFSET ?)
      SELECT totals.n,x.*,COALESCE(NULLIF(p.display_name,''),issuer.email) AS creator,
      (SELECT MAX(g.created_at) FROM (SELECT created_at,service_id FROM veriq_service_enrollments WHERE \
            workspace_id=? UNION ALL
        SELECT created_at,service_id FROM veriq_execution_tokens WHERE workspace_id=?) g WHERE \
            g.service_id=x.id) AS last_issued,
      (SELECT COUNT(*) FROM veriq_service_enrollments t WHERE t.workspace_id=? AND t.service_id=x.id AND {LIVE}) +
      (SELECT COUNT(*) FROM veriq_execution_tokens t WHERE t.workspace_id=? AND t.service_id=x.id AND {}) AS \
            active_count,
      (SELECT COUNT(*) FROM veriq_device_permissions dp JOIN veriq_runtimes d ON d.id=dp.runtime_id AND d.deleted=0
       WHERE dp.workspace_id=? AND dp.owner_id=x.account_id AND dp.deleted=0) AS devices
      FROM (SELECT COUNT(*) AS n FROM matching) totals LEFT JOIN windowed x ON TRUE
      LEFT JOIN veriq_accounts issuer ON issuer.id=x.created_by
      LEFT JOIN veriq_account_profiles p ON p.account_id=x.created_by AND p.deleted=0 ORDER BY \
            x.pos",plan_tokens::LIVE))
        .bind(a.w).bind(&target).bind(&target).bind(p.disabled).bind(p.disabled).bind(p.q.trim())
        .bind(size).bind((page-1)*size).bind(a.w).bind(a.w).bind(a.w).bind(a.w).bind(a.w).fetch_all(db).await?;
    let total: i64 = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = Vec::new();
    for row in rows {
        if row.try_get::<Option<i64>, _>("id")?.is_none() {
            continue;
        }
        let disabled: bool = row.try_get("disabled")?;
        items.push(
            json!({"id":row.try_get::<String,_>("public_id")?,"workspaceId":wid,
            "name": row.try_get::<String,_>("name")?,
            "disabled": disabled,
            "createdAt": timestamp(row.try_get("created_at")?),
            "createdBy":{"kind":"USER","displayName":row.try_get::<String,_>("creator")?},
            "lastIssuedAt":row.try_get::<Option<PlainDateTime>,_>("last_issued")?.map(timestamp),
            "activeTokenCount":if disabled {0} else {row.try_get::<i64,_>("active_count")?},
            "registeredDeviceCount":row.try_get::<i64,_>("devices")?}),
        );
    }
    Ok(response(
        json!({"page":page,"size":size,"total":total,"totalPages":(total+size-1)/size,"items":items}),
    ))
}

pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    rest: &[&str],
) -> Result<Response> {
    checked(a.workspace, FORBIDDEN)?;
    if r.method == "GET" && rest.is_empty() {
        return list(db, a, wid, r.query).await;
    }
    if r.method == "GET"
        && let [account, "tokens"] = rest
    {
        return plan_tokens::list(db, a, account, r.query).await;
    }
    checked(r.method == "POST", MISSING)?;
    checked(r.query.is_empty(), INVALID)?;
    let actor = a.uid.to_string();
    if rest.is_empty() {
        let request: Create = parse(r.body)?;
        let display = name(&request.name)?;
        let public = id();
        let pk = query(
            "INSERT INTO veriq_accounts(public_id,email,password_hash,created_by,updated_by)
            VALUES(?,?,'SERVICE_DISABLED',?,?)",
        )
        .bind(&public)
        .bind(format!("{public}@ci.veriq.invalid"))
        .bind(a.uid)
        .bind(a.uid)
        .execute(&mut *db)
        .await?
        .last_insert_id();
        query("INSERT INTO veriq_service_accounts(workspace_id,account_id,name,created_by,updated_by) VALUES(?,\
                ?,?,?,?)")
            .bind(a.w).bind(pk).bind(display).bind(a.uid).bind(a.uid).execute(&mut *db).await?;
        providers::assistant::forms::record(
            db,
            r,
            a,
            "CI_PLAN_TOKENS",
            "service_account.created",
            &public,
        )
        .await?;
        audit(db, a.w, &actor, "service_account.created", &public, r.rid).await?;
        return Ok(created(
            json!({"id":public,"workspaceId":wid,"name":display,"disabled":false}),
        ));
    }
    let public = rest[0];
    let row=query("SELECT s.id,s.account_id,s.name,s.disabled FROM veriq_service_accounts s JOIN veriq_accounts \
            u ON u.id=s.account_id
        WHERE s.workspace_id=? AND u.public_id=? AND s.deleted=0 AND u.deleted=0 FOR UPDATE OF s")
        .bind(a.w).bind(public).fetch_one(&mut *db).await?;
    let pk: i64 = row.try_get("id")?;
    let owner: i64 = row.try_get("account_id")?;
    let disabled: bool = row.try_get("disabled")?;
    match &rest[1..] {
        ["disable"] => {
            let _: Empty = parse(r.body)?;
            if !disabled {
                query("UPDATE veriq_service_accounts SET disabled=1,updated_by=? WHERE id=?")
                    .bind(a.uid)
                    .bind(pk)
                    .execute(&mut *db)
                    .await?;
                query("UPDATE veriq_service_enrollments SET deleted=1,updated_by=? WHERE workspace_id=? AND \
                        service_id=? AND consumed_at IS NULL AND deleted=0")
                    .bind(a.uid).bind(a.w).bind(pk).execute(&mut *db).await?;
                query("UPDATE veriq_execution_tokens SET deleted=1,updated_by=? WHERE workspace_id=? AND \
                        service_id=? AND deleted=0")
                    .bind(a.uid).bind(a.w).bind(pk).execute(&mut *db).await?;
                // Fence the device immediately, never free unproven reservations.
                query("UPDATE veriq_runtimes d JOIN veriq_device_permissions p ON p.runtime_id=d.id AND \
                        p.workspace_id=d.workspace_id
                    SET d.deleted=1,d.epoch=d.epoch+1,d.updated_by=? WHERE d.workspace_id=? AND p.owner_id=? \
                        AND d.deleted=0")
                    .bind(a.uid).bind(a.w).bind(owner).execute(&mut *db).await?;
                query("UPDATE veriq_attempts x JOIN veriq_device_permissions p ON p.runtime_id=x.runtime_id AND \
                        p.workspace_id=x.workspace_id
                    SET x.cancel=1 WHERE x.workspace_id=? AND p.owner_id=? AND x.capacity='HELD'")
                    .bind(a.w).bind(owner).execute(&mut *db).await?;
                audit(db, a.w, &actor, "service_account.disabled", public, r.rid).await?;
            }
            Ok(response(
                json!({"id":public,"workspaceId":wid,"name":row.try_get::<String,_>("name")?,"disabled":true}),
            ))
        }
        ["tokens"] => {
            checked(!disabled, FORBIDDEN)?;
            if parse::<Value>(r.body)?["purpose"] == "EXECUTION" {
                return plan_tokens::issue(db, r, a, pk).await;
            }
            let issue: Issue = parse(r.body)?;
            checked(issue.purpose == "RUNTIME_ENROLLMENT", INVALID)?;
            let token = secret();
            let tid = id();
            let result = query(
                "INSERT INTO veriq_service_enrollments(workspace_id,service_id,public_id,\
                    token_hash,issuer_revision,expires_at,created_by,updated_by)
                SELECT workspace_id,?,?,?,revision,UTC_TIMESTAMP(6)+INTERVAL 10 MINUTE,?,? FROM \
                    veriq_effective_memberships
                WHERE workspace_id=? AND account_id=? AND JSON_CONTAINS(permissions,\
                    JSON_QUOTE('manage_workspace'))",
            )
            .bind(pk)
            .bind(&tid)
            .bind(digest(&token))
            .bind(a.uid)
            .bind(a.uid)
            .bind(a.w)
            .bind(a.uid)
            .execute(&mut *db)
            .await?;
            checked(result.rows_affected() == 1, FORBIDDEN)?;
            let expiry =
                query_scalar("SELECT expires_at FROM veriq_service_enrollments WHERE public_id=?")
                    .bind(&tid)
                    .fetch_one(&mut *db)
                    .await?;
            audit(db, a.w, &actor, "service_token.issued", &tid, r.rid).await?;
            Ok(created(
                json!({"id":tid,"purpose":issue.purpose,"expiresAt":timestamp(expiry),"token":token}),
            ))
        }
        ["tokens", tid, "revoke"] => {
            let _: Empty = parse(r.body)?;
            if let Some(revoked) = query_scalar::<_, bool>(
                "SELECT deleted FROM veriq_execution_tokens WHERE \
                    workspace_id=? AND service_id=? AND public_id=? FOR UPDATE",
            )
            .bind(a.w)
            .bind(pk)
            .bind(tid)
            .fetch_optional(&mut *db)
            .await?
            {
                if !revoked {
                    query("UPDATE veriq_execution_tokens SET deleted=1,updated_by=? WHERE workspace_id=? AND \
                            service_id=? AND public_id=?")
                        .bind(a.uid).bind(a.w).bind(pk).bind(tid).execute(&mut *db).await?;
                    audit(db, a.w, &actor, "plan_token.revoked", tid, r.rid).await?;
                }
                return Ok(response(json!({})));
            }
            let revoked: bool = query_scalar(
                "SELECT deleted FROM veriq_service_enrollments WHERE workspace_id=? \
                    AND service_id=? AND public_id=? FOR UPDATE",
            )
            .bind(a.w)
            .bind(pk)
            .bind(tid)
            .fetch_one(&mut *db)
            .await?;
            if !revoked {
                query("UPDATE veriq_service_enrollments SET deleted=1,updated_by=? WHERE workspace_id=? AND \
                        service_id=? AND public_id=?")
                    .bind(a.uid).bind(a.w).bind(pk).bind(tid).execute(&mut *db).await?;
                audit(db, a.w, &actor, "service_token.revoked", tid, r.rid).await?;
            }
            Ok(response(json!({})))
        }
        _ => Err(MISSING),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Enrollment {
    name: String,
    shared_with_workspace: bool,
    #[serde(default)]
    server_node: bool,
    capabilities: Capabilities,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Capabilities {
    os: String,
    arch: String,
    engine_version: String,
    browsers: Vec<String>,
}

impl Capabilities {
    pub(super) fn inventory(&self) -> Result<&'static str> {
        let expected = veriq_worker_contract::engine::lookup(&self.os, &self.arch)
            .map(|target| target.id)
            .filter(|id| platform(id).is_some())
            .ok_or(INVALID)?;
        checked(
            self.browsers == ["chromium"]
                && (self.engine_version == env!("CARGO_PKG_VERSION")
                    || self.engine_version == expected),
            INVALID,
        )?;
        Ok(expected)
    }
}

pub(super) async fn enroll(r: &Request<'_>) -> Result<Response> {
    checked(r.method == "POST", MISSING)?;
    let key = digest(r.bearer()?);
    let payload: Enrollment = parse(r.body)?;
    let display = name(&payload.name)?;
    let engine = payload.capabilities.inventory()?;
    let mut tx = r.app.pool.begin().await?;
    let db = &mut *tx;
    // Resolve the parent without taking a token lock. Issue, disable, revoke
    // and exchange all serialize on the service account before its tokens.
    let service: i64 =
        query_scalar("SELECT service_id FROM veriq_service_enrollments WHERE token_hash=?")
            .bind(&key)
            .fetch_optional(&mut *db)
            .await?
            .ok_or(UNAUTH)?;
    let parent = query(
        "SELECT s.account_id,s.workspace_id FROM veriq_service_accounts s JOIN veriq_workspaces w \
            ON s.workspace_id=w.id AND w.deleted=0
        WHERE s.id=? AND s.disabled=0 AND s.deleted=0 FOR UPDATE OF s FOR SHARE OF w",
    )
    .bind(service)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(UNAUTH)?;
    let w: i64 = parent.try_get("workspace_id")?;
    let owner: i64 = parent.try_get("account_id")?;
    let grant=query("SELECT id,issuer_revision,created_by FROM veriq_service_enrollments
        WHERE workspace_id=? AND service_id=? AND token_hash=? AND consumed_at IS NULL AND deleted=0 AND \
            expires_at>UTC_TIMESTAMP(6) FOR UPDATE")
        .bind(w).bind(service).bind(&key).fetch_optional(&mut *db).await?.ok_or(UNAUTH)?;
    let issuer: i64 = grant.try_get("created_by")?;
    let revision: i64 = grant.try_get("issuer_revision")?;
    checked(query("SELECT m.id FROM veriq_effective_memberships m JOIN veriq_accounts u ON u.id=m.account_id \
            AND u.deleted=0
        WHERE m.workspace_id=? AND m.account_id=? AND m.revision=? AND JSON_CONTAINS(m.permissions,\
            JSON_QUOTE('manage_workspace'))
        AND NOT EXISTS(SELECT 1 FROM veriq_account_security sec WHERE sec.account_id=u.id AND sec.disabled=1 \
            FOR SHARE) FOR SHARE")
        .bind(w).bind(issuer).bind(revision).fetch_optional(&mut *db).await?.is_some(),UNAUTH)?;
    let did = id();
    let token = secret();
    // Seed shared ceilings only for a new pool. Leave occupancy, freezes and
    // any previously configured workspace limit intact.
    if payload.server_node {
        for key in [format!("1:{w}"), format!("3:{w}:default")] {
            query("INSERT INTO veriq_capacity_pools(pool_key,ceiling) VALUES(?,4) ON DUPLICATE KEY UPDATE \
                    id=id").bind(key).execute(&mut *db).await?;
        }
    }
    let runtime = query(
        "INSERT INTO veriq_runtimes(workspace_id,name,public_id,token_hash,engine,enrolled,quota,\
            created_by,updated_by)
        VALUES(?,?,?,?,?,1,?,?,?)",
    )
    .bind(w)
    .bind(display)
    .bind(&did)
    .bind(digest(&token))
    .bind(engine)
    .bind(if payload.server_node { 4 } else { 1 })
    .bind(owner)
    .bind(owner)
    .execute(&mut *db)
    .await?
    .last_insert_id();
    query("INSERT INTO veriq_device_permissions(workspace_id,runtime_id,owner_id,workspace_access,member_ids,\
            created_by,updated_by)
        VALUES(?,?,?,?,JSON_ARRAY(),?,?)").bind(w).bind(runtime).bind(owner).bind(payload.shared_with_workspace)
        .bind(owner).bind(owner).execute(&mut *db).await?;
    let tid: i64 = grant.try_get("id")?;
    let update = query(
        "UPDATE veriq_service_enrollments SET consumed_at=UTC_TIMESTAMP(6),runtime_id=?,updated_by=?
        WHERE id=? AND consumed_at IS NULL AND deleted=0 AND expires_at>UTC_TIMESTAMP(6)",
    )
    .bind(runtime)
    .bind(owner)
    .bind(tid)
    .execute(&mut *db)
    .await?;
    checked(update.rows_affected() == 1, UNAUTH)?;
    let expiry = query_scalar(
        "SELECT consumed_at+INTERVAL 90 DAY FROM veriq_service_enrollments WHERE id=?",
    )
    .bind(tid)
    .fetch_one(&mut *db)
    .await?;
    audit(db, w, &owner.to_string(), "device.enroll", &did, r.rid).await?;
    tx.commit().await?;
    Ok(created(
        json!({"runnerId":did,"deviceToken":token,"expiresAt":timestamp(expiry)}),
    ))
}
