//! Translate an authenticated session into a database actor and a current workspace decision.
//! A browser session carries a CSRF binding. A native bearer session does not. Neither the presence of a
//! cookie nor an employee identity alone is sufficient to authorize a workspace operation.
//! The application validates the request origin at the HTTP boundary. The actor check below binds a
//! state-changing browser request to the CSRF secret stored with its own live session. Domain handlers
//! still have to check the selected workspace and required grants on the mutation transaction.
use super::*;
use argon2::{Argon2, PasswordHash, PasswordVerifier};
use axum::http::header::SET_COOKIE;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Login {
    email: String,
    password: String,
}
/// Issue a session only for credentials that remain valid at insertion time. Password verification
/// happens outside the transaction so a slow hash cannot hold a connection or block a concurrent account
/// update.
pub(super) async fn login(r: &Request<'_>) -> Result<Response> {
    let Login { email, password } = parse(r.body)?;
    checked(
        email.contains('@') && email.len() <= 255 && (1..=512).contains(&password.len()),
        INVALID,
    )?;
    let row = query("SELECT id,password_hash FROM veriq_accounts WHERE email=? AND deleted=0")
        .bind(email.trim().to_lowercase())
        .fetch_optional(&r.app.pool)
        .await?
        .ok_or(UNAUTH)?;
    let hash: String = row.get("password_hash");
    // Reserve scarce hashing capacity before entering the blocking pool. Moving the permit into the
    // closure keeps that capacity charged even if the client disconnects while verification runs.
    let permit = r
        .app
        .hashers
        .clone()
        .try_acquire_owned()
        .map_err(|_| Fault(429, "LOGIN_BUSY"))?;
    let valid = tokio::task::spawn_blocking(move || {
        let _p = permit;
        PasswordHash::new(&hash).is_ok_and(|encoded| {
            Argon2::default()
                .verify_password(password.as_bytes(), &encoded)
                .is_ok()
        })
    })
    .await
    .map_err(|_| BUSY)?;
    checked(valid, UNAUTH)?;
    let mut tx = r.app.pool.begin().await?;
    let uid: i64 = row.get("id");
    let token = secret();
    let csrf = secret();
    let web = r.headers.contains_key("origin");
    // A password rotation or suspension could commit between the initial lookup and this insert. Tie
    // the insert to the exact hash that passed verification and check that one account still qualifies.
    let inserted=query("INSERT INTO veriq_sessions(account_id,token_hash,csrf_hash,expires_at) SELECT id,?,?,\
            UTC_TIMESTAMP(6)+INTERVAL 12 HOUR FROM veriq_accounts WHERE deleted=0 AND id=? AND password_hash=? \
            AND NOT EXISTS (SELECT 1 FROM veriq_account_security sec WHERE sec.account_id=veriq_accounts.id AND \
            sec.disabled=1)")
 .bind(digest(&token))
        .bind(web
     .then(||digest(&csrf)))
        .bind(uid)
        .bind(row
     .get::<String,_>("password_hash"))
        .execute(&mut *tx).await?;
    checked(inserted.rows_affected() == 1, UNAUTH)?;
    if let Some((family, version, platform)) =
        header(r.headers, "user-agent").and_then(account::session_device)
    {
        query("INSERT INTO veriq_session_devices(session_id,browser,version,platform,created_by,updated_by) \
                VALUES(?,?,?,?,?,?)")
            .bind(inserted.last_insert_id()).bind(family).bind(version).bind(platform).bind(uid).bind(uid)
            .execute(&mut *tx).await?;
    }
    // Read the account view on the same connection so it can see the uncommitted session. Do not return
    // either representation of the token until the transaction succeeds.
    let mut data = me(&mut tx, uid, &token, None).await?;
    tx.commit().await?;
    if !web {
        data["token"] = json!(token)
    }
    let mut res = response(data);
    if web {
        let secure = if r.app.origin.starts_with("https:") {
            "; Secure"
        } else {
            ""
        };
        // The browser needs to copy the CSRF value into a request header. Keep only the session bearer
        // inaccessible to script. Both cookies share the lifetime of the corresponding database
        // session.
        for cookie in [
            format!("veriq_session={token}; HttpOnly"),
            format!("veriq_csrf={csrf}"),
        ] {
            res.headers_mut().append(
                SET_COOKIE,
                format!("{cookie}; Path=/; SameSite=Strict; Max-Age=43200{secure}")
                    .parse()
                    .unwrap(),
            );
        }
    }
    Ok(res)
}
fn cookie<'a>(r: &'a Request<'_>) -> Result<&'a str> {
    header(r.headers, "cookie")
        .and_then(|v| {
            v.split(';')
                .find_map(|kv| kv.trim().strip_prefix("veriq_session="))
        })
        .ok_or(UNAUTH)
}
/// Resolve the current actor on the connection used by the operation. An explicit Authorization header
/// selects bearer authentication even when a cookie is also present. An invalid header must not silently
/// switch the caller to a different account.
pub(super) async fn actor(db: &mut Db, r: &Request<'_>) -> Result<i64> {
    let bearer = r.headers.contains_key("authorization");
    let token = if bearer { r.bearer()? } else { cookie(r)? };
    // An employee identity was verified against a particular settings snapshot before entering this
    // transaction. Pin that generation while binding the employee and comparing the resulting account
    // with the session owner.
    let bound = if let Some(employee) = &r.employee {
        checked(veriq_settings::lock_current(db).await, UNAUTH)?;
        Some(employee.bind(db).await?)
    } else {
        None
    };
    // A PATCH may update the same rows used to authenticate it. Taking the write lock here avoids
    // competing readers both trying to upgrade a shared lock later.
    let lock = if r.method == "PATCH" {
        "FOR UPDATE"
    } else {
        "FOR SHARE"
    };
    let session=query(&format!("SELECT account_id,csrf_hash FROM veriq_sessions s JOIN veriq_accounts a ON \
            s.account_id=a.id WHERE s.token_hash=? AND s.expires_at>UTC_TIMESTAMP(6) AND s.deleted=0 AND \
            a.deleted=0 AND NOT EXISTS(SELECT 1 FROM veriq_account_security sec WHERE sec.account_id=a.id AND \
            sec.disabled=1 FOR SHARE) {lock}")).bind(digest(token)).fetch_optional(db).await?.ok_or(UNAUTH)?;
    checked(
        bound.is_none_or(|uid| uid == session.get::<i64, _>("account_id")),
        UNAUTH,
    )?;
    let csrf: Option<Vec<u8>> = session.get("csrf_hash");
    // Enforce the delivery channel chosen at login. Accepting a browser session as a bearer would skip
    // its CSRF requirement. Accepting a native token as a cookie would introduce ambient authority.
    checked(bearer == csrf.is_none(), FORBIDDEN)?;
    if !bearer && r.method != "GET" {
        checked(
            r.headers.contains_key("origin")
                && csrf == Some(digest(header(r.headers, "x-csrf-token").ok_or(FORBIDDEN)?)),
            FORBIDDEN,
        )?;
    }
    Ok(session.get("account_id"))
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Directory {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    role: String,
    exclude_id: Option<Uuid>,
}
// Apply the caller scope before filtering or paging. Search may match a name or directory key, but no
// filter can widen an employee token beyond its bound workspace.
async fn workspaces(
    db: &mut Db,
    uid: i64,
    scope: Option<&str>,
    filter: Directory,
) -> Result<Value> {
    let (page, size) = (filter.page.unwrap_or(1), filter.size.unwrap_or(25));
    checked(
        (1..=10000000).contains(&page) && (1..=100).contains(&size) && filter.q.len() <= 512,
        INVALID,
    )?;
    let q = filter.q.trim();
    let role = filter.role;
    collection::selection(&role, &["OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"])?;
    let exclude = filter.exclude_id.map(|id| id.to_string());
    let filter=" FROM veriq_effective_memberships m JOIN veriq_workspaces w ON w.id=m.workspace_id
        LEFT JOIN veriq_workspace_keys k ON k.workspace_id=w.id
        WHERE m.account_id=? AND m.deleted=0 AND w.deleted=0 AND (? IS NULL OR w.public_id=?)
        AND (? IS NULL OR w.public_id<>?) AND (?='' OR FIND_IN_SET(m.role,?)>0)
        AND (LOCATE(LOWER(?),LOWER(w.name))>0 OR LOCATE(LOWER(?),LOWER(COALESCE(k.workspace_key,w.public_id)))>0)";
    let rows=query(&format!("SELECT w.public_id,w.name,m.role,m.permissions,m.archived,IF(m.archived=1 AND \
            IFNULL((SELECT JSON_CONTAINS(JSON_EXTRACT(p.roles,CONCAT('$.',m.role)),\
            JSON_QUOTE('manage_environment')) FROM veriq_workspace_role_policies p WHERE \
            p.workspace_id=m.workspace_id AND p.deleted=0),m.role IN ('OWNER','ADMIN')),1,0) AS \
            archived_environment,w.created_at,COALESCE(k.workspace_key,w.public_id) AS directory_key,
        IFNULL((SELECT MAX(c.revision) FROM veriq_workspace_changes c WHERE c.workspace_id=w.id),1) AS revision
        {filter} ORDER BY w.id LIMIT ? OFFSET ?"))
        .bind(uid)
        .bind(scope)
        .bind(scope)
        .bind(&exclude)
        .bind(&exclude)
        .bind(&role)
        .bind(&role)
        .bind(q)
        .bind(q)
        .bind(size)
        .bind((page-1)*size)
        .fetch_all(&mut *db).await?;
    let total: i64 = query_scalar(&format!("SELECT COUNT(*){filter}"))
        .bind(uid)
        .bind(scope)
        .bind(scope)
        .bind(&exclude)
        .bind(&exclude)
        .bind(&role)
        .bind(&role)
        .bind(q)
        .bind(q)
        .fetch_one(db)
        .await?;
    let items: Vec<_> = rows.iter().map(workspace).collect();
    Ok(json!({"items":items,"page":page,"size":size,"total":total}))
}
// Share one representation between directory results and explicit workspace selection. An archived
// environment grant has a separate meaning from general authority to edit the workspace.
fn workspace(row: &MySqlRow) -> Value {
    json!({
        "workspaceId": row.get::<String,_>("public_id"),
        "archived": row.get::<i64,_>("archived")==1,
        "archivedEnvironment": row.get::<i64,_>("archived_environment")==1,
        "key": row.get::<String,_>("directory_key"),
        "createdAt": timestamp(row.get("created_at")),
        "name": row.get::<String,_>("name"),
        "role": row.get::<String,_>("role"),
        "permissions": row.get::<Value,_>("permissions"),
        "revision": row.get::<i64,_>("revision")
    })
}
/// Resolve an exact workspace through current membership. A user with more than a hundred memberships
/// can legitimately select a workspace absent from the session bootstrap page.
pub(super) async fn workspace_detail(db: &mut Db, uid: i64, wid: &str) -> Result<Value> {
    let row = query("SELECT w.public_id,w.name,m.role,m.permissions,m.archived,IF(m.archived=1 AND \
            IFNULL((SELECT JSON_CONTAINS(JSON_EXTRACT(p.roles,CONCAT('$.',m.role)),\
            JSON_QUOTE('manage_environment')) FROM veriq_workspace_role_policies p WHERE \
            p.workspace_id=m.workspace_id AND p.deleted=0),m.role IN ('OWNER','ADMIN')),1,0) AS \
            archived_environment,w.created_at,COALESCE((SELECT k.workspace_key FROM veriq_workspace_keys k \
            WHERE k.workspace_id=w.id),w.public_id) AS directory_key,IFNULL((SELECT MAX(c.revision) FROM \
            veriq_workspace_changes c WHERE c.workspace_id=w.id),1) AS revision FROM \
            veriq_effective_memberships m JOIN veriq_workspaces w ON w.id=m.workspace_id WHERE w.public_id=? \
            AND m.account_id=? AND m.deleted=0 AND w.deleted=0")
        .bind(wid)
        .bind(uid)
        .fetch_optional(db)
        .await?
        .ok_or(FORBIDDEN)?;
    Ok(workspace(&row))
}
// The initial workspace list is bounded to keep session creation independent of the full directory
// size. Its contents are for navigation. Later operations resolve permissions again by workspace ID.
async fn me(db: &mut Db, uid: i64, token: &str, scope: Option<&str>) -> Result<Value> {
    let a=query("SELECT a.public_id,a.email,a.created_at,s.expires_at,p.display_name,CAST(IFNULL(p.system_admin,\
            0) AS SIGNED) AS system_admin FROM veriq_accounts a LEFT JOIN veriq_account_profiles p ON \
            p.account_id=a.id AND p.deleted=0 JOIN veriq_sessions s ON s.account_id=a.id WHERE s.token_hash=? \
            AND a.id=?").bind(digest(token)).bind(uid).fetch_one(&mut *db).await?;
    Ok(json!({
        "displayName": a.get::<Option<String>,_>("display_name").unwrap_or_else(||a.get("email")),
        "systemAdmin": a.get::<i64,_>("system_admin")==1,
        "accountId": a.get::<String,_>("public_id"),
        "email": a.get::<String,_>("email"),
        "createdAt": timestamp(a.get("created_at")),
        "expiresAt": timestamp(a.get("expires_at")),
        "workspaces": workspaces(db,uid,scope,Directory{size:Some(100),..Default::default()}).await?["items"]
    }))
}
/// Capabilities for a single account and workspace at the current read. Persist resource identities or
/// revisions across requests, and obtain a new access value when acting on them.
/// Permission flags are independent. Viewing database evidence, querying its source and downloading an
/// artifact each require a separate decision. A role label alone cannot replace the effective policy.
#[derive(Default)]
pub(super) struct Access {
    pub uid: i64,
    pub w: i64,
    pub owner: bool,
    pub execute: bool,
    pub members: bool,
    pub environment: bool,
    pub publish: bool,
    pub workspace: bool,
    pub archived: bool,
    pub archived_environment: bool,
    pub audit: bool,
    pub security_audit: bool,
    pub database_view: bool,
    pub database_query: bool,
    pub download: bool,

    pub edit: bool,
}
/// Require current membership for an interactive request. Background processors that need to persist a
/// reason for stopping must distinguish absence from query failure through `membership`.
pub(super) async fn access(db: &mut Db, uid: i64, wid: &str) -> Result<Access> {
    membership(db, uid, wid).await?.ok_or(FORBIDDEN)
}

/// A missing membership is an authorization decision. A failed read leaves the decision unknown and retryable.
pub(super) async fn membership(db: &mut Db, uid: i64, wid: &str) -> Result<Option<Access>> {
    let Some(m)=query("SELECT w.id,m.role,m.permissions,m.archived,IF(m.archived=1 AND IFNULL((SELECT \
            JSON_CONTAINS(JSON_EXTRACT(p.roles,CONCAT('$.',m.role)),JSON_QUOTE('manage_environment')) FROM \
            veriq_workspace_role_policies p WHERE p.workspace_id=m.workspace_id AND p.deleted=0),m.role IN \
            ('OWNER','ADMIN')),1,0) AS archived_environment FROM veriq_workspaces w JOIN \
            veriq_effective_memberships m ON w.id=m.workspace_id WHERE w.public_id=? AND m.account_id=? AND \
            m.deleted=0 AND w.deleted=0 FOR SHARE")
        .bind(wid).bind(uid).fetch_optional(db).await? else { return Ok(None) };
    // Grant only explicitly listed capabilities. A malformed or missing permission array must not
    // activate role defaults at this layer. The archived environment exception is computed separately
    // by the query.
    let rights: Value = m.try_get("permissions")?;
    let has = |name: &str| {
        rights
            .as_array()
            .is_some_and(|values| values.iter().any(|v| v == name))
    };
    Ok(Some(Access {
        uid,
        w: m.get("id"),
        // Ownership-sensitive operations need both the owner role and permission to maintain role
        // policy. Delegating the permission alone must not confer ownership.
        owner: m.get::<&str, _>("role") == "OWNER" && has("manage_role_policy"),
        members: has("manage_members"),
        environment: has("manage_environment"),
        publish: has("publish"),
        workspace: has("manage_workspace"),
        archived: m.get::<i64, _>("archived") == 1,
        archived_environment: m.get::<i64, _>("archived_environment") == 1,
        execute: has("execute"),
        edit: has("edit"),
        audit: has("read_audit"),
        security_audit: has("read_security_audit"),
        database_view: has("view_database_evidence"),
        database_query: has("query_database_evidence"),
        download: has("download"),
    }))
}
/// Constrain an attempt-addressed report to the workspace of a scoped credential. A successful scope
/// comparison still leaves ordinary report and artifact authorization to the caller.
pub(super) async fn report_scope(db: &mut Db, r: &Request<'_>, attempt: &str) -> Result<()> {
    if let Some(wid) = r.scope() {
        let allowed = query(
            "SELECT a.id FROM veriq_attempts a JOIN veriq_workspaces w ON a.workspace_id=w.id
           WHERE a.public_id=? AND w.public_id=? AND w.deleted=0 FOR SHARE",
        )
        .bind(attempt)
        .bind(wid)
        .fetch_optional(db)
        .await?;
        checked(allowed.is_some(), FORBIDDEN)?;
    }
    Ok(())
}
mod authorized;
pub(super) use authorized::authorized;

/// Redeem a browser-approved desktop grant for a separate bearer session. Verify the challenge against
/// the supplied verifier and require the authorizing session to remain live while locking the grant.
pub(super) async fn exchange(r: &Request<'_>) -> Result<Response> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Exchange {
        verifier: String,
        code: String,
    }
    let c: Exchange = parse(r.body)?;
    checked(
        !r.headers.contains_key("origin")
            && c.verifier.len() == 64
            && c.verifier.bytes().all(|b| b.is_ascii_hexdigit()),
        INVALID,
    )?;
    let mut tx = r.app.pool.begin().await?;
    let v=query("SELECT g.id,g.account_id FROM veriq_desktop_grants g JOIN veriq_sessions s ON \
            s.id=g.session_id JOIN veriq_accounts a ON a.id=g.account_id WHERE g.code_hash=? AND g.challenge=? \
            AND g.deleted=0 AND s.deleted=0 AND a.deleted=0 AND g.expires_at>UTC_TIMESTAMP(6) AND \
            s.expires_at>UTC_TIMESTAMP(6) FOR UPDATE")
        .bind(digest(c
                .code))
        .bind(URL_SAFE_NO_PAD
                .encode(digest(c
                .verifier)))
        .fetch_optional(&mut *tx).await?
        .ok_or(FORBIDDEN)?;
    // Consume and issue in one transaction. Two concurrent exchanges must never both issue a session. A
    // response lost after commit requires a new grant because the server stores only the token digest.
    query("UPDATE veriq_desktop_grants SET deleted=1 WHERE id=?")
        .bind(v.get::<i64, _>("id"))
        .execute(&mut *tx)
        .await?;
    let token = secret();
    query("INSERT INTO veriq_sessions(account_id,token_hash,expires_at) VALUES(?,?,UTC_TIMESTAMP(6)+INTERVAL 12 \
            HOUR)").bind(v.get::<i64,_>("account_id")).bind(digest(&token)).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(response(json!({"token":token})))
}
