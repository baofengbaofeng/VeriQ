use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Review {
    decision: String,
    key: Option<String>,
    name: Option<String>,
    revision: Option<i64>,
}

struct Draft {
    submission: resources::Submission,
    original_hash: Vec<u8>,
    revision: i64,
}

async fn prepare(r: &Request<'_>, a: &Access, wid: &str, gid: &str, body: Review) -> Result<Draft> {
    let mut tx = r.app.pool.begin().await?;
    verify(&mut tx, r, a, wid, false).await?;
    let row = query(
        "SELECT state,purpose,result,context_json FROM veriq_workspace_generations WHERE \
            workspace_id=? AND public_id=? AND created_by=? AND deleted=0",
    )
    .bind(a.w)
    .bind(gid)
    .bind(a.uid)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    checked(
        row.get::<&str, _>("state") == "SUCCEEDED",
        Fault(409, "AI_REVIEW_STATE"),
    )?;
    checked(
        row.get::<&str, _>("purpose") == "CASE_DRAFT",
        Fault(422, "AI_ADVICE_ONLY"),
    )?;
    let ctx: Value = row.try_get("context_json")?;
    let result: Value = row.try_get("result")?;
    let original_hash = veriq_assets::editor_hash(&result["output"]);
    context::selected(&result["output"], &ctx)?;
    let (new, revision) = if !ctx["resourceId"].is_null() {
        let rev = ctx["revision"].as_i64().ok_or(CONFLICT)?;
        checked(
            body.revision == Some(rev) && body.key.is_none() && body.name.is_none(),
            Fault(409, "STALE_REVISION"),
        )?;
        (None, rev)
    } else {
        checked(body.revision.is_none(), INVALID)?;
        (
            Some((body.key.ok_or(INVALID)?, body.name.ok_or(INVALID)?)),
            0,
        )
    };
    let submission = resources::generated(result["output"].clone(), new, revision).await?;
    Ok(Draft {
        submission,
        original_hash,
        revision,
    })
}

pub(super) async fn change(
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    gid: &str,
    action: &str,
) -> Result<Response> {
    checked(a.edit, FORBIDDEN)?;
    let cancel = action == "cancel";
    let draft = if cancel {
        checked(r.body.is_empty(), INVALID)?;
        None
    } else {
        let input: Review = parse(r.body)?;
        match input.decision.as_str() {
            "REJECT" => None,
            "ACCEPT_DRAFT" => Some(prepare(r, a, wid, gid, input).await?),
            _ => return Err(INVALID),
        }
    };
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    verify(&mut tx, r, a, wid, false).await?;
    let row=query("SELECT g.id,g.provider_revision,g.state,g.context_json,g.result,p.enabled,p.deleted,\
            p.revision,p.settings FROM veriq_workspace_generations g JOIN veriq_workspace_providers p ON \
            p.workspace_id=g.workspace_id AND p.id=g.provider_id WHERE g.workspace_id=? AND g.public_id=? AND \
            g.created_by=? AND g.deleted=0 FOR UPDATE")
 .bind(a.w).bind(gid).bind(a.uid).fetch_one(&mut *tx).await?;
    let state: &str = row.try_get("state")?;
    let id: i64 = row.get("id");
    if cancel {
        if state == "RUNNING" && !calls::expire_locked(&mut tx, id).await? {
            query("UPDATE veriq_workspace_generations SET state='CANCELLED',result=JSON_OBJECT('errorCode',\
                    'AI_CANCELLED_UPSTREAM_UNKNOWN') WHERE id=?").bind(id).execute(&mut *tx).await?;
            audit(&mut tx, a.w, &a.uid.to_string(), "ai.cancelled", gid, r.rid).await?;
        }
    } else {
        checked(state == "SUCCEEDED", Fault(409, "AI_REVIEW_STATE"))?;
        checked(
            row.get::<i8, _>("enabled") == 1
                && row.get::<i8, _>("deleted") == 0
                && row.get::<i64, _>("revision") == row.get::<i64, _>("provider_revision"),
            Fault(409, "AI_PROVIDER_CHANGED"),
        )?;
        transport::approved(wid, &row.try_get("settings")?)?;
        let mut ctx: Value = row.try_get("context_json")?;
        let next = if let Some(d) = draft {
            let result: Value = row.try_get("result")?;
            checked(
                veriq_assets::editor_hash(&result["output"]) == d.original_hash,
                CONFLICT,
            )?;
            let rid = resources::apply(
                &mut tx,
                a,
                wid,
                r.rid,
                ctx["resourceId"].as_str(),
                d.submission,
            )
            .await?;
            ctx["resourceId"] = json!(rid);
            ctx["revision"] = json!(d.revision + 1);
            ctx["resourceState"] = json!("DRAFT");
            "REVIEWED"
        } else {
            "REJECTED"
        };
        query("UPDATE veriq_workspace_generations SET state=?,context_json=? WHERE id=?")
            .bind(next)
            .bind(ctx)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        audit(&mut tx, a.w, &a.uid.to_string(), "ai.reviewed", gid, r.rid).await?;
    }
    let dto = history::detail(&mut tx, a, wid, gid).await?;
    tx.commit().await?;
    Ok(response(dto))
}
