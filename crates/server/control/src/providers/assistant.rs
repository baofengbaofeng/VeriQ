//! Private assistant sessions and workspace-level model selection.
use super::*;
mod approval;
mod files;
pub(crate) mod forms;
pub(crate) mod tasks;
mod turns;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    #[serde(deserialize_with = "nullable")]
    default_provider_id: Option<Uuid>,
    #[serde(deserialize_with = "nullable")]
    agent_provider_id: Option<Uuid>,
}
fn nullable<'de, D: serde::Deserializer<'de>>(
    src: D,
) -> std::result::Result<Option<Uuid>, D::Error> {
    Option::deserialize(src)
}

async fn config(db: &mut Db, w: i64, wid: &str, pid: &str) -> Result<Value> {
    let row=query("SELECT settings,enabled FROM veriq_workspace_providers WHERE workspace_id=? AND public_id=? \
            AND deleted=0 FOR SHARE")
        .bind(w)
        .bind(pid)
        .fetch_optional(db).await?
        .ok_or(Fault(404,"AI_PROVIDER_NOT_FOUND"))?;
    checked(
        row.get::<i8, _>("enabled") == 1,
        Fault(409, "AI_PROVIDER_DISABLED"),
    )?;
    let data: Value = row.try_get("settings")?;
    transport::approved(wid, &data).map_err(|_| Fault(403, "AI_ENDPOINT_FORBIDDEN"))?;
    Ok(data)
}

async fn settings(db: &mut Db, r: &Request<'_>, a: &Access, wid: &str) -> Result<Value> {
    if r.method == "PUT" {
        checked(a.workspace, FORBIDDEN)?;
        let data: Settings = parse(r.body)?;
        let default = data.default_provider_id.map(|v| v.to_string());
        let dedicated = data.agent_provider_id.map(|v| v.to_string());
        for pid in [&default, &dedicated].into_iter().flatten() {
            config(db, a.w, wid, pid).await?;
        }
        query("INSERT INTO veriq_assistant_settings(workspace_id,default_provider,agent_provider,revision,\
                created_by,updated_by) VALUES(?,?,?,1,?,?) AS incoming ON DUPLICATE KEY UPDATE \
                default_provider=incoming.default_provider,agent_provider=incoming.agent_provider,\
                revision=veriq_assistant_settings.revision+1,updated_by=incoming.updated_by,deleted=0")
 .bind(a.w).bind(default).bind(dedicated).bind(a.uid).bind(a.uid).execute(&mut *db).await?;
        audit(
            db,
            a.w,
            &a.uid.to_string(),
            "agent.settings.updated",
            wid,
            r.rid,
        )
        .await?;
    }
    let row = query(
        "SELECT default_provider,agent_provider FROM veriq_assistant_settings WHERE workspace_id=? \
            AND deleted=0 FOR SHARE",
    )
    .bind(a.w)
    .fetch_optional(&mut *db)
    .await?;
    let default: Option<String> = row.as_ref().and_then(|v| v.get("default_provider"));
    let dedicated: Option<String> = row.as_ref().and_then(|v| v.get("agent_provider"));
    let mut dto = json!({
        "defaultProviderId": default,
        "agentProviderId": dedicated,
        "resolvedProviderId": null,
        "providerStatus": "UNCONFIGURED"
    });
    if let Some(pid) = dedicated.or(default) {
        match config(db, a.w, wid, &pid).await {
            Ok(cfg) => {
                dto["providerStatus"] = json!("READY");
                dto["resolvedProviderId"] = json!(pid);
                dto["supportsImages"] = cfg["supportsImages"].clone();
            }
            Err(Fault(403 | 409 | 404, code)) => {
                dto["providerStatus"] = json!("UNAVAILABLE");
                dto["errorCode"] = json!(code);
            }
            Err(e) => return Err(e),
        }
    }
    Ok(dto)
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct Page {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    archived: Option<bool>,
    run_id: Option<Uuid>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Title {
    #[serde(default, deserialize_with = "required_when_present")]
    title: Option<String>,
}
fn session(row: &MySqlRow, wid: &str) -> Value {
    json!({
        "id": row.get::<String,_>("public_id"),
        "workspaceId": wid,
        "title": row.get::<String,_>("title"),
        "archived": row.get::<i8,_>("archived")==1,
        "createdAt": timestamp(row.get("created_at"))
    })
}
async fn owned(db: &mut Db, a: &Access, sid: &str, write: bool) -> Result<MySqlRow> {
    let lock = if write { "FOR UPDATE" } else { "FOR SHARE" };
    Ok(query(&format!(
        "SELECT id,public_id,title,created_at,archived FROM veriq_conversations WHERE \
            workspace_id=? AND public_id=? AND created_by=? AND deleted=0 {lock}"
    ))
    .bind(a.w)
    .bind(sid)
    .bind(a.uid)
    .fetch_one(db)
    .await?)
}
async fn directory(db: &mut Db, a: &Access, wid: &str, raw: &str) -> Result<Value> {
    let f: Page = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    checked(f.run_id.is_none(), INVALID)?;
    let (page, n) = pagination(f.page, f.size, &f.q)?;
    let clause = " FROM veriq_conversations WHERE workspace_id=? AND created_by=? AND archived=? AND deleted=0 \
            AND LOCATE(LOWER(?),LOWER(title))>0";
    let total: i64 = query_scalar(&format!("SELECT COUNT(*){clause}"))
        .bind(a.w)
        .bind(a.uid)
        .bind(f.archived.unwrap_or(false))
        .bind(&f.q)
        .fetch_one(&mut *db)
        .await?;
    // Match the private thread's visible turns. Renames and background follow-ups
    // do not move a session ahead of the employee's most recent conversation.
    let order = if f.archived.unwrap_or(false) {
        "created_at DESC,id DESC"
    } else {
        "(SELECT t.created_at FROM veriq_assistant_turns t
          WHERE t.conversation_id=veriq_conversations.id AND t.workspace_id=veriq_conversations.workspace_id
          AND t.created_by=veriq_conversations.created_by AND t.deleted=0 AND t.routing->'$.taskId' IS NULL
          ORDER BY t.id DESC LIMIT 1) DESC,created_at DESC,id DESC"
    };
    let rows = query(&format!(
        "SELECT public_id,title,archived,created_at{clause} ORDER BY {order} LIMIT ? OFFSET ?"
    ))
    .bind(a.w)
    .bind(a.uid)
    .bind(f.archived.unwrap_or(false))
    .bind(f.q)
    .bind(n)
    .bind((page - 1) * n)
    .fetch_all(db)
    .await?;
    Ok(envelope(
        rows.iter().map(|v| session(v, wid)).collect(),
        page,
        n,
        total,
    ))
}
async fn change(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    sid: Option<&str>,
) -> Result<Value> {
    let (u, w) = (a.uid, a.w);
    let public = sid.map(str::to_owned).unwrap_or_else(id);
    if sid.is_some() {
        owned(db, a, &public, true).await?;
    }
    let event = if r.method == "DELETE" {
        checked(r.body.is_empty(), INVALID)?;
        query("UPDATE veriq_conversations SET archived=1,updated_by=? WHERE workspace_id=? AND public_id=? AND \
                created_by=?").bind(u).bind(w).bind(&public).bind(u).execute(&mut *db).await?;
        "agent.session.archived"
    } else {
        let input: Title = parse(r.body)?;
        checked(sid.is_none() || input.title.is_some(), INVALID)?;
        let automatic_title = input.title.is_none();
        let title = input.title.unwrap_or_else(|| {
            time::OffsetDateTime::now_utc()
                .format(time::macros::format_description!(
                    "Chat [year]-[month]-[day] [hour]:[minute] UTC"
                ))
                .expect("UTC title")
        });
        let title = title.trim();
        checked(
            !title.is_empty()
                && title.chars().count() <= 160
                && !title.chars().any(char::is_control),
            INVALID,
        )?;
        if sid.is_none() {
            let cid=query("INSERT INTO veriq_conversations(workspace_id,public_id,title,created_by,updated_by) \
                    VALUES(?,?,?,?,?)")
                .bind(w)
                .bind(&public)
                .bind(title)
                .bind(u)
                .bind(u)
                .execute(&mut *db).await?
                .last_insert_id();
            let mut pinned = skills::current(db, w).await?;
            pinned["automaticTitle"] = json!(automatic_title);
            query("INSERT INTO veriq_conversation_profiles(conversation_id,settings,created_by,updated_by) \
                    VALUES(?,?,?,?)").bind(cid).bind(pinned).bind(u).bind(u).execute(&mut *db).await?;
            "agent.session.created"
        } else {
            query("UPDATE veriq_conversations SET title=?,updated_by=? WHERE workspace_id=? AND public_id=? AND \
                    created_by=?").bind(title).bind(u).bind(w).bind(&public).bind(u).execute(&mut *db).await?;
            query("UPDATE veriq_conversation_profiles p JOIN veriq_conversations c ON c.id=p.conversation_id \
                    SET p.settings=JSON_REMOVE(p.settings,'$.automaticTitle') WHERE c.workspace_id=? AND \
                    c.public_id=? AND c.created_by=?")
            .bind(w).bind(&public).bind(u).execute(&mut *db).await?;
            "agent.session.renamed"
        }
    };
    audit(db, w, &u.to_string(), event, &public, r.rid).await?;
    if r.method == "DELETE" {
        return Ok(json!({}));
    }
    Ok(session(&owned(db, a, &public, false).await?, wid))
}
pub(crate) async fn handle(
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    tail: &[&str],
) -> Result<Response> {
    checked(
        (r.body.len() <= 131072
            || matches!((r.method, tail), ("POST", ["sessions", _, "turns", ..])))
            && (r.query.is_empty() || r.method == "GET"),
        INVALID,
    )?;
    if let ("POST", ["sessions", sid, "turns", rest @ ..]) = (r.method, tail) {
        if let [tid, "confirm"] = rest {
            checked(r.body.is_empty(), INVALID)?;
            return approval::confirm(r, a, wid, sid, tid, None).await;
        }
        checked(matches!(rest, [] | ["stream"]), MISSING)?;
        return turns::start(r, a, wid, sid, !rest.is_empty()).await;
    }
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    if matches!((r.method, tail), ("PUT", ["settings"])) {
        checked(a.workspace, FORBIDDEN)?;
        query("SELECT id FROM veriq_workspaces WHERE id=? AND deleted=0 FOR UPDATE")
            .bind(a.w)
            .fetch_one(&mut *tx)
            .await?;
    }
    let current = auth::access(&mut tx, uid, wid).await?;
    checked(a.w == current.w && a.uid == uid, FORBIDDEN)?;
    checked(
        !current.archived || r.method == "GET",
        Fault(409, "WORKSPACE_ARCHIVED"),
    )?;
    let a = &current;
    let dto = match (r.method, tail) {
        ("GET" | "PUT", ["settings"]) if r.query.is_empty() => settings(&mut tx, r, a, wid).await?,
        ("GET", ["sessions"]) => directory(&mut tx, a, wid, r.query).await?,
        ("POST", ["sessions"]) => change(&mut tx, r, a, wid, None).await?,
        ("GET", ["sessions", sid]) if r.query.is_empty() => {
            session(&owned(&mut tx, a, sid, false).await?, wid)
        }
        ("PATCH" | "DELETE", ["sessions", sid]) => change(&mut tx, r, a, wid, Some(sid)).await?,
        ("GET", ["sessions", sid, "turns", tid, "attachments", file]) if r.query.is_empty() => {
            let data = files::download(&mut tx, a, sid, tid, file).await?;
            audit(
                &mut tx,
                a.w,
                &a.uid.to_string(),
                "agent.attachment.download",
                file,
                r.rid,
            )
            .await?;
            tx.commit().await?;
            return attachment_response(data).await;
        }
        ("GET", ["sessions", sid, "turns", rest @ ..]) => {
            turns::read(&mut tx, r, a, sid, rest).await?
        }
        (_, ["sessions", sid, "tasks", rest @ ..]) => {
            tasks::handle(&mut tx, r, a, sid, rest).await?
        }
        _ => return Err(MISSING),
    };
    tx.commit().await?;
    let created = matches!((r.method, tail), ("POST", ["sessions"]));
    Ok((
        if created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(dto),
    )
        .into_response())
}
