//! Plan grants are distinct from interactive logins and one-use deployment grants.
//! The service principal owns its runs. The issuing administrator must retain
//! live execute and management rights, and the service must have device access.
use super::*;
use auth::Access;
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Issue {
    purpose: String,
    operations: Vec<String>,
    plan_ids: Vec<Uuid>,
}
pub(super) const LIVE:&str="t.deleted=0 AND t.expires_at>UTC_TIMESTAMP(6)
    AND EXISTS(SELECT 1 FROM veriq_effective_memberships m JOIN veriq_accounts u ON u.id=m.account_id
        WHERE m.workspace_id=t.workspace_id AND m.account_id=t.created_by AND m.revision=t.issuer_revision
        AND m.deleted=0 AND u.deleted=0 AND JSON_CONTAINS(m.permissions,JSON_QUOTE('manage_workspace'))
        AND JSON_CONTAINS(m.permissions,JSON_QUOTE('execute'))
        AND NOT EXISTS(SELECT 1 FROM veriq_account_security sec WHERE sec.account_id=u.id AND sec.disabled=1))";

pub(super) const ELIGIBLE: &str = "p.deleted=0 AND cp.deleted=0 AND p.enabled=1";

pub(super) async fn issue(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    service: i64,
) -> Result<Response> {
    let request: Issue = parse(r.body)?;
    checked(a.execute, FORBIDDEN)?;
    checked(
        request.purpose == "EXECUTION"
            && (1..=3).contains(&request.operations.len())
            && request
                .operations
                .iter()
                .all(|op| matches!(op.as_str(), "trigger" | "read" | "cancel"))
            && request.operations.iter().collect::<BTreeSet<_>>().len() == request.operations.len()
            && (1..=100).contains(&request.plan_ids.len())
            && request.plan_ids.iter().collect::<BTreeSet<_>>().len() == request.plan_ids.len(),
        INVALID,
    )?;
    let plans = json!(request.plan_ids);
    let ids: Vec<i64> = query_scalar(&format!(
        "SELECT p.id FROM veriq_execution_plans p JOIN veriq_console_plans \
            cp ON cp.workspace_id=p.workspace_id AND cp.plan_id=p.id
        WHERE p.workspace_id=? AND {ELIGIBLE} AND p.public_id IN
        (SELECT pid FROM JSON_TABLE(?,'$[*]' COLUMNS(pid VARCHAR(45) CHARACTER SET utf8mb4 COLLATE \
            utf8mb4_0900_as_cs PATH '$')) chosen)
        ORDER BY p.id FOR SHARE"
    ))
    .bind(a.w)
    .bind(&plans)
    .fetch_all(&mut *db)
    .await?;
    checked(ids.len() == request.plan_ids.len(), INVALID)?;
    let token = format!("vq_plan_{}", secret());
    let public = id();
    let n=query("INSERT INTO veriq_execution_tokens(workspace_id,service_id,public_id,token_hash,operations,\
            plan_ids,issuer_revision,expires_at,created_by,updated_by)
        SELECT workspace_id,?,?,?,?,?,revision,UTC_TIMESTAMP(6)+INTERVAL 24 HOUR,?,? FROM \
            veriq_effective_memberships WHERE workspace_id=? AND account_id=? AND deleted=0")
        .bind(service)
        .bind(&public)
        .bind(digest(&token))
        .bind(json!(request.operations))
        .bind(plans)
        .bind(a
            .uid)
        .bind(a
            .uid)
        .bind(a
            .w)
        .bind(a
            .uid)
        .execute(&mut *db).await?;
    checked(n.rows_affected() == 1, FORBIDDEN)?;
    let expires = query_scalar("SELECT expires_at FROM veriq_execution_tokens WHERE public_id=?")
        .bind(&public)
        .fetch_one(&mut *db)
        .await?;
    audit(
        db,
        a.w,
        &a.uid.to_string(),
        "plan_token.issued",
        &public,
        r.rid,
    )
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(
            json!({"id":public,"token":token,"purpose":"EXECUTION","expiresAt":timestamp(expires)}),
        ),
    )
        .into_response())
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Filter {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    purpose: String,
    status: String,
    sort: String,
}
pub(super) async fn list(db: &mut Db, a: &Access, account: &str, raw: &str) -> Result<Response> {
    let f: Filter = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let page = f.page.unwrap_or(1);
    let size = f.size.unwrap_or(25);
    checked(
        (1..=1000000).contains(&page)
            && (1..=100).contains(&size)
            && f.q.len() <= 512
            && matches!(
                f.purpose.as_str(),
                "" | "EXECUTION" | "MAINTENANCE" | "RUNTIME_ENROLLMENT"
            )
            && matches!(f.status.as_str(), "" | "ISSUED" | "REVOKED" | "CONSUMED"),
        INVALID,
    )?;
    let mut terms = vec![];
    let mut seen = BTreeSet::new();
    if !f.sort.is_empty() {
        for part in f.sort.split(',') {
            let (key, direction) = part.split_once(':').ok_or(INVALID)?;
            checked(
                seen.insert(key) && matches!(direction, "asc" | "desc"),
                INVALID,
            )?;
            let col = match key {
                "purpose" => "purpose",
                "expiresAt" => "expires_at",
                "createdAt" => "created_at",
                _ => return Err(INVALID),
            };
            terms.push(format!("{col} {direction}"));
        }
    }
    terms.push("created_at DESC,public_id".to_owned());
    let order = terms.join(",");
    let parent = query(
        "SELECT s.id,s.disabled FROM veriq_service_accounts s JOIN veriq_accounts u ON u.id=s.account_id
        WHERE s.workspace_id=? AND s.deleted=0 AND u.deleted=0 AND u.public_id=? FOR SHARE",
    )
    .bind(a.w)
    .bind(account)
    .fetch_one(&mut *db)
    .await?;
    let pk: i64 = parent.try_get("id")?;
    let disabled: bool = parent.try_get("disabled")?;
    let rows=query(&format!("WITH grants_list AS (
        SELECT t.public_id,t.created_at,t.expires_at,'RUNTIME_ENROLLMENT' AS purpose,JSON_ARRAY() AS ops,\
            JSON_ARRAY() AS plans,
            t.consumed_at IS NOT NULL AS consumed,(t.deleted=1 OR (t.consumed_at IS NULL AND NOT ({}))) AS revoked
        FROM veriq_service_enrollments t WHERE t.workspace_id=? AND t.service_id=?
        UNION ALL
        SELECT t.public_id,t.created_at,t.expires_at,'EXECUTION',t.operations,t.plan_ids,0,NOT ({LIVE})
        FROM veriq_execution_tokens t WHERE t.workspace_id=? AND t.service_id=?),
        matching AS (SELECT *,IF(consumed,'CONSUMED',IF(revoked OR ?,'REVOKED','ISSUED')) AS state FROM grants_list
        WHERE (?='' OR purpose=?) AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',public_id,purpose,ops,plans)))>0),
        selected AS (SELECT * FROM matching WHERE (?='' OR state=?)),
        windowed AS (SELECT *,ROW_NUMBER() OVER(ORDER BY {order}) AS pos FROM selected ORDER BY {order} LIMIT ? \
            OFFSET ?)
        SELECT totals.n,w.public_id,w.expires_at,w.purpose,w.state,CAST(w.ops AS JSON) AS operations,\
            CAST(w.plans AS JSON) AS plan_ids
        FROM (SELECT COUNT(*) AS n FROM selected) totals LEFT JOIN windowed w ON TRUE ORDER BY \
            w.pos",service_accounts::LIVE))
        .bind(a
            .w)
        .bind(pk)
        .bind(a
            .w)
        .bind(pk)
        .bind(disabled)
        .bind(&f
            .purpose)
        .bind(&f
            .purpose)
        .bind(f
            .q
            .trim())
        .bind(&f
            .status)
        .bind(&f
            .status)
        .bind(size).bind((page-1)*size).fetch_all(db).await?;
    let total: i64 = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = vec![];
    for row in rows {
        let Some(public) = row.try_get::<Option<String>, _>("public_id")? else {
            continue;
        };
        let state: &str = row.try_get("state")?;
        items.push(json!({
            "id": public,
            "purpose": row.try_get::<&str,_>("purpose")?,
            "operations": row.try_get::<Value,_>("operations")?,
            "planIds": row.try_get::<Value,_>("plan_ids")?,
            "expiresAt": timestamp(row.try_get("expires_at")?),
            "consumed": state=="CONSUMED",
            "revoked": state=="REVOKED"
        }));
    }
    Ok(response(
        json!({"items":items,"page":page,"size":size,"total":total,"totalPages":(total+size-1)/size}),
    ))
}

pub(super) async fn authorize(
    db: &mut Db,
    r: &Request<'_>,
    parts: &[&str],
    bearer: &str,
) -> Result<Response> {
    let ["workspaces", wid, rest @ ..] = parts else {
        return Err(FORBIDDEN);
    };
    let operation = match (r.method, rest) {
        ("POST", ["execution-plans", _, "trigger"]) => "trigger",
        ("GET", ["runs", _] | ["runs", _, "ci-report" | "junit"]) => "read",
        ("POST", ["runs", _, "cancel"]) => "cancel",
        _ => return Err(FORBIDDEN),
    };
    checked(r.method == "GET" || r.query.is_empty(), INVALID)?;
    let row=query("SELECT t.id,t.workspace_id,t.created_by,t.issuer_revision,t.plan_ids,s.account_id
        FROM veriq_execution_tokens t JOIN veriq_service_accounts s ON s.workspace_id=t.workspace_id AND \
            s.id=t.service_id
        JOIN veriq_accounts u ON u.id=s.account_id AND u.deleted=0 AND u.password_hash='SERVICE_DISABLED'
        JOIN veriq_workspaces w ON w.id=t.workspace_id AND w.deleted=0
        WHERE w.public_id=? AND t.token_hash=? AND s.deleted=0 AND s.disabled=0 AND t.deleted=0 AND \
            t.expires_at>UTC_TIMESTAMP(6)
        AND JSON_CONTAINS(t.operations,JSON_QUOTE(?)) FOR SHARE")
        .bind(wid).bind(digest(bearer)).bind(operation).fetch_optional(&mut *db).await?.ok_or(FORBIDDEN)?;
    let issuer: i64 = row.try_get("created_by")?;
    let w: i64 = row.try_get("workspace_id")?;
    let uid: i64 = row.try_get("account_id")?;
    let key: i64 = row.try_get("id")?;
    let rev: i64 = row.try_get("issuer_revision")?;
    checked(query("SELECT m.id FROM veriq_effective_memberships m JOIN veriq_accounts u ON u.id=m.account_id \
            AND u.deleted=0
        WHERE m.workspace_id=? AND m.account_id=? AND m.revision=? AND m.deleted=0
        AND JSON_CONTAINS(m.permissions,JSON_QUOTE('manage_workspace')) AND JSON_CONTAINS(m.permissions,\
            JSON_QUOTE('execute'))
        AND NOT EXISTS (SELECT 1 FROM veriq_account_security sec WHERE sec.account_id=m.account_id AND \
            sec.disabled=1 FOR SHARE) FOR SHARE")
        .bind(w).bind(issuer).bind(rev).fetch_optional(&mut *db).await?.is_some(),FORBIDDEN)?;
    let access = Access {
        uid,
        w,
        execute: operation != "read",
        ..Default::default()
    };
    let plans: Value = row.try_get("plan_ids")?;
    let allowed = |plan: &str| {
        plans
            .as_array()
            .is_some_and(|p| p.iter().any(|id| id == plan))
    };
    match rest {
        ["execution-plans", pid, "trigger"] => {
            checked(allowed(pid), FORBIDDEN)?;
            console_plans::trigger(db, r, &access, wid, pid, Some((key, issuer))).await
        }
        ["runs", rid, ..] => {
            let pid:String=query_scalar("SELECT p.public_id FROM veriq_runs r JOIN veriq_console_triggers t ON \
                    t.workspace_id=r.workspace_id AND t.run_id=r.id
                JOIN veriq_execution_plans p ON p.workspace_id=t.workspace_id AND p.id=t.plan_id
                JOIN veriq_execution_delegations d ON d.workspace_id=t.workspace_id AND d.run_id=t.run_id
                WHERE r.workspace_id=? AND r.public_id=? AND r.created_by=? AND r.deleted=0 AND d.created_by=?")
                .bind(w).bind(rid).bind(uid).bind(uid).fetch_optional(&mut *db).await?.ok_or(FORBIDDEN)?;
            checked(allowed(&pid), FORBIDDEN)?;
            if let ["runs", _, format @ ("ci-report" | "junit")] = rest {
                reports::ci(db, r, w, rid, format).await
            } else if operation == "read" {
                jobs::workspace(db, r, &access, rest).await
            } else {
                console_plans::cancel(db, r, &access, rid).await
            }
        }
        _ => Err(FORBIDDEN),
    }
}

// The scheduler never frees capacity or claims a stop. It cancels future dispatch,
// then follows the normal proof and expiry path for work already handed out.
pub(super) async fn reconcile(db: &mut Db) -> Result<bool> {
    let pending=query(&format!("SELECT c.run_id,c.workspace_id,r.public_id FROM veriq_execution_delegations d
        JOIN veriq_console_triggers c ON c.workspace_id=d.workspace_id AND c.run_id=d.run_id
        JOIN veriq_runs r ON r.workspace_id=d.workspace_id AND r.id=d.run_id
        JOIN veriq_execution_tokens t ON t.workspace_id=d.workspace_id AND t.id=d.token_id
        JOIN veriq_service_accounts s ON s.workspace_id=d.workspace_id AND s.id=t.service_id
        WHERE c.cancelled=0 AND (d.deleted=1 OR s.disabled=1 OR s.deleted=1 OR NOT ({LIVE}))
        AND EXISTS(SELECT 1 FROM veriq_jobs j WHERE j.workspace_id=d.workspace_id AND j.run_id=d.run_id AND \
            j.state NOT IN ('CLOSED','SKIPPED'))
        ORDER BY d.id LIMIT 8 FOR UPDATE OF c SKIP LOCKED")).fetch_all(&mut *db).await?;
    for row in &pending {
        let w = row.try_get("workspace_id")?;
        if console_plans::request_stop(db, w, row.try_get("run_id")?, 0).await? {
            audit(
                db,
                w,
                "scheduler",
                "plan_token.stopped",
                row.try_get("public_id")?,
                &id(),
            )
            .await?;
        }
    }
    Ok(!pending.is_empty())
}
