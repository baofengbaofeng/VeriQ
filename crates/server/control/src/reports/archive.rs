//! The run lock serializes archive admission with retries and new analysis.
//! Only the current cleanup lease may acknowledge files removed outside SQL.
use super::*;

pub(super) fn settled(allow_incomplete: bool) -> String {
    let evidence = if allow_incomplete {
        "'ACKNOWLEDGED','RETIRED','INCOMPLETE'"
    } else {
        "'ACKNOWLEDGED','RETIRED'"
    };
    format!("EXISTS(SELECT 1 FROM jobs j WHERE j.run_id=r.id AND j.deleted=0)
        AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.run_id=r.id AND j.deleted=0 AND j.state NOT IN ('CLOSED','SKIPPED'))
        AND NOT EXISTS(SELECT 1 FROM jobs j JOIN attempts a ON a.job_id=j.id
            LEFT JOIN attempt_sources s ON s.attempt_id=a.id WHERE j.run_id=r.id
            AND (a.capacity<>'RELEASED' OR a.phase<>'CLOSED' OR a.evidence NOT IN ({evidence})
                 OR s.state IN ('WAITING','READING')))")
}

fn eligible() -> String {
    format!(
        "{} AND NOT EXISTS(SELECT 1 FROM assistant_tasks t WHERE t.run_id=r.id
        AND t.state IN ('QUEUED','ANALYZING','FOLLOWING') AND t.deleted=0)",
        settled(false)
    )
}

async fn ready(db: &mut Db, w: i64, run: i64) -> Result<bool> {
    Ok(query(&format!("SELECT r.id FROM runs r WHERE r.id=? AND r.workspace_id=? AND r.deleted=0 AND {} FOR UPDATE",eligible()))
        .bind(run).bind(w).fetch_optional(db).await?.is_some())
}

// Both entry points have already acquired the run lock.
pub(super) async fn queue(db: &mut Db, w: i64, run: i64, uid: i64) -> Result<bool> {
    if !ready(db, w, run).await? {
        return Ok(false);
    }
    query(
        "INSERT INTO run_archives(workspace_id,run_id,state,created_by,updated_by)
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

pub(crate) async fn poll(pool: &MySqlPool) -> Result<()> {
    let Some(days) = std::env::var("VERIQ_AUTO_ARCHIVE_DAYS")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|d| (1..=3650).contains(d))
    else {
        return Ok(());
    };
    enqueue_due(pool, days).await
}
async fn enqueue_due(pool: &MySqlPool, days: i64) -> Result<()> {
    let mut tx = pool.begin().await?;
    let sql=format!("SELECT r.workspace_id,r.id FROM runs r JOIN run_documents d ON d.run_id=r.id AND d.revision=1
        WHERE r.deleted=0 AND d.created_at<UTC_TIMESTAMP(6)-INTERVAL ? DAY
        AND NOT EXISTS(SELECT 1 FROM run_archives z WHERE z.run_id=r.id) AND {}
        ORDER BY r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED",eligible());
    if let Some((w, run)) = sqlx::query_as(&sql)
        .bind(days)
        .fetch_optional(&mut *tx)
        .await?
    {
        queue(&mut tx, w, run, 0).await?;
    }
    tx.commit().await?;
    Ok(())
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
        "UPDATE repository_snapshots x JOIN run_archives z ON z.id=?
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
        "UPDATE run_archives z SET state=?,finished_at=IF(?,UTC_TIMESTAMP(6),NULL),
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
        "SELECT r.workspace_id,r.id FROM runs r JOIN run_archives z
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
        "SELECT z.id FROM run_archives z WHERE z.workspace_id=? AND z.run_id=? AND {DUE} FOR UPDATE SKIP LOCKED"
    );
    let Some(pk) = query_scalar::<_, i64>(&lock)
        .bind(w)
        .bind(run)
        .fetch_optional(&mut *tx)
        .await?
    else {
        return Ok(());
    };
    let keys:Vec<(i64,String)>=sqlx::query_as("SELECT x.id,x.storage_key FROM repository_snapshots x
        JOIN attempt_sources s ON x.source_id=s.id JOIN attempts a ON s.attempt_id=a.id JOIN jobs j ON j.id=a.job_id
        WHERE j.workspace_id=? AND j.run_id=? AND x.cleaned_at IS NULL")
        .bind(w).bind(run).fetch_all(&mut *tx).await?;
    query("UPDATE run_archives SET state='CLEANING',lease_until=UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE WHERE id=?")
        .bind(pk).execute(&mut *tx).await?;
    let lease: PlainDateTime = query_scalar("SELECT lease_until FROM run_archives WHERE id=?")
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
