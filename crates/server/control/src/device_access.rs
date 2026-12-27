// Device visibility, sharing and trust use the same locked device as claims.
use super::*;
use auth::Access;

const FIELDS:&str="SELECT d.public_id,d.name,d.engine,d.deleted,d.enrolled,d.last_seen,d.quota,d.revision,\
        (SELECT headless FROM veriq_runtime_browsers WHERE runtime_id=d.id) as headless,
 CAST(EXISTS(SELECT 1 FROM veriq_claim_receipts cr WHERE cr.workspace_id=d.workspace_id
   AND cr.runtime_id=d.id AND cr.deleted=0) AS SIGNED) AS reported,
 CAST(IFNULL(d.last_seen>UTC_TIMESTAMP(6)-INTERVAL 60 SECOND,0) AS SIGNED) AS online,
 dp.owner_id,u.public_id AS owner,CAST(u.password_hash='SERVICE_DISABLED' AS SIGNED) AS machine,dp.member_ids,\
        dp.workspace_access,dp.managed,dp.credential_delivery";
const SCOPE:&str=" FROM veriq_runtimes d
 JOIN veriq_device_permissions dp ON dp.runtime_id=d.id AND dp.workspace_id=d.workspace_id AND dp.deleted=0
 JOIN veriq_accounts u ON u.id=dp.owner_id
 JOIN veriq_accounts viewer ON viewer.id=? AND viewer.deleted=0
 WHERE d.workspace_id=? AND
 (? OR dp.owner_id=viewer.id OR dp.workspace_access=1 OR JSON_CONTAINS(dp.member_ids,JSON_QUOTE(viewer.public_id)))";

fn project(v: &MySqlRow, a: &Access) -> Value {
    // Visibility permits choosing a shared device. Only its owner or an environment
    // manager may inspect who else was granted access to that device.
    let own = v.get::<i64, _>("owner_id") == a.uid;
    let grants = if own || a.environment {
        v.get::<Value, _>("member_ids")
    } else {
        json!([])
    };
    // The configured engine alone is not a device report. A claim receipt
    // (including a no-work reply) follows strict OS, architecture, headless
    // and engine validation against this immutable enrollment.
    let engine = v.get::<String, _>("engine");
    let reported = if v.get::<i64, _>("reported") == 1 {
        platform(&engine).map(|(os, arch, _)| {
            let arch = match arch {
                "x86_64" => "x64",
                "aarch64" => "arm64",
                other => other,
            };
            json!({"os":os,"arch":arch,"browsers":["chromium"]})
        })
    } else {
        None
    };
    json!({
        "runtimeId":v.get::<String,_>("public_id"),"name":v.get::<String,_>("name"),
        "headless": v.get::<Option<i8>,_>("headless").map(|n|n==1),
        "engineId": engine,
        "capabilities": reported,
        "quota": v.get::<i32,_>("quota"),
        "revision":v.get::<i64,_>("revision"),"online":v.get::<i64,_>("online")!=0,
        "revoked": v.get::<bool,_>("deleted"),
        "enrolled": v.get::<bool,_>("enrolled"),
        "ownerId": v.get::<String,_>("owner"),
        "ownerType":if v.get::<i64,_>("machine")==1 {"SERVICE_ACCOUNT"}else{"USER"},"canManage":own&&a.edit,
        "sharedWithWorkspace":v.get::<bool,_>("workspace_access"),"sharedWithUserIds":grants,
        "trustStatus":if v.get::<bool,_>("managed"){"MANAGED"}else{"USER_REGISTERED"},
        "allowCredentialDelivery":v.get::<bool,_>("credential_delivery"),
        "lastSeenAt":v.get::<Option<PlainDateTime>,_>("last_seen").map(timestamp)
    })
}
async fn browser(db: &mut Db, r: &Request<'_>, a: &Access, did: &str) -> Result<Response> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Update {
        revision: i64,
        headless: bool,
    }
    checked(r.query.is_empty() && r.scope().is_none(), INVALID)?;
    // Authentication already holds a shared lock on the viewer. Do not upgrade it
    // when browser polling overlaps another device request from the same account.
    let lock = if r.method == "PUT" {
        "FOR UPDATE OF d,dp FOR SHARE OF u,viewer"
    } else {
        "FOR SHARE"
    };
    // Keep a retired device outside both reads and writes, including mode changes submitted
    // from a drawer whose browser revision still matches after revocation.
    let row = query(&format!(
        "SELECT d.id,dp.owner_id {SCOPE} AND d.deleted=0 AND d.public_id=? {lock}"
    ))
    .bind(a.uid)
    .bind(a.w)
    .bind(a.environment)
    .bind(did)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(MISSING)?;
    let pk: i64 = row.get("id");
    if r.method == "PUT" {
        checked(
            a.environment || (a.edit && row.get::<i64, _>("owner_id") == a.uid),
            FORBIDDEN,
        )?;
        let input: Update = parse(r.body)?;
        checked((0..=9007199254740990).contains(&input.revision), INVALID)?;
        // A windowed request depends on the last reported display capability. Test it
        // in the revision-guarded write so a stale request cannot create a success audit.
        // SWITCHING records the request until the device reports the resulting state.
        let changed = query(
            "UPDATE veriq_runtime_browsers SET headless=?,health='SWITCHING',revision=revision+1,\
                updated_by=? WHERE runtime_id=? AND revision=? AND (? OR headed_available=1)",
        )
        .bind(input.headless)
        .bind(a.uid)
        .bind(pk)
        .bind(input.revision)
        .bind(input.headless)
        .execute(&mut *db)
        .await?;
        checked(changed.rows_affected() == 1, CONFLICT)?;
        audit(
            db,
            a.w,
            &a.uid.to_string(),
            "device.browser.update",
            did,
            r.rid,
        )
        .await?;
    } else {
        checked(r.body.is_empty(), INVALID)?;
    }
    let data = query(
        "SELECT headless,health,headed_available,revision FROM veriq_runtime_browsers WHERE runtime_id=?",
    )
    .bind(pk)
    .fetch_optional(db)
    .await?;
    Ok(response(
        data.map(|v| {
            json!({
                "headless": v.get::<i8,_>("headless")==1,
                "health": v.get::<String,_>("health"),
                "headedAvailable": v.get::<i8,_>("headed_available")==1,
                "revision": v.get::<i64,_>("revision")
            })
        })
        .unwrap_or(json!({"health":"UNKNOWN"})),
    ))
}
async fn one(db: &mut Db, a: &Access, did: &str) -> Result<Response> {
    let v = query(&format!(
        "{FIELDS}{SCOPE} AND d.deleted=0 AND d.public_id=?"
    ))
    .bind(a.uid)
    .bind(a.w)
    .bind(a.environment)
    .bind(did)
    .fetch_optional(db)
    .await?
    .ok_or(MISSING)?;
    Ok(response(project(&v, a)))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Grants {
    workspace_id: String,
    shared_with_workspace: bool,
    user_ids: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Trust {
    trust_status: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Delivery {
    allow_credential_delivery: bool,
}

// Plan selection and locked submission use the same predicates. Environment
// administration never confers implicit permission to run on a private device.
fn plan_scope(lock: bool) -> String {
    let suffix = if lock { " FOR SHARE" } else { "" };
    format!("{SCOPE} AND d.deleted=0 AND d.enrolled=1 AND dp.managed=1
        AND dp.credential_delivery=1 AND d.engine=?
        AND NOT EXISTS(SELECT 1 FROM veriq_account_security sec WHERE sec.account_id=dp.owner_id AND \
            sec.disabled=1{suffix})")
}

/// Returns the selected devices that this identity can use for a plan under shared locks.
/// An environment manager's broader directory visibility does not grant execution access.
pub(super) async fn eligible(db: &mut Db, a: &Access, devices: &Value) -> Result<Vec<String>> {
    let sql = format!(
        "SELECT d.public_id {} AND d.public_id IN
        (SELECT did FROM JSON_TABLE(?,'$[*]' COLUMNS(did VARCHAR(45) CHARACTER SET utf8mb4 COLLATE \
            utf8mb4_0900_as_cs PATH '$')) AS selected)
        ORDER BY d.id FOR SHARE",
        plan_scope(true)
    );
    Ok(query_scalar(&sql)
        .bind(a.uid)
        .bind(a.w)
        .bind(false)
        .bind(editor_engine())
        .bind(devices)
        .fetch_all(db)
        .await?)
}

/// Validates a bounded list of unique, canonical UUIDs while preserving caller order.
/// Omission means no exact filter. An empty or malformed list must never widen a lookup.
pub(super) fn selected_ids(ids: Option<&str>, limit: usize) -> Result<Option<String>> {
    let Some(raw) = ids else { return Ok(None) };
    checked(raw.len() < 37 * limit, INVALID)?;
    let mut seen = std::collections::HashSet::new();
    for id in raw.split(',') {
        let parsed = Uuid::parse_str(id).map_err(|_| INVALID)?;
        checked(
            parsed.to_string() == id && seen.insert(id) && seen.len() <= limit,
            INVALID,
        )?;
    }
    Ok(Some(raw.to_owned()))
}

fn directory_order(sort: &str, environment: bool) -> Result<String> {
    match sort {
        "" => return Ok("d.created_at DESC,d.id DESC".into()),
        "name:asc" => return Ok("d.name,d.id DESC".into()),
        "name:desc" => return Ok("d.name DESC,d.id DESC".into()),
        _ => preferences::validate_sort("runtimes", sort)?,
    }
    let mut order = Vec::new();
    for term in sort.split(',') {
        let (field, direction) = term.split_once(':').ok_or(INVALID)?;
        let expression = match field {
            "createdAt" => "d.created_at",
            "lastSeenAt" => "d.last_seen",
            "trust" => "dp.managed",
            "sharing" if environment => {
                "CASE WHEN dp.workspace_access THEN 2 WHEN JSON_LENGTH(dp.member_ids)>0 THEN 1 ELSE 0 END"
            }
            "sharing" => {
                "CASE WHEN dp.workspace_access THEN 2 WHEN dp.owner_id=viewer.id AND \
                        JSON_LENGTH(dp.member_ids)>0 THEN 1 ELSE 0 END"
            }
            _ => return Err(INVALID),
        };
        let direction = if direction == "asc" { "ASC" } else { "DESC" };
        order.push(format!("{expression} {direction}"));
    }
    // Imported rows may predate their IDs and share a timestamp. Only break
    // ties after all of the employee's requested fields have been applied.
    order.push("d.id DESC".to_owned());
    Ok(order.join(","))
}

mod manage;
/// Routes device requests inside the caller's authorized workspace transaction.
/// Browser and grant handlers check scope and ownership on their locked device rows.
pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    path: &[&str],
) -> Result<Response> {
    match (r.method, path) {
        ("GET" | "PUT", [id, "browser"]) => browser(db, r, a, id).await,
        ("GET", [] | [_]) | ("PUT", [_, "grants" | "trust" | "credential-delivery"]) => {
            directory_or_grants(db, r, a, path).await
        }
        ("POST", [] | [_, "revoke"]) | ("GET" | "PUT", [_, "quota"]) => {
            manage::administer(db, r, a, path).await
        }
        _ => Err(MISSING),
    }
}

async fn directory_or_grants(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    path: &[&str],
) -> Result<Response> {
    if path.is_empty() {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Page {
            page: Option<i64>,
            size: Option<i64>,
            q: Option<String>,
            exclude_status: Option<String>,
            include_revoked: Option<bool>,
            purpose: Option<String>,
            ids: Option<String>,
            sort: Option<String>,
        }
        let input: Page = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
        let page = input.page.unwrap_or(1);
        let size = input.size.unwrap_or(25);
        let search = input.q.unwrap_or_default();
        checked(
            (1..=10000000).contains(&page) && (1..=100).contains(&size) && search.len() <= 512,
            INVALID,
        )?;
        let order = directory_order(input.sort.as_deref().unwrap_or_default(), a.environment)?;
        let ids = selected_ids(input.ids.as_deref(), 20)?;
        let for_plan = match input.purpose.as_deref() {
            None => false,
            Some("PLAN") => {
                checked(a.edit && a.execute && !a.archived, FORBIDDEN)?;
                checked(input.include_revoked != Some(true), INVALID)?;
                true
            }
            _ => return Err(INVALID),
        };
        let excl = input.exclude_status.as_deref().unwrap_or("");
        checked(
            matches!(excl, "" | "REVOKED" | "PENDING" | "ONLINE" | "OFFLINE"),
            INVALID,
        )?;
        let active = if input.include_revoked == Some(true) {
            "1=1"
        } else {
            "d.deleted=0"
        };
        let scope = if for_plan {
            plan_scope(false)
        } else {
            SCOPE.to_owned()
        };
        let cond=format!("{scope} AND {active} AND LOCATE(LOWER(?),LOWER(d.name))>0 AND
            CASE WHEN d.deleted=1 THEN 'REVOKED' WHEN d.enrolled=0 THEN 'PENDING' WHEN \
                d.last_seen>UTC_TIMESTAMP(6)-INTERVAL 60 SECOND THEN 'ONLINE' ELSE 'OFFLINE' END <> ?
            AND (? IS NULL OR FIND_IN_SET(d.public_id,?))");
        let bind = |sql| {
            let q = query(sql)
                .bind(a.uid)
                .bind(a.w)
                .bind(!for_plan && a.environment);
            let q = if for_plan { q.bind(editor_engine()) } else { q };
            q.bind(&search).bind(excl).bind(&ids).bind(&ids)
        };
        let count = format!("SELECT COUNT(*) AS n{cond}");
        let data = format!("{FIELDS}{cond} ORDER BY {order} LIMIT ? OFFSET ?");
        let total: i64 = bind(&count).fetch_one(&mut *db).await?.try_get("n")?;
        let rows = bind(&data)
            .bind(size)
            .bind((page - 1) * size)
            .fetch_all(&mut *db)
            .await?;
        return Ok(response(
            json!({"page":page,"size":size,"total":total,"items":rows.iter().map(|v|project(v,a)).collect::<Vec<_>>()}),
        ));
    }
    if let [did] = path {
        return one(db, a, did).await;
    }
    let [did, action] = path else {
        return Err(MISSING);
    };
    // All three permission changes require edit access. Lock the live device and grants
    // together so each decision uses the same state as the final revision and audit.
    checked(a.edit, FORBIDDEN)?;
    let row = query(
        "SELECT d.id,dp.owner_id,dp.managed,dp.credential_delivery,dp.workspace_access,dp.member_ids,w.public_id,
        CAST(dp.workspace_access OR JSON_LENGTH(dp.member_ids)>0 AS SIGNED) AS shared
        FROM veriq_runtimes d JOIN veriq_device_permissions dp ON dp.runtime_id=d.id AND dp.deleted=0
        JOIN veriq_workspaces w ON w.id=d.workspace_id
        WHERE d.workspace_id=? AND d.public_id=? AND d.deleted=0 FOR UPDATE OF d,dp",
    )
    .bind(a.w)
    .bind(did)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(MISSING)?;
    let pk = row.get::<i64, _>("id");
    let owner = row.get::<i64, _>("owner_id");
    let shared = row.get::<i64, _>("shared") == 1;
    match *action {
        "grants" => {
            checked(owner == a.uid, FORBIDDEN)?;
            let g: Grants = parse(r.body)?;
            checked(
                g.workspace_id == row.get::<String, _>("public_id"),
                FORBIDDEN,
            )?;
            checked(g.user_ids.len() <= 100, INVALID)?;
            let mut members = std::collections::BTreeSet::new();
            for id in g.user_ids {
                let uid:i64=query_scalar("SELECT m.account_id FROM veriq_effective_memberships m JOIN \
                        veriq_accounts u ON m.account_id=u.id WHERE m.workspace_id=? AND u.public_id=? AND \
                        u.deleted=0 AND m.deleted=0 AND NOT EXISTS(SELECT 1 FROM veriq_account_security sec \
                        WHERE sec.account_id=u.id AND sec.disabled=1 FOR SHARE) FOR SHARE")
                    .bind(a.w).bind(&id).fetch_optional(&mut *db).await?.ok_or(INVALID)?;
                if uid != owner {
                    checked(!g.shared_with_workspace && members.insert(id), INVALID)?;
                }
            }
            // Compare after checking ownership and validating every requested member. A replay
            // must not clear trust, cancel attempts, or issue a second mutation audit event.
            let previous: std::collections::BTreeSet<String> =
                serde_json::from_value(row.try_get("member_ids")?).map_err(|_| CONFLICT)?;
            if g.shared_with_workspace == row.get::<bool, _>("workspace_access")
                && previous == members
            {
                return one(db, a, did).await;
            }
            query(
                "UPDATE veriq_device_permissions SET workspace_access=?,member_ids=?,managed=0,\
                    credential_delivery=0,updated_by=? WHERE runtime_id=?",
            )
            .bind(g.shared_with_workspace)
            .bind(json!(members))
            .bind(a.uid)
            .bind(pk)
            .execute(&mut *db)
            .await?;
            // Revoking access requests a stop. The independent lease and
            // capacity are retained until a verified stop or external review.
            query(
                "UPDATE veriq_attempts a JOIN veriq_jobs j ON j.id=a.job_id
                   JOIN veriq_accounts u ON u.id=j.created_by
                   JOIN veriq_device_permissions dp ON dp.runtime_id=a.runtime_id
                   SET a.cancel=1 WHERE a.runtime_id=? AND a.workspace_id=?
                   AND a.capacity='HELD' AND a.phase IN ('CLAIMED','ACTIVATED','RUNNING')
                   AND dp.owner_id<>u.id AND dp.workspace_access=0
                   AND NOT JSON_CONTAINS(dp.member_ids,JSON_QUOTE(u.public_id))",
            )
            .bind(pk)
            .bind(a.w)
            .execute(&mut *db)
            .await?;
        }
        "trust" => {
            checked(query("SELECT id FROM veriq_account_profiles WHERE account_id=? AND system_admin=1 AND \
                    deleted=0 FOR SHARE").bind(a.uid).fetch_optional(&mut *db).await?.is_some(),FORBIDDEN)?;
            let t: Trust = parse(r.body)?;
            checked(
                matches!(t.trust_status.as_str(), "MANAGED" | "USER_REGISTERED"),
                INVALID,
            )?;
            checked(shared || t.trust_status != "MANAGED", CONFLICT)?;
            // Repeating an authorized trust choice preserves the separate delivery grant.
            // A transition in either direction requires a fresh delivery decision.
            if row.get::<bool, _>("managed") == (t.trust_status == "MANAGED") {
                return one(db, a, did).await;
            }
            query("UPDATE veriq_device_permissions SET managed=?,credential_delivery=0,updated_by=? WHERE runtime_id=?")
                .bind(t.trust_status=="MANAGED").bind(a.uid).bind(pk).execute(&mut *db).await?;
        }
        "credential-delivery" => {
            checked(a.environment, FORBIDDEN)?;
            let d: Delivery = parse(r.body)?;
            // Enabling delivery needs current sharing and trust even on a retry. Allow
            // withdrawal when either prerequisite has already disappeared.
            checked(
                !d.allow_credential_delivery || (shared && row.get::<bool, _>("managed")),
                CONFLICT,
            )?;
            if row.get::<bool, _>("credential_delivery") == d.allow_credential_delivery {
                return one(db, a, did).await;
            }
            query("UPDATE veriq_device_permissions SET credential_delivery=?,updated_by=? WHERE runtime_id=?")
                .bind(d.allow_credential_delivery).bind(a.uid).bind(pk).execute(&mut *db).await?;
        }
        _ => return Err(MISSING),
    }
    query("UPDATE veriq_runtimes SET revision=revision+1,updated_by=? WHERE id=?")
        .bind(a.uid)
        .bind(pk)
        .execute(&mut *db)
        .await?;
    audit(
        db,
        a.w,
        &a.uid.to_string(),
        &format!("device.{action}"),
        did,
        r.rid,
    )
    .await?;
    one(db, a, did).await
}

fn member_row(v: &MySqlRow) -> Value {
    json!({
        "userId": v.get::<String, _>("public_id"),
        "email": v.get::<String, _>("email"),
        "displayName": v.get::<String, _>("label"),
        "role": v.get::<String, _>("role"),
        "status": if v.get::<bool, _>("deleted") { "DISABLED" } else { "ACTIVE" },
        "revision": v.get::<i64, _>("revision"),
        "userDisabled": v.get::<i64, _>("blocked") == 1,
    })
}

// A saved grant may now reference a suspended or removed member. Resolve at most 100
// exact IDs in one scoped read, without returning profile details for ineligible users.
async fn member_choices(
    db: &mut Db,
    a: &Access,
    ids: &str,
    page: i64,
    size: i64,
) -> Result<Response> {
    let ids: Vec<_> = ids.split(',').collect();
    // JSON_TABLE carries input positions through the eligibility joins. Missing or
    // disabled identities contribute neither a profile nor a slot in the returned page.
    let rows = query(
        "SELECT u.public_id,u.email,COALESCE(p.display_name,u.email) AS label,
          CAST(0 AS SIGNED) AS blocked,m.role,m.deleted,m.revision
        FROM JSON_TABLE(?, '$[*]' COLUMNS (
          seq FOR ORDINALITY, uid VARCHAR(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs PATH '$'
        )) AS wanted
        JOIN veriq_accounts u ON u.public_id=wanted.uid AND u.deleted=0 AND u.password_hash<>'SERVICE_DISABLED'
        JOIN veriq_effective_memberships m ON m.account_id=u.id AND m.workspace_id=? AND m.deleted=0
        LEFT JOIN veriq_account_profiles p ON p.account_id=u.id AND p.deleted=0
        WHERE NOT EXISTS (SELECT 1 FROM veriq_account_security s WHERE s.account_id=u.id AND s.disabled=1)
        ORDER BY wanted.seq",
    )
    .bind(json!(ids))
    .bind(a.w)
    .fetch_all(db)
    .await?;
    // The input bounds this result. Count and page the same filtered snapshot even on an
    // out-of-range page, without a second query or an unbounded read of the member directory.
    let total = rows.len() as i64;
    let items = rows
        .iter()
        .skip(((page - 1) * size) as usize)
        .take(size as usize)
        .map(member_row)
        .collect::<Vec<_>>();
    Ok(response(json!({
        "page":page,"size":size,"total":total,"totalPages":(total+size-1)/size,"items":items
    })))
}

/// Serves both the membership directory and exact selections in the current workspace.
/// Batch lookups retain selection order and exclude ineligible accounts even when the
/// caller omits the active and disabled filters used by the member picker.
pub(super) async fn members(db: &mut Db, r: &Request<'_>, a: &Access) -> Result<Response> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Page {
        page: Option<i64>,
        size: Option<i64>,
        q: Option<String>,
        user_id: Option<Uuid>,
        user_ids: Option<String>,
        active: Option<bool>,
        user_disabled: Option<bool>,
        sort: Option<String>,
    }
    let input: Page = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    let page = input.page.unwrap_or(1);
    let size = input.size.unwrap_or(25);
    checked(
        (1..=10000000).contains(&page) && (1..=100).contains(&size),
        INVALID,
    )?;
    if let Some(ids) = selected_ids(input.user_ids.as_deref(), 100)? {
        // Competing filters could silently hide a saved grant or reorder the selection
        // according to an unrelated directory sort preference. Reject those combinations.
        checked(
            input.q.is_none()
                && input.user_id.is_none()
                && input.sort.is_none()
                && input.active != Some(false)
                && input.user_disabled != Some(true),
            INVALID,
        )?;
        return member_choices(db, a, &ids, page, size).await;
    }
    let search = input.q.unwrap_or_default();
    let uid = input.user_id.map(|id| id.to_string());
    checked(search.len() <= 512, INVALID)?;
    let mut order = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for term in input
        .sort
        .as_deref()
        .unwrap_or_default()
        .split(',')
        .filter(|s| !s.is_empty())
    {
        let (name, dir) = term.split_once(':').ok_or(INVALID)?;
        checked(seen.insert(name), INVALID)?;
        let col = match name {
            "createdAt" => "m.created_at",
            "role" => "m.role",
            "status" => "m.deleted",
            _ => return Err(INVALID),
        };
        let direction = match dir {
            "asc" => "ASC",
            "desc" => "DESC",
            _ => return Err(INVALID),
        };
        order.push(format!("{col} {direction}"));
    }
    order.push("m.id DESC".to_owned());
    let order = order.join(",");
    let cond = " FROM veriq_memberships m JOIN veriq_accounts a ON a.id=m.account_id AND a.deleted=0
        LEFT JOIN veriq_account_profiles p ON p.account_id=a.id AND p.deleted=0
        LEFT JOIN veriq_account_security sec ON sec.account_id=a.id
        LEFT JOIN veriq_membership_suspensions ms ON ms.workspace_id=m.workspace_id AND ms.membership_id=m.id \
            AND ms.revision=m.revision AND ms.deleted=0
        WHERE m.workspace_id=? AND (m.deleted=0 OR ms.id IS NOT NULL) AND a.password_hash<>'SERVICE_DISABLED'
        AND (? IS NULL OR m.deleted<>?) AND (? IS NULL OR IFNULL(sec.disabled,0)=?) AND (? IS NULL OR a.public_id=?)
        AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',a.email,p.display_name)))>0";
    let total: i64 = query_scalar(&format!("SELECT COUNT(*){cond}"))
        .bind(a.w)
        .bind(input.active)
        .bind(input.active)
        .bind(input.user_disabled)
        .bind(input.user_disabled)
        .bind(&uid)
        .bind(&uid)
        .bind(&search)
        .fetch_one(&mut *db)
        .await?;
    let rows=query(&format!("SELECT a.public_id,a.email,COALESCE(p.display_name,a.email) AS label,\
            CAST(IFNULL(sec.disabled,0) AS SIGNED) AS blocked,m.role,m.deleted,m.revision{cond} ORDER BY \
            {order} LIMIT ? OFFSET ?"))
        .bind(a
            .w)
        .bind(input
            .active)
        .bind(input
            .active)
        .bind(input
            .user_disabled)
        .bind(input
            .user_disabled)
        .bind(&uid)
        .bind(&uid)
        .bind(&search)
        .bind(size)
        .bind((page-1)*size)
        .fetch_all(&mut *db).await?;
    let items = rows.iter().map(member_row).collect::<Vec<_>>();
    Ok(response(
        json!({"page":page,"size":size,"total":total,"totalPages":(total+size-1)/size,"items":items}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directory_sort_accepts_preference_orders_without_using_hidden_grants() {
        for field in ["trust", "sharing", "lastSeenAt", "createdAt", "name"] {
            for direction in ["asc", "desc"] {
                assert!(directory_order(&format!("{field}:{direction}"), false).is_ok());
            }
        }
        let order = directory_order("sharing:desc,trust:asc,lastSeenAt:desc", false).unwrap();
        assert!(order.contains("dp.owner_id=viewer.id"));
        assert!(order.ends_with("DESC,dp.managed ASC,d.last_seen DESC,d.id DESC"));
        assert_eq!(
            directory_order("", true).unwrap(),
            "d.created_at DESC,d.id DESC"
        );
        assert_eq!(
            directory_order("createdAt:asc,trust:desc", false).unwrap(),
            "d.created_at ASC,dp.managed DESC,d.id DESC"
        );
        assert_eq!(
            directory_order("createdAt:desc", true).unwrap(),
            directory_order("", true).unwrap()
        );
        for bad in [
            "trust:asc,trust:desc",
            "trust:asc,name:desc",
            "sharing:",
            "id:asc",
            "trust:ASC",
            "trust:asc,sharing:asc,createdAt:desc,lastSeenAt:desc,trust:desc",
        ] {
            assert!(directory_order(bad, false).is_err());
        }
    }

    #[test]
    fn selected_ids_are_unique_and_bounded() {
        let ids = [id(), id()];
        assert!(selected_ids(Some(&ids.join(",")), 2).is_ok());
        assert!(selected_ids(Some(&ids.join(",")), 1).is_err());
        assert!(selected_ids(Some(&format!("{0},{0}", ids[0])), 2).is_err());
        for bad in ["", "not-a-uuid", ","] {
            assert!(selected_ids(Some(bad), 20).is_err());
        }
    }
}
