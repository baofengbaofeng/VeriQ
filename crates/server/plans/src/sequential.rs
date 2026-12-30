//! Dependency advancement and retries serialize on the run before touching jobs.
use super::*;

// Use a distinct conflict when history is already immutable. Refreshing the current fence cannot make a
// retry valid once an archive or a downstream decision depends on the result.
const NEW_RUN: PlanError = PlanError {
    status: 409,
    code: "RETRY_REQUIRES_NEW_RUN",
};
const STALE: PlanError = PlanError {
    status: 409,
    code: "STATE_CONFLICT",
};

/// Retry only the current closed and released attempt under the caller's workspace grant.
/// Lock the run before its jobs, matching dependency advancement and archive admission.
/// Reject retries that could change a result already used by a downstream step.
pub async fn retry(db: &mut Db, w: i64, aid: &str, fence: &str) -> Result<()> {
    // Discover both keys through the workspace-scoped attempt but take only the run lock first. This
    // orders retries against archive admission and dependency advancement before any job lock is
    // requested.
    let (run,job):(i64,i64)=sqlx::query_as("SELECT r.id,j.id FROM veriq_attempts a
        JOIN veriq_jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id
        JOIN veriq_runs r ON r.id=j.run_id AND r.workspace_id=j.workspace_id
        WHERE a.workspace_id=? AND a.public_id=? AND a.deleted=0 AND j.deleted=0 AND r.deleted=0 FOR UPDATE OF r")
        .bind(w).bind(aid).fetch_one(&mut *db).await?;
    // The archive is a snapshot of the completed run. Changing even the last job would make the live
    // record disagree with the evidence already retained.
    if query("SELECT id FROM veriq_run_archives WHERE workspace_id=? AND run_id=? FOR SHARE")
        .bind(w)
        .bind(run)
        .fetch_optional(&mut *db)
        .await?
        .is_some()
    {
        return Err(NEW_RUN);
    }
    let row = query(
        "SELECT fence,matrix_index FROM veriq_jobs WHERE id=? AND workspace_id=? AND run_id=?
        AND deleted=0 AND publication_id IS NOT NULL AND state='CLOSED' FOR UPDATE",
    )
    .bind(job)
    .bind(w)
    .bind(run)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(STALE)?;
    // Compare the caller's fence as its exact wire string and check the cancellation marker inside the
    // transaction. A stale UI action cannot reopen work after the operator cancelled the trigger.
    let current: i64 = row.get("fence");
    if current.to_string() != fence
        || query(
            "SELECT id FROM veriq_console_triggers WHERE workspace_id=? \
                AND run_id=? AND cancelled=1 FOR SHARE",
        )
        .bind(w)
        .bind(run)
        .fetch_optional(&mut *db)
        .await?
        .is_some()
    {
        return Err(STALE);
    }
    // A skipped successor has also consumed the earlier result. Only an untouched WAITING
    // suffix allows reusing this run without rewriting execution history.
    if query("SELECT j.id FROM veriq_plan_runs p JOIN veriq_jobs j ON j.run_id=p.run_id \
        AND j.workspace_id=p.workspace_id
        WHERE p.workspace_id=? AND p.run_id=? AND p.sequential=1 AND j.matrix_index>? AND j.deleted=0
        AND j.state<>'WAITING' ORDER BY j.matrix_index LIMIT 1 FOR UPDATE OF j")
        .bind(w)
            .bind(run)
            .bind(row.get::<i32,_>("matrix_index"))
            .fetch_optional(&mut *db)
            .await?.is_some(){
        return Err(NEW_RUN);
    }
    query(
        "SELECT id FROM veriq_attempts WHERE workspace_id=? AND public_id=? AND job_id=? AND fence=?
        AND phase='CLOSED' AND capacity='RELEASED' AND deleted=0 FOR UPDATE",
    )
    .bind(w)
    .bind(aid)
    .bind(job)
    .bind(current)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(STALE)?;
    // Return the existing job to the queue without rewriting the closed attempt. The next claim will
    // own a new attempt and fence, preserving the original result for audit.
    query("UPDATE veriq_jobs SET state='QUEUED' WHERE id=?")
        .bind(job)
        .execute(db)
        .await?;
    Ok(())
}

/// Advance one sequential dependency under its run lock and record the transition atomically.
/// A missing predecessor, an unsettled capacity reservation or an obsolete fence cannot release a job.
pub(super) async fn advance(db: &mut Db) -> Result<bool> {
    // Look for a released predecessor at the immediately preceding matrix index. Skip a run currently
    // being retried or archived so work in other runs can advance independently.
    let candidate: Option<(i64, i32)> = sqlx::query_as(
        "SELECT r.id,j.matrix_index FROM veriq_jobs j
        JOIN veriq_plan_runs pr ON pr.run_id=j.run_id AND pr.sequential=1
        JOIN veriq_runs r ON r.id=j.run_id AND r.workspace_id=j.workspace_id AND r.deleted=0
        JOIN veriq_jobs prev ON prev.run_id=j.run_id AND prev.matrix_index=j.matrix_index-1
        JOIN veriq_attempts a ON a.job_id=prev.id AND a.fence=prev.fence
        WHERE j.state='WAITING' AND j.deleted=0 AND prev.state='CLOSED' AND prev.deleted=0
        AND a.phase='CLOSED' AND a.capacity='RELEASED' AND a.deleted=0
        ORDER BY j.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED",
    )
    .fetch_optional(&mut *db)
    .await?;
    let Some((run, index)) = candidate else {
        return Ok(false);
    };
    // Candidate discovery locks the run alone. Read both jobs in matrix order and recheck
    // the predecessor's current fence before deciding whether the next step may start.
    let jobs=query("SELECT id,workspace_id,created_by,public_id,fence,state FROM veriq_jobs
        WHERE run_id=? AND matrix_index BETWEEN ? AND ? AND deleted=0 ORDER BY matrix_index FOR UPDATE")
        .bind(run)
            .bind(index-1)
            .bind(index)
            .fetch_all(&mut *db)
            .await?;
    // Require both adjacent rows after taking their locks. A missing predecessor cannot be treated as a
    // successful start condition, even if the candidate query observed one.
    let [prev, next] = jobs.as_slice() else {
        return Ok(false);
    };
    if prev.get::<&str, _>("state") != "CLOSED" || next.get::<&str, _>("state") != "WAITING" {
        return Ok(false);
    }
    // A retry can leave older successful attempts attached to this job. Constrain the result to the
    // current fence so historical success cannot unlock the next input.
    let row = query(
        "SELECT outcome FROM veriq_attempts WHERE job_id=? AND fence=? AND phase='CLOSED'
        AND capacity='RELEASED' AND deleted=0 FOR SHARE",
    )
    .bind(prev.get::<i64, _>("id"))
    .bind(prev.get::<i64, _>("fence"))
    .fetch_optional(&mut *db)
    .await?;
    let Some(row) = row else { return Ok(false) };
    let w: i64 = next.get("workspace_id");
    // A passing attempt is insufficient after the submitter loses access. Skip every
    // remaining dependency together so a later step cannot run past the revoked grant.
    let passed = row.get::<Option<&str>, _>("outcome") == Some("PASSED")
        && authorized(db, w, next.get("created_by")).await?;
    // Admit exactly one successor on success. A terminal failure closes the waiting suffix in one write
    // because skipped jobs will never create attempts that a future sweep could follow.
    if passed {
        query("UPDATE veriq_jobs SET state='QUEUED' WHERE id=? AND state='WAITING'")
            .bind(next.get::<i64, _>("id"))
            .execute(&mut *db)
            .await?;
    } else {
        query("UPDATE veriq_jobs SET state='SKIPPED' WHERE run_id=? AND state='WAITING' AND deleted=0")
            .bind(run)
            .execute(&mut *db)
            .await?;
    }
    audit(
        db,
        w,
        0,
        if passed { "plan.advance" } else { "plan.skip" },
        next.get("public_id"),
        &id(),
    )
    .await?;
    Ok(true)
}
