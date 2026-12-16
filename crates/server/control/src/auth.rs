use super::*;
use argon2::{Argon2, PasswordHash, PasswordVerifier};
use axum::http::header::SET_COOKIE;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Login {
    email: String,
    password: String,
}
pub(super) async fn login(r: &Request<'_>) -> Result<Response> {
    let Login { email, password } = parse(r.body)?;
    checked(
        email.contains('@') && email.len() <= 255 && (1..=512).contains(&password.len()),
        INVALID,
    )?;
    let row = query("SELECT id,password_hash FROM accounts WHERE email=? AND deleted=0")
        .bind(email.trim().to_lowercase())
        .fetch_optional(&r.app.pool)
        .await?
        .ok_or(UNAUTH)?;
    let hash: String = row.get("password_hash");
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
    let inserted=query("INSERT INTO sessions(account_id,token_hash,csrf_hash,expires_at) SELECT id,?,?,UTC_TIMESTAMP(6)+INTERVAL 12 HOUR FROM accounts WHERE deleted=0 AND id=? AND password_hash=? AND NOT EXISTS (SELECT 1 FROM account_security sec WHERE sec.account_id=accounts.id AND sec.disabled=1)")
 .bind(digest(&token)).bind(web.then(||digest(&csrf))).bind(uid).bind(row.get::<String,_>("password_hash")).execute(&mut *tx).await?;
    checked(inserted.rows_affected() == 1, UNAUTH)?;
    if let Some((family, version, platform)) =
        header(r.headers, "user-agent").and_then(account::session_device)
    {
        query("INSERT INTO session_devices(session_id,browser,version,platform,created_by,updated_by) VALUES(?,?,?,?,?,?)")
            .bind(inserted.last_insert_id()).bind(family).bind(version).bind(platform).bind(uid).bind(uid)
            .execute(&mut *tx).await?;
    }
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
pub(super) async fn actor(db: &mut Db, r: &Request<'_>) -> Result<i64> {
    let bearer = r.headers.contains_key("authorization");
    let token = if bearer { r.bearer()? } else { cookie(r)? };
    let bound = if let Some(employee) = &r.employee {
        Some(employee.bind(db).await?)
    } else {
        None
    };
    let lock = if r.method == "PATCH" {
        "FOR UPDATE"
    } else {
        "FOR SHARE"
    };
    let session=query(&format!("SELECT account_id,csrf_hash FROM sessions s JOIN accounts a ON s.account_id=a.id WHERE s.token_hash=? AND s.expires_at>UTC_TIMESTAMP(6) AND s.deleted=0 AND a.deleted=0 AND NOT EXISTS(SELECT 1 FROM account_security sec WHERE sec.account_id=a.id AND sec.disabled=1 FOR SHARE) {lock}")).bind(digest(token)).fetch_optional(db).await?.ok_or(UNAUTH)?;
    checked(
        bound.is_none_or(|uid| uid == session.get::<i64, _>("account_id")),
        UNAUTH,
    )?;
    let csrf: Option<Vec<u8>> = session.get("csrf_hash");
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
    let filter=" FROM effective_memberships m JOIN workspaces w ON w.id=m.workspace_id
        LEFT JOIN workspace_keys k ON k.workspace_id=w.id
        WHERE m.account_id=? AND m.deleted=0 AND w.deleted=0 AND (? IS NULL OR w.public_id=?)
        AND (? IS NULL OR w.public_id<>?) AND (?='' OR FIND_IN_SET(m.role,?)>0)
        AND (LOCATE(LOWER(?),LOWER(w.name))>0 OR LOCATE(LOWER(?),LOWER(COALESCE(k.workspace_key,w.public_id)))>0)";
    let rows=query(&format!("SELECT w.public_id,w.name,m.role,m.permissions,m.archived,IF(m.archived=1 AND IFNULL((SELECT JSON_CONTAINS(JSON_EXTRACT(p.roles,CONCAT('$.',m.role)),JSON_QUOTE('manage_environment')) FROM workspace_role_policies p WHERE p.workspace_id=m.workspace_id AND p.deleted=0),m.role IN ('OWNER','ADMIN')),1,0) AS archived_environment,w.created_at,COALESCE(k.workspace_key,w.public_id) AS directory_key,
        IFNULL((SELECT MAX(c.revision) FROM workspace_changes c WHERE c.workspace_id=w.id),1) AS revision
        {filter} ORDER BY w.id LIMIT ? OFFSET ?"))
        .bind(uid).bind(scope).bind(scope).bind(&exclude).bind(&exclude).bind(&role).bind(&role).bind(q).bind(q).bind(size).bind((page-1)*size).fetch_all(&mut *db).await?;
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
fn workspace(row: &MySqlRow) -> Value {
    json!({"workspaceId":row.get::<String,_>("public_id"),"archived":row.get::<i64,_>("archived")==1,"archivedEnvironment":row.get::<i64,_>("archived_environment")==1,"key":row.get::<String,_>("directory_key"),"createdAt":timestamp(row.get("created_at")),"name":row.get::<String,_>("name"),"role":row.get::<String,_>("role"),"permissions":row.get::<Value,_>("permissions"),"revision":row.get::<i64,_>("revision")})
}
async fn me(db: &mut Db, uid: i64, token: &str, scope: Option<&str>) -> Result<Value> {
    let a=query("SELECT a.public_id,a.email,a.created_at,s.expires_at,p.display_name,CAST(IFNULL(p.system_admin,0) AS SIGNED) AS system_admin FROM accounts a LEFT JOIN account_profiles p ON p.account_id=a.id AND p.deleted=0 JOIN sessions s ON s.account_id=a.id WHERE s.token_hash=? AND a.id=?").bind(digest(token)).bind(uid).fetch_one(&mut *db).await?;
    Ok(
        json!({"displayName":a.get::<Option<String>,_>("display_name").unwrap_or_else(||a.get("email")),"systemAdmin":a.get::<i64,_>("system_admin")==1,"accountId":a.get::<String,_>("public_id"),"email":a.get::<String,_>("email"),"createdAt":timestamp(a.get("created_at")),"expiresAt":timestamp(a.get("expires_at")),"workspaces":workspaces(db,uid,scope,Directory{size:Some(100),..Default::default()}).await?["items"]}),
    )
}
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
pub(super) async fn access(db: &mut Db, uid: i64, wid: &str) -> Result<Access> {
    let m=query("SELECT w.id,m.role,m.permissions,m.archived,IF(m.archived=1 AND IFNULL((SELECT JSON_CONTAINS(JSON_EXTRACT(p.roles,CONCAT('$.',m.role)),JSON_QUOTE('manage_environment')) FROM workspace_role_policies p WHERE p.workspace_id=m.workspace_id AND p.deleted=0),m.role IN ('OWNER','ADMIN')),1,0) AS archived_environment FROM workspaces w JOIN effective_memberships m ON w.id=m.workspace_id WHERE w.public_id=? AND m.account_id=? AND m.deleted=0 AND w.deleted=0 FOR SHARE").bind(wid).bind(uid).fetch_optional(db).await?.ok_or(FORBIDDEN)?;
    let rights: Value = m.try_get("permissions")?;
    let has = |name: &str| {
        rights
            .as_array()
            .is_some_and(|values| values.iter().any(|v| v == name))
    };
    Ok(Access {
        uid,
        w: m.get("id"),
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
    })
}
pub(super) async fn report_scope(db: &mut Db, r: &Request<'_>, attempt: &str) -> Result<()> {
    if let Some(wid) = r.scope() {
        let allowed = query(
            "SELECT a.id FROM attempts a JOIN workspaces w ON a.workspace_id=w.id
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
pub(super) async fn authorized(r: &Request<'_>, p: &[&str]) -> Result<Response> {
    let mut tx = r.app.pool.begin().await?;
    if let Some(token) = header(r.headers, "authorization")
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|s| s.starts_with("vq_plan_"))
    {
        let response = plan_tokens::authorize(&mut tx, r, p, token).await?;
        tx.commit().await?;
        return Ok(response);
    }
    if let Some(token) = header(r.headers, "authorization")
        .and_then(|h| h.strip_prefix("Bearer "))
        .filter(|t| t.starts_with("vq_ci_"))
    {
        let ["workspaces", wid, rest @ ..] = p else {
            return Err(FORBIDDEN);
        };
        let operation = match (r.method, rest) {
            ("POST", ["runs"]) => "trigger",
            ("GET", ["runs", _] | ["runs", _, "ci-report" | "junit"]) => "poll",
            ("POST", ["attempts", _, "cancel"]) => "cancel",
            _ => return Err(FORBIDDEN),
        };
        let uid = veriq_identity::service(&mut tx, digest(token), wid, operation).await?;
        let grant = access(&mut tx, uid, wid).await?;
        checked(!grant.archived || r.method == "GET", FORBIDDEN)?;
        match rest {
            ["runs", rid, ..] => {
                checked(query("SELECT id FROM runs WHERE workspace_id=? AND public_id=? AND created_by=? FOR SHARE").bind(grant.w).bind(rid).bind(uid).fetch_optional(&mut *tx).await?.is_some(),FORBIDDEN)?;
            }
            ["attempts", aid, "cancel"] => {
                checked(query("SELECT j.id FROM jobs j JOIN attempts a ON a.job_id=j.id WHERE j.workspace_id=? AND a.public_id=? AND j.created_by=? FOR UPDATE").bind(grant.w).bind(aid).bind(uid).fetch_optional(&mut *tx).await?.is_some(),FORBIDDEN)?;
            }
            _ => {}
        }
        let result = if let ["runs", rid, format @ ("ci-report" | "junit")] = rest {
            reports::ci(&mut tx, r, grant.w, rid, format).await?
        } else {
            jobs::workspace(&mut tx, r, &grant, rest).await?
        };
        tx.commit().await?;
        return Ok(result);
    }
    let uid = actor(&mut tx, r).await?;
    let token = r.bearer().or_else(|_| cookie(r))?;
    let res = match (r.method, p) {
        ("GET" | "POST", ["notifications", rest @ ..]) => {
            notifications::handle(&mut tx, r, uid, rest).await?
        }
        ("GET", ["admin", "audit"] | ["admin", "audit", "options"]) => {
            audit_read::read(&mut tx, r, uid, None, p.len() == 3).await?
        }
        ("GET", ["workspaces", wid, "audit"] | ["workspaces", wid, "audit", "options"]) => {
            audit_read::read(&mut tx, r, uid, Some(wid), p.len() == 4).await?
        }
        ("POST", ["audit", source @ ("ui-events" | "desktop-events")]) => {
            client_audit::ingest(&mut tx, r, uid, *source == "desktop-events").await?
        }
        (_, ["account", "skills", tail @ ..]) => {
            tx.commit().await?;
            return skills::account(r, uid, tail).await;
        }
        ("GET", ["account", "sessions"]) => account::list(&mut tx, r, uid, token).await?,
        ("POST" | "DELETE", ["account", "sessions" | "password", ..]) => {
            tx.commit().await?;
            return account::change(r, uid, token, &p[1..]).await;
        }
        ("POST", ["desktop", "authorize"]) => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Challenge {
                challenge: String,
            }
            checked(
                !r.headers.contains_key("authorization") && r.headers.contains_key("origin"),
                FORBIDDEN,
            )?;
            let code = secret();
            let c: Challenge = parse(r.body)?;
            checked(
                c.challenge.len() == 43
                    && c.challenge
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
                INVALID,
            )?;
            query("INSERT INTO desktop_grants(account_id,challenge,code_hash,expires_at,session_id) SELECT account_id,?,?,UTC_TIMESTAMP(6)+INTERVAL 60 SECOND,id FROM sessions WHERE token_hash=? AND account_id=?").bind(c.challenge).bind(digest(&code)).bind(digest(token)).bind(uid).execute(&mut *tx).await?;
            response(json!({"code":code}))
        }
        ("GET" | "PATCH", ["account", "preferences"]) => {
            preferences::handle(&mut tx, uid, r).await?
        }
        ("PATCH", ["account", "profile"]) => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Profile {
                display_name: String,
            }
            let input: Profile = parse(r.body)?;
            let name = input.display_name.trim();
            checked(
                !name.is_empty()
                    && name.chars().count() <= 160
                    && !name.chars().any(char::is_control),
                INVALID,
            )?;
            query("INSERT INTO account_profiles(account_id,display_name,created_by,updated_by) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE display_name=?,updated_by=?")
                .bind(uid).bind(name).bind(uid).bind(uid).bind(name).bind(uid).execute(&mut *tx).await?;
            response(me(&mut tx, uid, token, r.scope()).await?)
        }
        ("GET", ["me"]) => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields, rename_all = "camelCase")]
            struct IdentityQuery {
                workspace_id: Option<Uuid>,
            }
            let query: IdentityQuery = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
            let target = query.workspace_id.map(|id| id.to_string());
            if let (Some(bound), Some(id)) = (r.scope(), target.as_deref()) {
                checked(bound == id, FORBIDDEN)?;
            }
            // A missing grant yields an empty membership list without hiding the signed-in identity.
            response(me(&mut tx, uid, token, target.as_deref().or(r.scope())).await?)
        }
        ("POST", ["logout"]) => {
            let _: Empty = parse(r.body)?;
            query("UPDATE sessions SET deleted=1 WHERE token_hash=?")
                .bind(digest(token))
                .execute(&mut *tx)
                .await?;
            response(json!({}))
        }
        ("POST", ["workspaces"]) => organization::change(&mut tx, r, uid, None).await?,
        ("DELETE", ["workspaces", wid]) => organization::archive(&mut tx, r, uid, wid).await?,
        ("PATCH", ["workspaces", wid]) => organization::change(&mut tx, r, uid, Some(wid)).await?,
        ("GET", ["workspaces"]) => {
            let filter: Directory = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
            response(workspaces(&mut tx, uid, r.scope(), filter).await?)
        }
        ("GET", ["reports", attempt]) => {
            report_scope(&mut tx, r, attempt).await?;
            jobs::report(&mut tx, uid, attempt, r.query).await?
        }
        ("GET", ["", "metrics"]) if r.scope().is_none() => {
            r.bearer()?;
            maintenance::metrics(
                &mut tx,
                uid,
                r.app.pools.as_deref().ok_or(BUSY)?,
                r.app.exporter.as_ref(),
            )
            .await?
        }
        (_, ["workspaces", wid, rest @ ..]) => {
            // Serialize changes before reading either membership. In particular two
            // owners may not simultaneously retire each other's grant.
            if matches!(
                (r.method, rest),
                ("PUT" | "DELETE", ["members", _])
                    | ("PUT", ["role-policy"])
                    | (
                        "POST",
                        ["identity", "invite" | "update-member" | "remove-member"]
                    )
            ) {
                query("SELECT id FROM workspaces WHERE public_id=? AND deleted=0 FOR UPDATE")
                    .bind(wid)
                    .fetch_optional(&mut *tx)
                    .await?
                    .ok_or(FORBIDDEN)?;
            }
            let mut a = access(&mut tx, uid, wid).await?;
            checked(
                !a.archived || r.method == "GET",
                Fault(409, "WORKSPACE_ARCHIVED"),
            )?;
            match (r.method,rest){
 ("GET"|"PUT",["devices",did,"browser"])=>device_access::browser(&mut tx,r,&a,did).await?,
 ("GET"|"POST",["runs",run,action @ ("document"|"archive")])=>reports::document::handle(&mut tx,r,&a,run,action).await?,
 ("GET"|"PUT",["agent","profile"])=>skills::profile(&mut tx,r,&a,wid).await?,
 (_,["skills",tail @ ..])=>{tx.commit().await?;return skills::workspace(r,&a,wid,tail).await},
 ("POST", ["requirement-documents"])=>{
    checked(a.edit,FORBIDDEN)?;
    checked(r.query.is_empty(),INVALID)?;
    tx.commit().await?;
    return documents::import(r,wid,&a).await
 },
 ("GET"|"DELETE",["table-queries",id])=>tables::read(&mut tx,r,&a,id).await?,
 ("POST"|"PUT",["table-queries",tail @ ..])=>{
    checked(r.query.is_empty(),INVALID)?;
    tx.commit().await?;
    return tables::write(r,&a,wid,tail).await
 },
 ("POST",["resources",rid,"http-preview"]) if r.query.is_empty()=>{
    checked(a.edit,FORBIDDEN)?;
    tx.commit().await?;
    return resources::http_preview::run(r,&a,wid,rid).await
 },
 ("GET",["resources","dataset-copies"])=>resources::copies::catalog(&mut tx,r,&a).await?,
 ("POST",["resources","dataset-copies"])=>{
    checked(a.edit&&r.scope().is_none(),FORBIDDEN)?;
    tx.commit().await?;
    return resources::copies::copy(r,&a,wid).await
 },
 ("GET"|"PUT",["quality","evidence-policy"])=>{
    evidence::policy::handle(&mut tx,r,&a,wid).await?
 },
 (_,["quality","evidence-connections",tail @ ..])=>{
    tx.commit().await?;
    return evidence::connections::handle(r,&a,wid,tail).await
 },
 ("GET",["runs",run,"system-logs"])=>{
    checked(r.scope().is_none(),FORBIDDEN)?;
    evidence::logs::list(&mut tx,&a,run,r.query).await?
 },
 ("POST",["runs",run,"system-logs","collect"])=>{
    checked(r.scope().is_none() && a.execute && a.download,FORBIDDEN)?;
    checked(r.query.is_empty() && parse::<Value>(r.body)?==json!({}),INVALID)?;
    let targets=evidence::logs::targets(&mut tx,&a,run).await?;
    tx.commit().await?;
    return evidence::logs::refresh(r,&a,wid,run,targets).await
 },
 ("GET",["runs",run,"database-evidence"])=>{
    checked(a.database_view,FORBIDDEN)?;
    evidence::observations::list(&mut tx,&a,wid,run,r.query).await?
 },
 ("POST",["runs",run,"database-evidence","verify-v2"])=>{
    checked(a.database_view&&a.database_query,FORBIDDEN)?;
    tx.commit().await?;
    return evidence::observations::verify(r,&a,wid,run).await
 },
 ("GET",["quality","dashboard"])=>dashboard::read(&mut tx,a.w,r.query).await?,
 ("POST",["test-defects"])=>{
    checked(a.edit,FORBIDDEN)?;
    checked(r.query.is_empty(),INVALID)?;
    tx.commit().await?;
    return defects::create(r,&a,wid).await
 },
 ("GET",["test-defects",id,"repair-context"])=>{
    checked(r.query.is_empty(),INVALID)?;
    tx.commit().await?;
    return evidence::repair_context(r,&a,wid,id).await
 },
 (_,["test-defects",tail @ ..])=>defects::handle(&mut tx,r,&a,tail).await?,
 (_,["manual-tests",tail @ ..])=>manual::handle(&mut tx,r,&a,tail).await?,
 (_,["requirement-documents",tail @ ..])=>documents::handle(&mut tx,r,&a,tail).await?,
 ("GET",["resource-version-options",tail @ ..])=>documents::options(&mut tx,r,&a,tail).await?,
 ("GET",["jobs",cid]) if r.query.is_empty()=> resources::publication::status(&mut tx,&a,wid,cid,false).await?,
 ("GET",["jobs",cid,"validation-receipt"]) if r.query.is_empty()=> resources::publication::status(&mut tx,&a,wid,cid,true).await?,
 ("GET",["resources",rid,"versions",vid,"compiled-source",tail @ ..]) if matches!(tail,[]|["files"])=>{
    tx.commit().await?;
    return resources::sources::get(r,&a,wid,rid,vid,!tail.is_empty()).await
 },
 ("POST",["draft-trials"]) if r.query.is_empty()=>{
    tx.commit().await?;
    return resources::trials::create(r,&a,wid).await
 },
 ("POST",["resources",rid,"publish"]) if r.query.is_empty()=>{
    tx.commit().await?;
    return resources::publication::publish(r,&a,wid,rid).await
 },
 (_, ["resources",tail @ ..])=>{
    if matches!((r.method,tail),("POST",[])|("PUT",[_,"draft"])){
        checked(a.edit || a.environment,FORBIDDEN)?;
        tx.commit().await?;
        return resources::save(r,wid,&a,tail).await
    }
    resources::handle(&mut tx,r,&a,wid,tail).await?
 },
 (_, [route @ ("credentials"|"auth-adapters"),tail @ ..])=>environment_identity::handle(&mut tx,r,&a,wid,route,tail).await?,
 (_,["service-accounts",tail @ ..])=>service_accounts::handle(&mut tx,r,&a,wid,tail).await?,
 ("GET"|"PUT",["role-policy"])=>policy::handle(&mut tx,r,&a,wid).await?,
 ("GET",[])=>response(workspace(&query("SELECT w.public_id,w.name,m.role,m.permissions,m.archived,IF(m.archived=1 AND IFNULL((SELECT JSON_CONTAINS(JSON_EXTRACT(p.roles,CONCAT('$.',m.role)),JSON_QUOTE('manage_environment')) FROM workspace_role_policies p WHERE p.workspace_id=m.workspace_id AND p.deleted=0),m.role IN ('OWNER','ADMIN')),1,0) AS archived_environment,w.created_at,COALESCE((SELECT k.workspace_key FROM workspace_keys k WHERE k.workspace_id=w.id),w.public_id) AS directory_key,IFNULL((SELECT MAX(c.revision) FROM workspace_changes c WHERE c.workspace_id=w.id),1) AS revision FROM effective_memberships m JOIN workspaces w ON w.id=m.workspace_id WHERE w.id=? AND m.account_id=?").bind(a.w).bind(uid).fetch_one(&mut *tx).await?)),
 ("GET",["attempts",aid,"source-evidence"])=>{
    checked(a.download && r.scope().is_none(),FORBIDDEN)?;
    evidence::attempts::list(&mut tx,a.w,aid,r.query).await?
 },
 ("GET",["attempts",aid,action @ ("history"|"artifacts")])=>reports::attempt(&mut tx,a.w,aid,action,r.query).await?,
 ("GET",["runs"])=>reports::read(&mut tx,a.w,&[],r.query).await?,
 ("GET",["runs",rid,format @ ("ci-report"|"junit")])=>reports::ci(&mut tx,r,a.w,rid,format).await?,
 ("GET",["runs",rid,action,tail @ ..])=>{
    let mut route=vec![*rid,*action];
    route.extend_from_slice(tail);
    reports::read(&mut tx,a.w,&route,r.query).await?
 }
 (_,["execution-plans",tail @ ..])=>console_plans::handle(&mut tx,r,&a,wid,tail).await?,
 ("POST",["runs",rid,"cancel"])=>console_plans::cancel(&mut tx,r,&a,rid).await?,
 ("POST",["plans",action])=>{
 checked(a.edit && a.execute,FORBIDDEN)?;
 let result=veriq_plans::dispatch(&mut tx,a.w,uid,action,parse(r.body)?).await.map_err(|e|Fault(e.status,e.code))?;
 audit(&mut tx,a.w,&uid.to_string(),action,wid,r.rid).await?;
 response(result)
 },
 ("POST",["identity",action])=>{
 checked(a.members,FORBIDDEN)?;
 let result=veriq_identity::dispatch(&mut tx,a.w,uid,action,parse(r.body)?).await?;
 audit(&mut tx,a.w,&uid.to_string(),action,wid,r.rid).await?;
 response(result)
 },
 (_,["ai",head @ ("providers"|"generations"|"context"),tail @ ..]) if r.method!="POST" || *head!="providers" || !tail.is_empty() || parse::<Value>(r.body)?!=json!({})=>{
    tx.commit().await?;
    return providers::handle(r,&a,wid,head,tail).await
 },
 (_,["agent",tail @ ..])=>{
    tx.commit().await?;
    return providers::assistant::handle(r,&a,wid,tail).await
 },
 ("GET",["mcp-operations",id]) | ("POST",["mcp-operations",id,"decision"])=>{
    checked(a.edit && r.scope().is_none() && !r.headers.contains_key("authorization"),FORBIDDEN)?;
    checked(r.query.is_empty(),INVALID)?;
    let id=Uuid::parse_str(id).map_err(|_|INVALID)?;
    let decision=if r.method=="POST" {
        #[derive(Deserialize)]
        #[serde(rename_all="UPPERCASE")]
        enum Decision { Approve, Reject }
        #[derive(Deserialize)]
        #[serde(rename_all="camelCase",deny_unknown_fields)]
        struct Input { decision:Decision, payload_hash:String }
        let value:Input=parse(r.body)?;
        checked(value.payload_hash.len()==64 && value.payload_hash.bytes().all(|b|b.is_ascii_hexdigit()&&!b.is_ascii_uppercase()),INVALID)?;
        Some((value.payload_hash,matches!(value.decision,Decision::Approve)))
    } else {
        checked(r.body.is_empty(),INVALID)?;
        None
    };
    let data=veriq_intelligence::review_mcp(&mut tx,&digest(token),a.w,uid,id,decision)
        .await.map_err(|e|Fault(e.status,e.code))?;
    response(json!({"requestId":r.rid,"data":data}))
 },
 ("POST",["ai",action])=>{
 let value=parse(r.body)?;
 tx.commit().await?;
 let result=veriq_intelligence::dispatch(&r.app.pool,digest(token),a.w,uid,action,value).await.map_err(|e|Fault(e.status,e.code))?;
 if *action=="events" && header(r.headers,"accept")==Some("text/event-stream"){
 let mut encoded=String::new();
 for item in result["items"].as_array().ok_or(BUSY)?{encoded.push_str(&format!("id: {}\ndata: {}\n\n",item["cursor"],veriq_crypto::canonical_json(item.clone())));}
 encoded.push_str(&format!("event: status\ndata: {}\n\n",result["status"]));
 return Ok(([("content-type","text/event-stream")],encoded).into_response())
 }
 return Ok(response(result))
 },
 ("POST",["assets",action @ ("check-evidence"|"capture-evidence")])=>{
 tx.commit().await?;
 return evidence::handle(r,wid,&a,action).await
 },
 ("POST",["assets",action])=>{
 let write=!action.starts_with("get-")&&!action.starts_with("list-");
 let allowed=|grant:&Access|match *action{
    "get-source"|"get-attachment"=>grant.download,
    "rotate-credential"=>grant.environment && grant.edit,
    "record-step"|"complete-manual"=>grant.execute,
    _=>!write||grant.edit,
 };
 checked(allowed(&a),FORBIDDEN)?;
 tx.commit().await?;
 let input=veriq_assets::prepare(a.w,action,parse(r.body)?).await?;
 r.recheck().await?;
 tx=r.app.pool.begin().await?;
 checked(actor(&mut tx,r).await?==uid,FORBIDDEN)?;
 let original=a.w;
 a=access(&mut tx,uid,wid).await?;
 checked(a.w==original&&allowed(&a),FORBIDDEN)?;
 let output=veriq_assets::dispatch(&mut tx,a.w,a.uid,action,input).await?;
 if write{audit(&mut tx,a.w,&uid.to_string(),action,wid,r.rid).await?;}
 response(output)
 },
 ("PUT"|"DELETE",["members",target])=>{
    checked(a.members && r.query.is_empty(),FORBIDDEN)?;
    let data=veriq_identity::change_membership(&mut tx,a.w,uid,Uuid::parse_str(target).map_err(|_|INVALID)?,r.method=="DELETE",parse(r.body)?).await?;
    audit(&mut tx,a.w,&uid.to_string(),if r.method=="DELETE"{"member.remove"}else{"member.change"},target,r.rid).await?;
    response(data)
 },
 ("GET",["members"])=>device_access::members(&mut tx,r,&a).await?,
 (_,["offline-packages",path @ ..])=>offline::handle(&mut tx,r,&a,wid,path).await?,
 (_,["devices",path @ ..])=>devices(&mut tx,r,&a,path).await?,
 _=>jobs::workspace(&mut tx,r,&a,rest).await?
 }
        }
        _ => return Err(MISSING),
    };
    tx.commit().await?;
    if r.method == "GET" && matches!(p, ["me"] | ["account", "sessions"]) {
        // Best-effort session activity, never extend the grant lifetime.
        let _ = query(
            "UPDATE sessions SET updated_at=UTC_TIMESTAMP(6) WHERE token_hash=? AND deleted=0
            AND updated_at<UTC_TIMESTAMP(6)-INTERVAL 1 MINUTE",
        )
        .bind(digest(token))
        .execute(&r.app.pool)
        .await;
    }
    Ok(res)
}
async fn devices(db: &mut Db, r: &Request<'_>, a: &Access, p: &[&str]) -> Result<Response> {
    let w = a.w;
    if matches!(
        (r.method, p),
        ("GET", [] | [_]) | ("PUT", [_, "grants" | "trust" | "credential-delivery"])
    ) {
        return device_access::handle(db, r, a, p).await;
    }
    checked(a.environment, FORBIDDEN)?;
    let actor = a.uid.to_string();
    match (r.method, p) {
        ("POST", []) => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Device {
                #[serde(rename = "engineId")]
                engine_id: Option<String>,
                #[serde(rename = "sharedWithWorkspace", default)]
                shared: bool,
                name: String,
                quota: Option<i32>,
            }
            let Device {
                engine_id,
                name,
                quota,
                shared,
            } = parse(r.body)?;
            let engine = engine_id.as_deref().unwrap_or(ENGINE);
            checked(platform(engine).is_some(), INVALID)?;
            let quota = quota.unwrap_or(1);
            checked(
                !name.trim().is_empty() && name.len() <= 200 && (1..=8).contains(&quota),
                INVALID,
            )?;
            // The entire opaque grant is hashed. Bind redemption to the
            // issuer's membership revision without retaining the plaintext.
            let revision:i64=query_scalar("SELECT revision FROM memberships WHERE workspace_id=? AND account_id=? AND deleted=0 FOR SHARE")
                .bind(w).bind(a.uid).fetch_optional(&mut *db).await?.ok_or(FORBIDDEN)?;
            let grant = format!("{revision:016x}{}", &secret()[16..]);
            let did = id();
            let runtime=query("INSERT INTO runtimes(workspace_id,name,public_id,token_hash,quota,engine,created_by) VALUES(?,?,?,?,?,?,?)").bind(w).bind(name).bind(&did).bind(digest(&grant)).bind(quota).bind(engine).bind(a.uid).execute(&mut *db).await?;
            query("INSERT INTO device_permissions(workspace_id,runtime_id,owner_id,workspace_access,member_ids,created_by) VALUES(?,?,?,?,JSON_ARRAY(),?)")
              .bind(w).bind(runtime.last_insert_id()).bind(a.uid).bind(shared).bind(a.uid).execute(&mut *db).await?;
            audit(db, w, &actor, "device.create", &did, r.rid).await?;
            Ok(response(json!({"runtimeId":did,"enrollmentToken":grant})))
        }
        ("GET" | "PUT", [did, "quota"]) => {
            let row=query("SELECT id,quota,revision FROM runtimes WHERE workspace_id=? AND public_id=? AND deleted=0 FOR UPDATE").bind(w).bind(did).fetch_one(&mut *db).await?;
            let revision: i64 = row.get("revision");
            if r.method == "GET" {
                return Ok(response(
                    json!({"quota":row.get::<i32,_>("quota"),"revision":revision}),
                ));
            }
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields, rename_all = "camelCase")]
            struct Quota {
                quota: i32,
                expected_revision: i64,
            }
            let q: Quota = parse(r.body)?;
            checked((1..=8).contains(&q.quota), INVALID)?;
            checked(q.expected_revision == revision, CONFLICT)?;
            query("UPDATE runtimes SET quota=?,revision=revision+1,updated_by=? WHERE id=?")
                .bind(q.quota)
                .bind(a.uid)
                .bind(row.get::<i64, _>("id"))
                .execute(&mut *db)
                .await?;
            query("UPDATE capacity_pools SET ceiling=? WHERE pool_key=?")
                .bind(q.quota)
                .bind(format!("2:{did}"))
                .execute(&mut *db)
                .await?;
            audit(db, w, &actor, "device.quota", did, r.rid).await?;
            Ok(response(json!({"quota":q.quota,"revision":revision+1})))
        }
        ("POST", [did, "revoke"]) => {
            let _: Empty = parse(r.body)?;
            let n=query("UPDATE runtimes SET deleted=1,epoch=epoch+1 WHERE workspace_id=? AND public_id=? AND deleted=0").bind(w).bind(did).execute(&mut *db).await?;
            checked(n.rows_affected() == 1, MISSING)?;
            audit(db, w, &actor, "device.revoke", did, r.rid).await?;
            Ok(response(json!({})))
        }
        _ => Err(MISSING),
    }
}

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
    let v=query("SELECT g.id,g.account_id FROM desktop_grants g JOIN sessions s ON s.id=g.session_id JOIN accounts a ON a.id=g.account_id WHERE g.code_hash=? AND g.challenge=? AND g.deleted=0 AND s.deleted=0 AND a.deleted=0 AND g.expires_at>UTC_TIMESTAMP(6) AND s.expires_at>UTC_TIMESTAMP(6) FOR UPDATE").bind(digest(c.code)).bind(URL_SAFE_NO_PAD.encode(digest(c.verifier))).fetch_optional(&mut *tx).await?.ok_or(FORBIDDEN)?;
    query("UPDATE desktop_grants SET deleted=1 WHERE id=?")
        .bind(v.get::<i64, _>("id"))
        .execute(&mut *tx)
        .await?;
    let token = secret();
    query("INSERT INTO sessions(account_id,token_hash,expires_at) VALUES(?,?,UTC_TIMESTAMP(6)+INTERVAL 12 HOUR)").bind(v.get::<i64,_>("account_id")).bind(digest(&token)).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(response(json!({"token":token})))
}
