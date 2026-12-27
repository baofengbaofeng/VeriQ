//! User-owned immutable packages with independent per-workspace grants.
use super::*;
use auth::Access;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::BTreeSet;
mod execution;
mod import;
mod package;
mod sandbox;
#[cfg(test)]
mod tests;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Upload {
    code: String,
    name: String,
    description: String,
    format: String,
    content: String,
    revision: i64,
}
fn bucket(store: &storage::Store) -> bool {
    !matches!(store, storage::Store::Local(_))
}
fn object(version: &str) -> String {
    format!("veriq/skills/{version}/package")
}
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Page {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    manage: bool,
    all: Option<bool>,
    kinds: String,
    sort: String,
    workspace: Option<Uuid>,
}

const JOIN: &str = " FROM veriq_skills s JOIN veriq_skill_versions v ON v.skill_id=s.id LEFT JOIN \
        veriq_workspace_skills g ON g.version_id=v.id AND g.workspace_id=? ";
const VISIBLE: &str = "s.deleted=0 AND s.enabled=1 AND (s.created_by=? OR g.shared=1) AND COALESCE(g.enabled,\
        1)=1 AND (v.scripted=0 OR (g.approved=1 AND (g.shared=1 OR g.review_requested=1)))";
async fn list(db: &mut Db, r: &Request<'_>, uid: i64, access: Option<&Access>) -> Result<Response> {
    let p: Page = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    checked(p.q.chars().count() <= 200 && r.body.is_empty(), INVALID)?;
    let all = p.all.unwrap_or(false);
    checked(p.all.is_none() || access.is_some(), INVALID)?;
    checked(!all || (p.page.is_none() && p.size.is_none()), INVALID)?;
    let (page, size) = collection::pagination(p.page, p.size.or(Some(25)), &p.q)?;
    collection::selection(&p.kinds, &["script", "document"])?;
    let kind = match p.kinds.as_str() {
        "script" => " AND v.scripted=1",
        "document" => " AND v.scripted=0",
        _ => "",
    };
    let order = collection::order(
        &p.sort,
        &[
            ("createdAt", "v.created_at"),
            ("revision", "v.revision"),
            ("kind", "v.scripted"),
        ],
        "v.created_at DESC,v.id DESC",
    )?;
    let w = match (access, p.workspace) {
        (None, Some(wid)) => auth::access(db, uid, &wid.to_string()).await?.w,
        (Some(a), None) => a.w,
        (None, None) => 0,
        _ => return Err(INVALID),
    };
    let allowed = if p.manage {
        checked(access.is_some_and(|a| a.workspace), FORBIDDEN)?;
        "s.deleted=0 AND (s.created_by=? OR (s.enabled=1 AND (g.shared=1 OR g.review_requested=1)))"
    } else if access.is_none() {
        "s.deleted=0 AND s.created_by=?"
    } else {
        VISIBLE
    };
    let scope = format!(
        "{JOIN} WHERE {allowed}{kind} AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',s.code,v.name,v.description)))>0"
    );
    let total: Option<i64> = if all {
        None
    } else {
        Some(
            query_scalar(&format!("SELECT COUNT(*) {scope}"))
                .bind(w)
                .bind(uid)
                .bind(p.q.trim())
                .fetch_one(&mut *db)
                .await?,
        )
    };
    // Only the owner may learn about other private revisions. Scope the
    // latest check to the full skill, independent of search and pagination.
    let eligibility = if access.is_none() {
        ",CAST(NOT EXISTS(SELECT 1 FROM veriq_skill_versions newer
            WHERE newer.skill_id=v.skill_id AND newer.revision>v.revision) AS SIGNED) AS latest"
    } else if p.manage {
        ",IF(g.shared=1 OR g.review_requested=1,g.id,NULL) AS grant_id"
    } else {
        ""
    };
    let limit = if all { "" } else { " LIMIT ? OFFSET ?" };
    let sql = format!(
        "SELECT s.public_id AS skill,s.code,s.enabled,s.created_by,
        v.public_id,v.revision,v.name,v.description,v.scripted,v.created_at,
        g.enabled as permitted,g.shared,IF(g.shared=1 OR g.review_requested=1,g.approved,NULL) as approved,\
                g.review_requested,
        (SELECT COUNT(*) FROM veriq_skill_executions x WHERE x.version_id=v.id
            AND (x.created_by=? OR x.workspace_id=?)) AS uses_count {eligibility}
        {scope} ORDER BY {order}{limit}"
    );
    let mut statement = query(&sql)
        .bind(uid)
        .bind(w)
        .bind(w)
        .bind(uid)
        .bind(p.q.trim());
    if !all {
        statement = statement.bind(size).bind((page - 1) * size);
    }
    let rows = statement.fetch_all(db).await?;
    let (size, total) = match total {
        Some(total) => (size, total),
        None => ((rows.len() as i64).max(1), rows.len() as i64),
    };
    let items=rows.into_iter().map(|x| {
        let mut item=json!({
            "skillId":x.get::<String,_>("skill"),"versionId":x.get::<String,_>("public_id"),
            "code":x.get::<String,_>("code"),"name":x.get::<String,_>("name"),
            "description":x.get::<String,_>("description"),"revision":x.get::<i64,_>("revision"),
            "mine":x.get::<i64,_>("created_by")==uid,"enabled":x.get::<i8,_>("enabled")==1,
            "scripted":x.get::<i8,_>("scripted")==1,"shared":x.get::<Option<i8>,_>("shared")==Some(1),
            "approved":x.get::<Option<i8>,_>("approved")==Some(1),
            "permitted":x.get::<Option<i8>,_>("permitted")!=Some(0),
            "createdAt":timestamp(x.get("created_at")),"uses":x.get::<i64,_>("uses_count")
        });
        if access.is_none() {
            item["reviewRequested"]=json!(x.get::<Option<i8>,_>("review_requested")==Some(1));
            item["isLatest"]=json!(x.get::<i64,_>("latest")==1);
        } else if p.manage {
            item["hasGrant"]=json!(x.get::<Option<i64>,_>("grant_id").is_some());
        }
        item
    }).collect();
    Ok(response(collection::envelope(items, page, size, total)))
}
async fn owner(db: &mut Db, user: i64, code: &str, revision: i64) -> Result<Option<i64>> {
    let row = query("SELECT id,deleted FROM veriq_skills WHERE created_by=? AND code=? FOR UPDATE")
        .bind(user)
        .bind(code)
        .fetch_optional(&mut *db)
        .await?;
    let Some(row) = row else {
        checked(revision == 0, CONFLICT)?;
        return Ok(None);
    };
    let key: i64 = row.get("id");
    let prev: i64 = query_scalar("SELECT MAX(revision) FROM veriq_skill_versions WHERE skill_id=?")
        .bind(key)
        .fetch_one(db)
        .await?;
    checked(
        row.get::<i8, _>("deleted") == 0 && prev == revision,
        CONFLICT,
    )?;
    Ok(Some(key))
}
pub(super) async fn account(r: &Request<'_>, user: i64, tail: &[&str]) -> Result<Response> {
    checked(r.scope().is_none(), FORBIDDEN)?;
    if r.method == "GET" && tail.is_empty() {
        return list(&mut *r.app.pool.acquire().await?, r, user, None).await;
    }
    checked(r.query.is_empty(), INVALID)?;
    if let ("PUT", [sid]) = (r.method, tail) {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Change {
            revision: i64,
            action: String,
        }
        let c: Change = parse(r.body)?;
        checked(
            matches!(c.action.as_str(), "ENABLE" | "DISABLE" | "DELETE") && c.revision > 0,
            INVALID,
        )?;
        let mut tx = r.app.pool.begin().await?;
        checked(auth::actor(&mut tx, r).await? == user, FORBIDDEN)?;
        let code: String = query_scalar(
            "SELECT code FROM veriq_skills WHERE public_id=? AND created_by=? AND deleted=0 FOR UPDATE",
        )
        .bind(sid)
        .bind(user)
        .fetch_one(&mut *tx)
        .await?;
        let pk = owner(&mut tx, user, &code, c.revision)
            .await?
            .ok_or(MISSING)?;
        query("UPDATE veriq_skills SET enabled=?,deleted=?,updated_by=? WHERE id=?")
            .bind(c.action == "ENABLE")
            .bind(c.action == "DELETE")
            .bind(user)
            .bind(pk)
            .execute(&mut *tx)
            .await?;
        if c.action != "ENABLE" {
            query("UPDATE veriq_workspace_skills g JOIN veriq_skill_versions v ON g.version_id=v.id SET \
                    g.approved=0,g.shared=0,g.review_requested=0,g.updated_by=? WHERE \
                    v.skill_id=?").bind(user).bind(pk).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        return Ok(response(json!({"action":c.action})));
    }
    checked(tail.is_empty() && r.method == "POST", MISSING)?;
    import::save(r, user, parse(r.body)?).await
}
fn code_valid(s: &str) -> bool {
    s.len() <= 64
        && s.starts_with(|c: char| c.is_ascii_uppercase())
        && s.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Profile {
    revision: i64,
    name: String,
    definition: String,
    prompt: String,
    auto_analyze: bool,
    auto_report: bool,
    logs: bool,
    repositories: bool,
    database: bool,
    default_skills: Vec<Uuid>,
}
pub(crate) async fn current(db: &mut Db, w: i64) -> Result<Value> {
    Ok(query_scalar(
        "SELECT settings FROM veriq_agent_profiles WHERE workspace_id=? FOR \
            SHARE",
    )
    .bind(w)
    .fetch_optional(db)
    .await?
    .unwrap_or_else(|| {
        json!({
            "revision": 0,
            "name": "VeriQ",
            "definition": "",
            "prompt": "",
            "autoAnalyze": false,
            "autoReport": true,
            "logs": false,
            "repositories": false,
            "database": false,
            "defaultSkills": []
        })
    }))
}
pub(super) async fn profile(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
) -> Result<Response> {
    checked(r.scope().is_none() && r.query.is_empty(), FORBIDDEN)?;
    if r.method == "GET" {
        checked(r.body.is_empty(), INVALID)?;
        return Ok(response(current(db, a.w).await?));
    }
    checked(a.workspace, FORBIDDEN)?;
    let mut p: Profile = parse(r.body)?;
    checked(
        !p.name.trim().is_empty()
            && p.name.chars().count() <= 80
            && p.definition.chars().count() <= 4000
            && p.prompt.chars().count() <= 8000
            && (0..9007199254740991).contains(&p.revision)
            && p.default_skills.len() <= 8
            && p.default_skills.iter().collect::<BTreeSet<_>>().len() == p.default_skills.len(),
        INVALID,
    )?;
    for v in &p.default_skills {
        query(&format!(
            "SELECT v.id {JOIN} WHERE {VISIBLE} AND g.shared=1 AND v.public_id=? FOR SHARE"
        ))
        .bind(a.w)
        .bind(a.uid)
        .bind(v.to_string())
        .fetch_one(&mut *db)
        .await?;
    }
    p.revision += 1;
    let value = json!(p);
    if p.revision == 1 {
        query("INSERT INTO veriq_agent_profiles(workspace_id,revision,settings,created_by,updated_by) VALUES(?,\
                1,?,?,?)")
            .bind(a
                    .w)
            .bind(&value)
            .bind(a
                    .uid)
            .bind(a
                    .uid)
            .execute(&mut *db).await
            .map_err(|e|if e
                    .as_database_error()
                    .is_some_and(|d|d
                    .is_unique_violation()){CONFLICT}else{e
                    .into()})?;
    } else {
        let change = query(
            "UPDATE veriq_agent_profiles SET revision=revision+1,settings=?,updated_by=? WHERE \
                workspace_id=? AND revision=?",
        )
        .bind(&value)
        .bind(a.uid)
        .bind(a.w)
        .bind(p.revision - 1)
        .execute(&mut *db)
        .await?;
        checked(change.rows_affected() == 1, CONFLICT)?;
    }
    audit(
        db,
        a.w,
        &a.uid.to_string(),
        "agent.profile.update",
        wid,
        r.rid,
    )
    .await?;
    Ok(response(value))
}

async fn version(db: &mut Db, a: &Access, v: &str, review: bool) -> Result<MySqlRow> {
    let allow = if review {
        "s.deleted=0 AND (s.created_by=? OR (s.enabled=1 AND g.shared=1 AND g.enabled=1 AND (v.scripted=0 OR \
                g.approved=1)) OR (s.enabled=1 AND (g.shared=1 OR g.review_requested=1) AND ?))"
    } else {
        VISIBLE
    };
    let sql = format!(
        "SELECT v.id,v.manifest,v.storage_kind,v.content_hash,s.code,v.revision,v.scripted {JOIN} WHERE {allow} \
                AND v.public_id=? FOR SHARE"
    );
    let mut q = query(&sql).bind(a.w).bind(a.uid);
    if review {
        q = q.bind(a.workspace);
    }
    q.bind(v).fetch_optional(db).await?.ok_or(FORBIDDEN)
}
type Bundle = Arc<package::Package>;
async fn fetch(r: &Request<'_>, a: &Access, vid: &str, review: bool) -> Result<Bundle> {
    use std::{
        collections::VecDeque,
        sync::{LazyLock, Mutex},
    };
    type Cache = VecDeque<(Vec<u8>, Bundle)>;
    static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);
    let row = version(&mut *r.app.pool.acquire().await?, a, vid, review).await?;
    let hash: Vec<u8> = row.get("content_hash");
    let mut manifest: Value = row.get("manifest");
    // The storage length belongs to recovery metadata, not the decoded file list.
    manifest.as_object_mut().ok_or(BUSY)?.remove("packageBytes");
    let format = manifest["format"].as_str().ok_or(BUSY)?;
    if let Some(pkg) = CACHE
        .lock()
        .map_err(|_| BUSY)?
        .iter()
        .find(|(key, b)| *key == hash && b.manifest == manifest)
        .map(|x| x.1.clone())
    {
        return Ok(pkg);
    }
    let bytes: Vec<u8> = match row.get::<&str, _>("storage_kind") {
        "S3" if bucket(&r.app.store) => r.app.store.get(&object(vid)).await?,
        "MYSQL" => {
            query_scalar("SELECT content FROM veriq_skill_versions WHERE id=?")
                .bind(row.get::<i64, _>("id"))
                .fetch_one(&r.app.pool)
                .await?
        }
        _ => return Err(BUSY),
    };
    checked(hash == digest(&bytes), BUSY)?;
    let pkg = Arc::new(package::parse_package(format.to_string(), bytes).await?);
    checked(pkg.manifest == manifest, BUSY)?;
    let mut cache = CACHE.lock().map_err(|_| BUSY)?;
    cache.push_front((hash, pkg.clone()));
    cache.truncate(4);
    Ok(pkg)
}

pub(super) async fn workspace(
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    tail: &[&str],
) -> Result<Response> {
    checked(r.scope().is_none(), FORBIDDEN)?;
    if tail.is_empty() && r.method == "GET" {
        return list(&mut *r.app.pool.acquire().await?, r, a.uid, Some(a)).await;
    }
    let vid = tail.first().ok_or(MISSING)?;
    checked(Uuid::parse_str(vid).is_ok(), INVALID)?;
    let review = r.method == "GET" && tail.len() == 1;
    checked(!review || r.body.is_empty(), INVALID)?;
    let file = if r.query.is_empty() {
        None
    } else {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct PreviewQuery {
            file: String,
        }
        checked(review, INVALID)?;
        let params: PreviewQuery = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
        checked(package::path_ok(&params.file), INVALID)?;
        Some(params.file)
    };
    if let ("POST", [_, "access"]) = (r.method, tail) {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Change {
            action: String,
        }
        let change: Change = parse(r.body)?;
        let mut tx = r.app.pool.begin().await?;
        let uid = auth::actor(&mut tx, r).await?;
        checked(uid == a.uid, FORBIDDEN)?;
        let now = auth::access(&mut tx, uid, wid).await?;
        let row=query("SELECT v.id,s.created_by,v.scripted FROM veriq_skill_versions v JOIN veriq_skills s ON \
                s.id=v.skill_id WHERE v.public_id=? AND s.deleted=0 AND s.enabled=1 FOR \
                UPDATE").bind(vid).fetch_one(&mut *tx).await?;
        let pk: i64 = row.get("id");
        let action = change.action.as_str();
        let event = match action {
            "SHARE" | "UNSHARE" | "REQUEST" => {
                checked(
                    row.get::<i64, _>("created_by") == now.uid && (now.edit || action == "UNSHARE"),
                    FORBIDDEN,
                )?;
                checked(
                    action != "REQUEST" || row.get::<i8, _>("scripted") == 1,
                    INVALID,
                )?;
                // A historical grant is not permission to review a private package.
                // Keep workspace disablement in force across revocation and re-sharing.
                if action == "UNSHARE" {
                    query(
                        "UPDATE veriq_workspace_skills SET shared=0,review_requested=0,approved=0,\
                            updated_by=? WHERE workspace_id=? AND version_id=?",
                    )
                    .bind(uid)
                    .bind(now.w)
                    .bind(pk)
                    .execute(&mut *tx)
                    .await?;
                } else {
                    query("INSERT INTO veriq_workspace_skills(workspace_id,version_id,shared,review_requested,\
                            created_by,updated_by)
                        VALUES(?,?,?,?,?,?) AS new ON DUPLICATE KEY UPDATE
                        approved=IF(veriq_workspace_skills.shared=1 OR \
                            veriq_workspace_skills.review_requested=1,veriq_workspace_skills.approved,0),
                        shared=IF(new.review_requested=1,veriq_workspace_skills.shared,new.shared),
                        review_requested=new.review_requested,updated_by=new.updated_by")
                        .bind(now
                            .w)
                        .bind(pk)
                        .bind(action=="SHARE")
                        .bind(action=="REQUEST")
                        .bind(uid)
                        .bind(uid)
                        .execute(&mut *tx).await?;
                }
                match action {
                    "SHARE" => "skill.share",
                    "REQUEST" => "skill.request",
                    _ => "skill.unshare",
                }
            }
            "APPROVE" | "ENABLE" | "DISABLE" => {
                checked(now.workspace, FORBIDDEN)?;
                checked(
                    action != "APPROVE" || row.get::<i8, _>("scripted") == 1,
                    INVALID,
                )?;
                let row = query(
                    "UPDATE veriq_workspace_skills SET enabled=?,approved=?,updated_by=? WHERE \
                        workspace_id=? AND version_id=? AND (shared=1 OR review_requested=1)",
                )
                .bind(action != "DISABLE")
                .bind(action == "APPROVE")
                .bind(now.uid)
                .bind(now.w)
                .bind(pk)
                .execute(&mut *tx)
                .await?;
                checked(row.rows_affected() == 1, MISSING)?;
                match action {
                    "APPROVE" => "skill.approve",
                    "ENABLE" => "skill.enable",
                    _ => "skill.disable",
                }
            }
            _ => return Err(INVALID),
        };
        audit(&mut tx, a.w, &a.uid.to_string(), event, vid, r.rid).await?;
        tx.commit().await?;
        return Ok(response(json!({"action":action})));
    }
    checked(
        review
            || (r.method == "POST" && tail.get(1) == Some(&"execute") && tail.len() == 2 && a.edit),
        MISSING,
    )?;
    let package = fetch(r, a, vid, review).await?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    checked(uid == a.uid, FORBIDDEN)?;
    let current = auth::access(&mut tx, uid, wid).await?;
    let row = version(&mut tx, &current, vid, review).await?;
    if review {
        // Only resolve exact keys of the authorized immutable bundle. Read large
        // attachments on demand without expanding the initial manifest response.
        if let Some(path) = file {
            let bytes = package.files.get(&path).ok_or(MISSING)?;
            return Ok(response(json!({"base64": STANDARD.encode(bytes)})));
        }
        let preview: std::collections::BTreeMap<_, _> = package
            .files
            .iter()
            .filter_map(|(k, v)| {
                let text = std::str::from_utf8(v).ok()?;
                // Reviewers need the complete instructions and scripts, including their final lines.
                Some((
                    k,
                    if k == "SKILL.md" || package::is_script(k) {
                        text.to_owned()
                    } else {
                        text.chars().take(8192).collect()
                    },
                ))
            })
            .collect();
        return Ok(response(
            json!({"files":preview,"manifest":package.manifest}),
        ));
    }
    checked(current.edit, FORBIDDEN)?;
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Script {
        script: String,
        input: String,
    }
    let input: Script = parse(r.body)?;
    checked(
        input.input.len() <= 16384
            && input.script.len() <= 255
            && input.script.starts_with("scripts/")
            && package.manifest["files"]
                .as_array()
                .ok_or(BUSY)?
                .iter()
                .any(|f| f["script"] == true && f["path"] == input.script),
        INVALID,
    )?;
    let code = package.files.get(&input.script).ok_or(INVALID)?.clone();
    let receipt = query(
        "INSERT INTO veriq_skill_executions(workspace_id,version_id,state,created_by,updated_by) \
            VALUES(?,?,'RUNNING',?,?)",
    )
    .bind(a.w)
    .bind(row.get::<i64, _>("id"))
    .bind(uid)
    .bind(uid)
    .execute(&mut *tx)
    .await?
    .last_insert_id();
    audit(&mut tx, a.w, &uid.to_string(), "skill.execute", vid, r.rid).await?;
    // Dropping this HTTP waiter detaches the registered task. It still owns
    // the transaction, the single invocation and its conditional writeback.
    let pool = r.app.pool.clone();
    let task = r.app.spawn_receipt(async move {
        let outcome = execution::run(
            async { tx.commit().await.map_err(Into::into) },
            sandbox::run(&input.script, &code, &input.input),
            |state| execution::finish(&pool, receipt, state),
        )
        .await;
        if let Err(error) = outcome {
            tracing::warn!(target:"veriq",event="skill.execution_failed",receipt,code=error.1);
        }
        outcome
    })?;
    let res = task.await.map_err(|_| BUSY)?;
    execution::release(r, uid, wid, vid, res).await
}

pub(crate) async fn prepare(
    r: &Request<'_>,
    a: &Access,
    sid: &str,
    ids: &Option<Vec<Uuid>>,
) -> Result<Vec<(String, Bundle)>> {
    let keys = match ids {
        Some(ids) => ids.clone(),
        None => {
            let defaults:Option<Value>=query_scalar("SELECT p.settings FROM veriq_conversation_profiles p JOIN \
                    veriq_conversations c ON p.conversation_id=c.id WHERE c.workspace_id=? AND c.public_id=? \
                    AND c.created_by=? AND c.archived=0 AND c.deleted=0")
                .bind(a
                        .w)
                .bind(sid)
                .bind(a
                        .uid)
                .fetch_optional(&r
                        .app
                        .pool).await?;
            defaults
                .map(|v| serde_json::from_value(v["defaultSkills"].clone()))
                .transpose()
                .map_err(|_| BUSY)?
                .unwrap_or_default()
        }
    };
    checked(
        keys.len() <= 8 && keys.iter().collect::<BTreeSet<_>>().len() == keys.len(),
        INVALID,
    )?;
    let mut files = Vec::new();
    for key in keys {
        let vid = key.to_string();
        files.push((vid.clone(), fetch(r, a, &vid, false).await?));
    }
    Ok(files)
}
pub(crate) async fn apply(
    db: &mut Db,
    a: &Access,
    c: i64,
    files: Vec<(String, Bundle)>,
    inputs: &mut Value,
    routing: &mut Value,
) -> Result<()> {
    let profile: Option<Value> =
        query_scalar("SELECT settings FROM veriq_conversation_profiles WHERE conversation_id=?")
            .bind(c)
            .fetch_optional(&mut *db)
            .await?;
    if let Some(p) = profile {
        inputs["workspaceAgent"] = json!({
            "name": p["name"],
            "definition": p["definition"],
            "prompt": p["prompt"],
            "revision": p["revision"]
        });
    }
    let mut refs = vec![];
    let mut instructions = vec![];
    for (vid, package) in files {
        let row = version(db, a, &vid, false).await?;
        let main = std::str::from_utf8(package.files.get("SKILL.md").ok_or(INVALID)?)
            .map_err(|_| INVALID)?;
        let pages: std::collections::BTreeMap<_, _> = package
            .files
            .iter()
            .filter(|(k, _)| k.starts_with("references/") && main.contains(k.as_str()))
            .take(4)
            .filter_map(|(k, v)| {
                std::str::from_utf8(v)
                    .ok()
                    .map(|s| (k, s.chars().take(1500).collect::<String>()))
            })
            .collect();
        instructions.push(
            json!({"code":row.get::<String,_>("code"),"instructions":main,"references":pages}),
        );
        refs.push(vid);
        query("INSERT INTO veriq_skill_executions(workspace_id,version_id,conversation_id,state,created_by,\
                updated_by) VALUES(?,?,?,'CONTEXT',?,?)")
            .bind(a
                    .w)
            .bind(row
                    .get::<i64,_>("id"))
            .bind(c)
            .bind(a
                    .uid)
            .bind(a
                    .uid)
            .execute(&mut *db).await?;
    }
    if !refs.is_empty() {
        inputs["skills"] = json!(instructions);
        routing["skillVersionIds"] = json!(refs);
    }
    Ok(())
}
