//! Workspace identities are immutable. Name changes use optimistic revisions
//! and caller-bound receipts shared by all API processes.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct New {
    request_id: Uuid,
    name: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rename {
    request_id: Uuid,
    name: String,
    expected_revision: i64,
}

fn canonical(name: &str) -> Result<&str> {
    let clean = name.trim();
    checked(
        !clean.is_empty() && clean.chars().count() <= 200 && !name.chars().any(char::is_control),
        INVALID,
    )?;
    Ok(clean)
}

fn receipt(wid: &str, name: &str, revision: i64) -> Response {
    response(json!({"workspaceId":wid,"name":name,"role":"ADMIN","revision":revision}))
}

pub(super) async fn change(
    db: &mut Db,
    r: &Request<'_>,
    uid: i64,
    target: Option<&str>,
) -> Result<Response> {
    // A scoped external grant may never become authority for a new workspace.
    let (key, raw, base, action) = match target {
        None => {
            checked(r.employee.is_none(), FORBIDDEN)?;
            let new: New = parse(r.body)?;
            (new.request_id, new.name, 0, "workspace.create")
        }
        Some(wid) => {
            Uuid::parse_str(wid).map_err(|_| INVALID)?;
            let edit: Rename = parse(r.body)?;
            checked((1..i64::MAX).contains(&edit.expected_revision), INVALID)?;
            (
                edit.request_id,
                edit.name,
                edit.expected_revision,
                "workspace.rename",
            )
        }
    };
    checked(!key.is_nil(), INVALID)?;
    let name = canonical(&raw)?;
    let hash = digest(json!([action, target, base, name]).to_string());
    let key = key.to_string();

    // Serializing new workspaces on the operator profile protects a previously
    // unseen request key without locking unrelated administrators. Rename uses
    // the workspace row instead. Check authority again even on receipt replay.
    let workspace = if let Some(wid) = target {
        let w: i64 =
            query_scalar("SELECT id FROM workspaces WHERE public_id=? AND deleted=0 FOR UPDATE")
                .bind(wid)
                .fetch_optional(&mut *db)
                .await?
                .ok_or(FORBIDDEN)?;
        checked(auth::access(db, uid, wid).await?.admin, FORBIDDEN)?;
        Some(w)
    } else {
        checked(query("SELECT id FROM account_profiles WHERE account_id=? AND system_admin=1 AND deleted=0 FOR UPDATE")
            .bind(uid).fetch_optional(&mut *db).await?.is_some(),FORBIDDEN)?;
        None
    };
    if let Some(prior) = query(
        "SELECT c.request_hash,c.name,c.revision,w.public_id FROM workspace_changes c
            JOIN workspaces w ON w.id=c.workspace_id WHERE c.created_by=? AND c.request_key=?
            AND w.deleted=0 AND c.deleted=0 FOR SHARE",
    )
    .bind(uid)
    .bind(&key)
    .fetch_optional(&mut *db)
    .await?
    {
        checked(prior.get::<Vec<u8>, _>("request_hash") == hash, CONFLICT)?;
        let wid = prior.get::<String, _>("public_id");
        checked(auth::access(db, uid, &wid).await?.admin, FORBIDDEN)?;
        return Ok(receipt(&wid, prior.get("name"), prior.get("revision")));
    }

    let (w, wid) = if let (Some(w), Some(wid)) = (workspace, target) {
        // Databases upgraded from v4 and the bootstrap workspace start at 1.
        let latest:Option<i64>=query_scalar("SELECT revision FROM workspace_changes WHERE workspace_id=? ORDER BY revision DESC LIMIT 1 FOR UPDATE")
            .bind(w).fetch_optional(&mut *db).await?;
        checked(latest.unwrap_or(1) == base, CONFLICT)?;
        query("UPDATE workspaces SET name=?,updated_by=? WHERE id=?")
            .bind(name)
            .bind(uid)
            .bind(w)
            .execute(&mut *db)
            .await?;
        (w, wid.to_owned())
    } else {
        let wid = id();
        let w =
            query("INSERT INTO workspaces(public_id,name,created_by,updated_by) VALUES(?,?,?,?)")
                .bind(&wid)
                .bind(name)
                .bind(uid)
                .bind(uid)
                .execute(&mut *db)
                .await?
                .last_insert_id() as i64;
        query(
            "INSERT INTO memberships(workspace_id,account_id,role,created_by,updated_by)
            VALUES(?,?,'ADMIN',?,?)",
        )
        .bind(w)
        .bind(uid)
        .bind(uid)
        .bind(uid)
        .execute(&mut *db)
        .await?;
        (w, wid)
    };
    query("INSERT INTO workspace_changes(workspace_id,revision,request_key,request_hash,name,created_by,updated_by)
        VALUES(?,?,?,?,?,?,?)")
        .bind(w).bind(base+1).bind(key).bind(hash).bind(name).bind(uid).bind(uid).execute(&mut *db).await?;
    audit(db, w, &uid.to_string(), action, &wid, r.rid).await?;
    Ok(receipt(&wid, name, base + 1))
}
