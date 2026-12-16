// Device visibility, sharing and trust use the same locked device as claims.
use super::*;
use auth::Access;

const FIELDS:&str="SELECT d.public_id,d.name,d.engine,d.deleted,d.enrolled,d.last_seen,d.quota,d.revision,(SELECT headless FROM runtime_browsers WHERE runtime_id=d.id) as headless,
 CAST(EXISTS(SELECT 1 FROM claim_receipts cr WHERE cr.workspace_id=d.workspace_id
   AND cr.runtime_id=d.id AND cr.deleted=0) AS SIGNED) AS reported,
 CAST(IFNULL(d.last_seen>UTC_TIMESTAMP(6)-INTERVAL 60 SECOND,0) AS SIGNED) AS online,
 dp.owner_id,u.public_id AS owner,CAST(u.password_hash='SERVICE_DISABLED' AS SIGNED) AS machine,dp.member_ids,dp.workspace_access,dp.managed,dp.credential_delivery";
const SCOPE:&str=" FROM runtimes d
 JOIN device_permissions dp ON dp.runtime_id=d.id AND dp.workspace_id=d.workspace_id AND dp.deleted=0
 JOIN accounts u ON u.id=dp.owner_id
 JOIN accounts viewer ON viewer.id=? AND viewer.deleted=0
 WHERE d.workspace_id=? AND
 (? OR dp.owner_id=viewer.id OR dp.workspace_access=1 OR JSON_CONTAINS(dp.member_ids,JSON_QUOTE(viewer.public_id)))";

fn project(v: &MySqlRow, a: &Access) -> Value {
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
        "headless":v.get::<Option<i8>,_>("headless").map(|n|n==1),"engineId":engine,"capabilities":reported,"quota":v.get::<i32,_>("quota"),
        "revision":v.get::<i64,_>("revision"),"online":v.get::<i64,_>("online")!=0,
        "revoked":v.get::<bool,_>("deleted"),"enrolled":v.get::<bool,_>("enrolled"),"ownerId":v.get::<String,_>("owner"),
        "ownerType":if v.get::<i64,_>("machine")==1 {"SERVICE_ACCOUNT"}else{"USER"},"canManage":own&&a.edit,
        "sharedWithWorkspace":v.get::<bool,_>("workspace_access"),"sharedWithUserIds":grants,
        "trustStatus":if v.get::<bool,_>("managed"){"MANAGED"}else{"USER_REGISTERED"},
        "allowCredentialDelivery":v.get::<bool,_>("credential_delivery"),
        "lastSeenAt":v.get::<Option<PlainDateTime>,_>("last_seen").map(timestamp)
    })
}
pub(super) async fn browser(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    did: &str,
) -> Result<Response> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Update {
        revision: i64,
        headless: bool,
    }
    checked(r.query.is_empty() && r.scope().is_none(), INVALID)?;
    let row = query(&format!(
        "SELECT d.id,dp.owner_id {SCOPE} AND d.public_id=? FOR UPDATE"
    ))
    .bind(a.uid)
    .bind(a.w)
    .bind(a.environment)
    .bind(did)
    .fetch_one(&mut *db)
    .await?;
    let pk: i64 = row.get("id");
    if r.method == "PUT" {
        checked(
            a.environment || (a.edit && row.get::<i64, _>("owner_id") == a.uid),
            FORBIDDEN,
        )?;
        let input: Update = parse(r.body)?;
        checked((0..=9007199254740990).contains(&input.revision), INVALID)?;
        let changed=query("UPDATE runtime_browsers SET headless=?,health='SWITCHING',revision=revision+1,updated_by=? WHERE runtime_id=? AND revision=? AND (? OR headed_available=1)")
            .bind(input.headless).bind(a.uid).bind(pk).bind(input.revision).bind(input.headless).execute(&mut *db).await?;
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
        "SELECT headless,health,headed_available,revision FROM runtime_browsers WHERE runtime_id=?",
    )
    .bind(pk)
    .fetch_optional(db)
    .await?;
    Ok(response(data.map(|v|json!({"headless":v.get::<i8,_>("headless")==1,"health":v.get::<String,_>("health"),"headedAvailable":v.get::<i8,_>("headed_available")==1,"revision":v.get::<i64,_>("revision")})).unwrap_or(json!({"health":"UNKNOWN"}))))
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

pub(super) async fn handle(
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
        let order = match input.sort.as_deref() {
            None | Some("" | "createdAt:desc") => "d.id DESC",
            Some("createdAt:asc") => "d.id",
            Some("name:asc") => "d.name,d.id DESC",
            Some("name:desc") => "d.name DESC,d.id DESC",
            Some("lastSeenAt:asc") => "d.last_seen,d.id DESC",
            Some("lastSeenAt:desc") => "d.last_seen DESC,d.id DESC",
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
        let cond=format!("{SCOPE} AND {active} AND LOCATE(LOWER(?),LOWER(d.name))>0 AND
            CASE WHEN d.deleted=1 THEN 'REVOKED' WHEN d.enrolled=0 THEN 'PENDING' WHEN d.last_seen>UTC_TIMESTAMP(6)-INTERVAL 60 SECOND THEN 'ONLINE' ELSE 'OFFLINE' END <> ?");
        let total: i64 = query_scalar(&format!("SELECT COUNT(*){cond}"))
            .bind(a.uid)
            .bind(a.w)
            .bind(a.environment)
            .bind(&search)
            .bind(excl)
            .fetch_one(&mut *db)
            .await?;
        let rows = query(&format!("{FIELDS}{cond} ORDER BY {order} LIMIT ? OFFSET ?"))
            .bind(a.uid)
            .bind(a.w)
            .bind(a.environment)
            .bind(&search)
            .bind(excl)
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
    checked(a.edit, FORBIDDEN)?;
    let row = query(
        "SELECT d.id,dp.owner_id,dp.managed,w.public_id,
        CAST(dp.workspace_access OR JSON_LENGTH(dp.member_ids)>0 AS SIGNED) AS shared
        FROM runtimes d JOIN device_permissions dp ON dp.runtime_id=d.id AND dp.deleted=0
        JOIN workspaces w ON w.id=d.workspace_id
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
                let uid:i64=query_scalar("SELECT m.account_id FROM effective_memberships m JOIN accounts u ON m.account_id=u.id WHERE m.workspace_id=? AND u.public_id=? AND u.deleted=0 AND m.deleted=0 AND NOT EXISTS(SELECT 1 FROM account_security sec WHERE sec.account_id=u.id AND sec.disabled=1 FOR SHARE) FOR SHARE")
                    .bind(a.w).bind(&id).fetch_optional(&mut *db).await?.ok_or(INVALID)?;
                if uid != owner {
                    checked(!g.shared_with_workspace && members.insert(id), INVALID)?;
                }
            }
            query("UPDATE device_permissions SET workspace_access=?,member_ids=?,managed=0,credential_delivery=0,updated_by=? WHERE runtime_id=?")
                .bind(g.shared_with_workspace).bind(json!(members)).bind(a.uid).bind(pk).execute(&mut *db).await?;
            // Revoking access requests a stop. The independent lease and
            // capacity are retained until a verified stop or external review.
            query(
                "UPDATE attempts a JOIN jobs j ON j.id=a.job_id
                   JOIN accounts u ON u.id=j.created_by
                   JOIN device_permissions dp ON dp.runtime_id=a.runtime_id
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
            checked(query("SELECT id FROM account_profiles WHERE account_id=? AND system_admin=1 AND deleted=0 FOR SHARE").bind(a.uid).fetch_optional(&mut *db).await?.is_some(),FORBIDDEN)?;
            let t: Trust = parse(r.body)?;
            checked(
                matches!(t.trust_status.as_str(), "MANAGED" | "USER_REGISTERED"),
                INVALID,
            )?;
            checked(shared || t.trust_status != "MANAGED", CONFLICT)?;
            query("UPDATE device_permissions SET managed=?,credential_delivery=0,updated_by=? WHERE runtime_id=?")
                .bind(t.trust_status=="MANAGED").bind(a.uid).bind(pk).execute(&mut *db).await?;
        }
        "credential-delivery" => {
            checked(a.environment, FORBIDDEN)?;
            let d: Delivery = parse(r.body)?;
            checked(
                !d.allow_credential_delivery || (shared && row.get::<bool, _>("managed")),
                CONFLICT,
            )?;
            query("UPDATE device_permissions SET credential_delivery=?,updated_by=? WHERE runtime_id=?")
                .bind(d.allow_credential_delivery).bind(a.uid).bind(pk).execute(&mut *db).await?;
        }
        _ => return Err(MISSING),
    }
    query("UPDATE runtimes SET revision=revision+1,updated_by=? WHERE id=?")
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

// The picker is intentionally scoped to active workspace members.
pub(super) async fn members(db: &mut Db, r: &Request<'_>, a: &Access) -> Result<Response> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Page {
        page: Option<i64>,
        size: Option<i64>,
        q: Option<String>,
        user_id: Option<Uuid>,
        active: Option<bool>,
        user_disabled: Option<bool>,
        sort: Option<String>,
    }
    let input: Page = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    let page = input.page.unwrap_or(1);
    let size = input.size.unwrap_or(25);
    let search = input.q.unwrap_or_default();
    let uid = input.user_id.map(|id| id.to_string());
    checked(
        (1..=10000000).contains(&page) && (1..=100).contains(&size) && search.len() <= 512,
        INVALID,
    )?;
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
    let cond = " FROM memberships m JOIN accounts a ON a.id=m.account_id AND a.deleted=0
        LEFT JOIN account_profiles p ON p.account_id=a.id AND p.deleted=0
        LEFT JOIN account_security sec ON sec.account_id=a.id
        LEFT JOIN membership_suspensions ms ON ms.workspace_id=m.workspace_id AND ms.membership_id=m.id AND ms.revision=m.revision AND ms.deleted=0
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
    let rows=query(&format!("SELECT a.public_id,a.email,COALESCE(p.display_name,a.email) AS label,CAST(IFNULL(sec.disabled,0) AS SIGNED) AS blocked,m.role,m.deleted,m.revision{cond} ORDER BY {order} LIMIT ? OFFSET ?"))
        .bind(a.w).bind(input.active).bind(input.active).bind(input.user_disabled).bind(input.user_disabled).bind(&uid).bind(&uid).bind(&search).bind(size).bind((page-1)*size).fetch_all(&mut *db).await?;
    let items=rows.iter().map(|v|json!({"userId":v.get::<String,_>("public_id"),"email":v.get::<String,_>("email"),"displayName":v.get::<String,_>("label"),"role":v.get::<String,_>("role"),"status":if v.get::<bool,_>("deleted"){"DISABLED"}else{"ACTIVE"},"revision":v.get::<i64,_>("revision"),"userDisabled":v.get::<i64,_>("blocked")==1})).collect::<Vec<_>>();
    Ok(response(
        json!({"page":page,"size":size,"total":total,"totalPages":(total+size-1)/size,"items":items}),
    ))
}
