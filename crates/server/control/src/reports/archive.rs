//! The run lock serializes archive admission with retries and new analysis.
//! Only the current cleanup lease may acknowledge files removed outside SQL.
use super::*;

pub(super) fn settled(allow_incomplete: bool) -> String {
    let evidence = if allow_incomplete {
        "'ACKNOWLEDGED','RETIRED','INCOMPLETE'"
    } else {
        "'ACKNOWLEDGED','RETIRED'"
    };
    format!("EXISTS(SELECT 1 FROM veriq_jobs j WHERE j.run_id=r.id AND j.deleted=0)
        AND NOT EXISTS(SELECT 1 FROM veriq_jobs j WHERE j.run_id=r.id AND j.deleted=0 AND j.state NOT IN ('CLOSED','SKIPPED'))
        AND NOT EXISTS(SELECT 1 FROM veriq_jobs j JOIN veriq_attempts a ON a.job_id=j.id
            LEFT JOIN veriq_attempt_sources s ON s.attempt_id=a.id WHERE j.run_id=r.id
            AND (a.capacity<>'RELEASED' OR a.phase<>'CLOSED' OR a.evidence NOT IN ({evidence})
                 OR s.state IN ('WAITING','READING')))")
}

fn eligible() -> String {
    format!(
        "{} AND NOT EXISTS(SELECT 1 FROM veriq_assistant_tasks t WHERE t.run_id=r.id
        AND t.state IN ('QUEUED','ANALYZING','FOLLOWING') AND t.deleted=0)",
        settled(false)
    )
}

async fn ready(db: &mut Db, w: i64, run: i64) -> Result<bool> {
    Ok(query(&format!("SELECT r.id FROM veriq_runs r WHERE r.id=? AND r.workspace_id=? AND r.deleted=0 AND {} FOR UPDATE",eligible()))
        .bind(run).bind(w).fetch_optional(db).await?.is_some())
}

// The manual archive action has already acquired the run lock.
pub(super) async fn queue(db: &mut Db, w: i64, run: i64, uid: i64) -> Result<bool> {
    if !ready(db, w, run).await? {
        return Ok(false);
    }
    query(
        "INSERT INTO veriq_run_archives(workspace_id,run_id,state,created_by,updated_by)
        VALUES(?,?,'QUEUED',?,?) ON DUPLICATE KEY UPDATE state=IF(state='FAILED','QUEUED',state)",
    )
    .bind(w)
    .bind(run)
    .bind(uid)
    .bind(uid)
    .execute(db)
    .await?;
    Ok(true)
}

const DUE: &str = "(z.state='QUEUED' OR (z.state='CLEANING' AND z.lease_until<=UTC_TIMESTAMP(6)))";
const OWNED: &str =
    "z.id=? AND z.state='CLEANING' AND z.lease_until=? AND z.lease_until>UTC_TIMESTAMP(6)";

async fn acknowledge(
    pool: &MySqlPool,
    pk: i64,
    lease: PlainDateTime,
    snapshot: i64,
) -> Result<bool> {
    let sql = format!(
        "UPDATE veriq_repository_snapshots x JOIN veriq_run_archives z ON z.id=?
        SET x.cleaned_at=UTC_TIMESTAMP(6) WHERE x.id=? AND x.cleaned_at IS NULL AND {OWNED}"
    );
    Ok(query(&sql)
        .bind(pk)
        .bind(snapshot)
        .bind(pk)
        .bind(lease)
        .execute(pool)
        .await?
        .rows_affected()
        == 1)
}
async fn finish(pool: &MySqlPool, pk: i64, lease: PlainDateTime, ok: bool) -> Result<()> {
    let sql = format!(
        "UPDATE veriq_run_archives z SET state=?,finished_at=IF(?,UTC_TIMESTAMP(6),NULL),
        lease_until=NULL WHERE {OWNED}"
    );
    query(&sql)
        .bind(if ok { "ARCHIVED" } else { "FAILED" })
        .bind(ok)
        .bind(pk)
        .bind(lease)
        .execute(pool)
        .await?;
    Ok(())
}

pub(crate) async fn retire(pool: &MySqlPool) -> Result<()> {
    let mut tx = pool.begin().await?;
    let sql = format!(
        "SELECT r.workspace_id,r.id FROM veriq_runs r JOIN veriq_run_archives z
        ON z.workspace_id=r.workspace_id AND z.run_id=r.id WHERE r.deleted=0 AND {DUE}
        AND {} ORDER BY z.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED",
        eligible()
    );
    let Some((w, run)) = sqlx::query_as(&sql).fetch_optional(&mut *tx).await? else {
        return Ok(());
    };
    if !ready(&mut tx, w, run).await? {
        return Ok(());
    }
    let lock = format!(
        "SELECT z.id FROM veriq_run_archives z WHERE z.workspace_id=? AND z.run_id=? AND {DUE} FOR UPDATE SKIP LOCKED"
    );
    let Some(pk) = query_scalar::<_, i64>(&lock)
        .bind(w)
        .bind(run)
        .fetch_optional(&mut *tx)
        .await?
    else {
        return Ok(());
    };
    let keys:Vec<(i64,String)>=sqlx::query_as("SELECT x.id,x.storage_key FROM veriq_repository_snapshots x
        JOIN veriq_attempt_sources s ON x.source_id=s.id JOIN veriq_attempts a ON s.attempt_id=a.id JOIN veriq_jobs j ON j.id=a.job_id
        WHERE j.workspace_id=? AND j.run_id=? AND x.cleaned_at IS NULL")
        .bind(w).bind(run).fetch_all(&mut *tx).await?;
    query("UPDATE veriq_run_archives SET state='CLEANING',lease_until=UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE WHERE id=?")
        .bind(pk).execute(&mut *tx).await?;
    let lease: PlainDateTime =
        query_scalar("SELECT lease_until FROM veriq_run_archives WHERE id=?")
            .bind(pk)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    let mut ok = true;
    for (key, storage) in keys {
        let path = evidence::collectors::snapshot_path(&storage)?;
        if let Err(err) = tokio::fs::remove_dir_all(&path).await
            && err.kind() != std::io::ErrorKind::NotFound
        {
            ok = false;
            continue;
        }
        if !acknowledge(pool, pk, lease, key).await? {
            return Ok(());
        }
    }
    finish(pool, pk, lease, ok).await
}

#[cfg(test)]
mod tests;
