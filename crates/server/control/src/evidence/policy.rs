//! Collection policy is read by the scheduler, never selected by a submitted job.
use super::*;
use auth::Access;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Update {
    sensitive: bool,
    revision: i64,
}

pub(crate) async fn sensitive(db: &mut Db, w: i64) -> Result<bool> {
    let value: Option<i8> = query_scalar(
        "SELECT is_sensitive FROM veriq_workspace_evidence_policies WHERE workspace_id=? FOR SHARE",
    )
    .bind(w)
    .fetch_optional(db)
    .await?;
    Ok(value.unwrap_or(0) != 0)
}

pub(crate) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
) -> Result<Response> {
    checked(a.workspace && r.scope().is_none(), FORBIDDEN)?;
    checked(r.query.is_empty(), INVALID)?;
    let (sensitive, revision) = if r.method == "PUT" {
        let update: Update = parse(r.body)?;
        checked(
            (0..9_007_199_254_740_991).contains(&update.revision),
            INVALID,
        )?;
        let changed = if update.revision == 0 {
            query("INSERT INTO veriq_workspace_evidence_policies(workspace_id,is_sensitive,created_by,\
                    updated_by) VALUES(?,?,?,?)")
                .bind(a.w).bind(update.sensitive).bind(a.uid).bind(a.uid).execute(&mut *db).await
                .map_err(|e| if e
                    .as_database_error()
                    .is_some_and(|e| e
                    .is_unique_violation()) { CONFLICT } else { e
                    .into() })?
        } else {
            query("UPDATE veriq_workspace_evidence_policies SET is_sensitive=?,revision=revision+1,updated_by=? \
                    WHERE workspace_id=? AND revision=?")
                .bind(update.sensitive).bind(a.uid).bind(a.w).bind(update.revision).execute(&mut *db).await?
        };
        checked(changed.rows_affected() == 1, CONFLICT)?;
        audit(
            db,
            a.w,
            &a.uid.to_string(),
            "evidence.policy.update",
            wid,
            r.rid,
        )
        .await?;
        (update.sensitive, update.revision + 1)
    } else {
        checked(r.body.is_empty(), INVALID)?;
        let (flag, rev) = sqlx::query_as::<_, (i8, i64)>(
            "SELECT is_sensitive,revision FROM veriq_workspace_evidence_policies WHERE workspace_id=?",
        )
        .bind(a.w)
        .fetch_optional(db)
        .await?
        .unwrap_or((0, 0));
        (flag != 0, rev)
    };
    Ok(response(json!({"sensitive":sensitive,"revision":revision})))
}
