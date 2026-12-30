//! Advance compiler, scheduler and worker tasks in bounded iterations.
//! Each step has its own commit boundary. A shutdown request prevents further admission while
//! a claimed operation remains subject to its original lease and recovery rules.

use super::*;
use anyhow::ensure;
use std::process::Stdio;
use tokio::{io::AsyncWriteExt, process::Command};

/// Check migration state and the configured artifact store before admitting control-plane work.
pub async fn doctor(app: &App) -> anyhow::Result<()> {
    migrations::verify(&app.pool).await?;
    app.store.ready().await?;
    Ok(())
}
/// Send the source over a private pipe to a compiler with no inherited service environment.
/// Drain stdout while providing input so either side can exceed a pipe buffer without a deadlock.
async fn compile(source: &str, editor: bool) -> anyhow::Result<Value> {
    use tokio::io::AsyncReadExt;
    let mut script = PathBuf::from(
        std::env::var("VERIQ_COMPILER")
            .unwrap_or_else(|_| "packages/compiler/src/control.mjs".into()),
    );
    if editor {
        script.set_file_name("editor.mjs");
    }
    // Editor responses may carry a larger validation payload. Keep a separate ceiling for the smaller
    // publication format so a faulty compiler cannot fill the parent process with output.
    let max = if editor { 16 * 1024 * 1024 } else { 1048576 };
    let mut child = Command::new(std::env::var_os("VERIQ_NODE").unwrap_or_else(|| "node".into()))
        .arg("--max-old-space-size=384")
        .arg(script)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    // Read one byte beyond the ceiling to distinguish an exact fit from a truncated response. Reject
    // oversize output before waiting for a child that could still be blocked on its stdout pipe.
    let mut stdout = child.stdout.take().unwrap().take(max + 1);
    tokio::time::timeout(Duration::from_secs(90), async move {
        let mut out = Vec::new();
        let send = async move {
            stdin.write_all(source.as_bytes()).await?;
            stdin.shutdown().await
        };
        tokio::try_join!(send, stdout.read_to_end(&mut out))?;
        ensure!(
            out.len() <= max as usize && child.wait().await?.success(),
            "Compiler output rejected"
        );
        Ok(serde_json::from_slice(&out)?)
    })
    .await?
}
/// Claim one compilation under the global and workspace limits, then run Node outside SQL.
/// A replacement increments the fence so an earlier result cannot publish against a newer review.
pub async fn compiler(app: &App) -> anyhow::Result<bool> {
    let mut tx = app.pool.begin().await?;
    // Lock a short-lived admission mutex. No SQL connection is held during Node execution.
    // All compiler replicas take this stable row before counting active leases. Locking only a
    // candidate would let two replicas observe the same last free slot and claim different rows.
    query("SELECT id FROM veriq_schema_versions WHERE version=1 FOR UPDATE")
        .fetch_one(&mut *tx)
        .await?;
    let active: i64 = query_scalar(
        "SELECT COUNT(*) FROM veriq_compilations WHERE state='COMPILING' AND deadline>UTC_TIMESTAMP(6)",
    )
    .fetch_one(&mut *tx)
    .await?;
    if active >= 2 {
        return Ok(false);
    }
    // An expired compilation may be reclaimed, but only when its workspace has no live compiler. An
    // editor validation and a publication share the same workspace quota.
    let Some(row)=query("SELECT c.*,EXISTS(SELECT 1 FROM veriq_draft_validations v \
        WHERE v.workspace_id=c.workspace_id AND v.compilation_id=c.id) AS editor \
        FROM veriq_compilations c WHERE (c.state='QUEUED' OR (c.state='COMPILING' \
        AND c.deadline<=UTC_TIMESTAMP(6))) AND NOT EXISTS(SELECT 1 FROM veriq_compilations x \
        WHERE x.workspace_id=c.workspace_id AND x.state='COMPILING' AND x.deadline>UTC_TIMESTAMP(6)) \
        ORDER BY c.id LIMIT 1 FOR UPDATE SKIP LOCKED").fetch_optional(&mut *tx).await? else{return Ok(false)};
    let pk: i64 = row.get("id");
    // Every takeover changes the fence, including retries of identical source. Comparing the source
    // digest alone would let the timed-out process win after a fresh claim.
    let next = row.get::<i64, _>("fence") + 1;
    let w: i64 = row.get("workspace_id");
    let uid: i64 = row.get("created_by");
    query("UPDATE veriq_compilations SET state='COMPILING',deadline=UTC_TIMESTAMP(6)+INTERVAL 120 SECOND,\
        fence=? WHERE id=?").bind(next).bind(pk).execute(&mut *tx).await?;
    tx.commit().await?;
    let source: String = row.get("source");
    let editor: bool = row.try_get("editor")?;
    let started = std::time::Instant::now();
    let output = compile(&source, editor)
        .await
        .unwrap_or_else(|_| json!({"diagnostics":["COMPILER_UNAVAILABLE"]}));
    tracing::info!(target:"veriq",source="compiler",event="compile.finished",
        proc_time=started.elapsed().as_secs_f64(),editor);
    if editor {
        return resources::compiler::finish(app, &row, next, output).await;
    }
    let mut tx = app.pool.begin().await?;
    // The requester's grant may have changed while Node was running. Hold the refreshed membership and
    // account locks through publication so that the decision stays valid until commit.
    let allowed = query(
        "SELECT m.id FROM veriq_effective_memberships m JOIN veriq_accounts a ON \
        m.account_id=a.id JOIN veriq_workspaces w ON w.id=m.workspace_id WHERE m.workspace_id=? \
        AND m.account_id=? AND JSON_CONTAINS(m.permissions,JSON_QUOTE('edit')) AND m.deleted=0 \
        AND a.deleted=0 AND w.deleted=0 AND NOT EXISTS(SELECT 1 FROM veriq_account_security sec \
        WHERE sec.account_id=a.id AND sec.disabled=1 FOR SHARE) FOR SHARE",
    )
    .bind(w)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?
    .is_some();
    let current = query(
        "SELECT * FROM veriq_compilations WHERE id=? AND fence=? AND state='COMPILING' \
            AND deadline>UTC_TIMESTAMP(6) FOR UPDATE",
    )
    .bind(pk)
    .bind(next)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(current) = current else {
        return Ok(false);
    };
    // Review and authorization can change while Node is running. Publish only against the
    // locked source, current approval and unexpired fence observed during settlement.
    // Recover the approved digest from the locked compilation. Fields returned by the compiler cannot
    // authorize a publication, even if it produced a valid script without diagnostics.
    let approval = reviews::verified_digest(&mut tx, &current).await?;
    let mut diagnostics = output["diagnostics"].to_string();
    let mut state = "FAILED";
    let engine = current.get::<String, _>("engine");
    if let Some(approved) = &approval
        && allowed
        && current.get::<String, _>("source") == source
        && platform(&engine).is_some()
        && output["diagnostics"] == json!([])
        && let Some(script) = output["script"].as_str()
    {
        let publication = id();
        // Bind the executable to the server's reviewed source and selected engine. Replace any
        // compiler-provided claims for these fields before storing the publication inventory.
        let mut inventory = output["inventory"].clone();
        inventory["reviewSha256"] = json!(approved);
        inventory["engineId"] = json!(engine);
        inventory["inputSha256"] = json!(hex::encode(digest(&source)));
        let deps: Vec<String> = serde_json::from_value(current.get("dependencies"))?;
        // Dependency freezing needs a publication ID. A savepoint lets us discard the provisional
        // publication and its dependency writes together while retaining a failed compilation and
        // diagnostic for the user.
        sqlx::raw_sql("SAVEPOINT seal").execute(&mut *tx).await?;
        let inserted = query(
            "INSERT INTO veriq_publications(workspace_id,public_id,compilation_id,revision,title,\
            script,digest,inventory,frozen,resource_key,timeout_ms,engine,created_by) SELECT \
            workspace_id,?,id,1,title,?,?,?,JSON_ARRAY(),resource_key,timeout_ms,engine,created_by \
            FROM veriq_compilations WHERE id=?",
        )
        .bind(&publication)
        .bind(script)
        .bind(digest(script))
        .bind(inventory)
        .bind(pk)
        .execute(&mut *tx)
        .await?
        .last_insert_id() as i64;
        match veriq_assets::seal(&mut tx, w, uid, inserted, &deps).await {
            Ok(frozen) => {
                query("UPDATE veriq_publications SET frozen=? WHERE id=?")
                    .bind(frozen)
                    .bind(inserted)
                    .execute(&mut *tx)
                    .await?;
                state = "PUBLISHED";
            }
            Err(e) => {
                sqlx::raw_sql("ROLLBACK TO SAVEPOINT seal")
                    .execute(&mut *tx)
                    .await?;
                diagnostics = e.code.to_owned();
            }
        }
    } else if !allowed {
        diagnostics = "PERMISSION_REVOKED".into()
    } else if approval.is_none() {
        diagnostics = "REVIEW_INVALID".into()
    }
    // Sealing may wait for dependency locks. Recheck the grant on the final write so an expiry during
    // that wait rolls back both the publication and the compilation state change.
    let changed = query(
        "UPDATE veriq_compilations SET state=?,diagnostics=? WHERE id=? AND fence=? \
            AND deadline>UTC_TIMESTAMP(6)",
    )
    .bind(state)
    .bind(diagnostics)
    .bind(pk)
    .bind(next)
    .execute(&mut *tx)
    .await?;
    ensure!(changed.rows_affected() == 1, "Expired compile grant");
    audit(
        &mut tx,
        w,
        &uid.to_string(),
        state,
        &row.get::<String, _>("public_id"),
        &id(),
    )
    .await
    .map_err(|_| anyhow::anyhow!("audit failed"))?;
    tx.commit().await?;
    Ok(true)
}

/// Give schedules, revoked grants and expired attempts independent opportunities to make progress.
/// Returning true means another immediate iteration may help drain a backlog. Capacity drift
/// checks use their own locks after expiry changes have committed.
pub async fn sweep(app: &App) -> anyhow::Result<bool> {
    // A rejected snapshot must never block grant revocation or expiry of a held lease.
    let planned = match app.settings_context().await {
        Ok(ctx) => ctx.run(veriq_plans::tick(&app.pool)).await?,
        Err(_) => false,
    };
    if app.stopping() {
        return Ok(planned);
    }
    // Reconcile revoked authority in its own transaction. A failure while expiring unrelated attempts
    // must not undo the stop requests that have already been issued.
    let mut revocations = app.pool.begin().await?;
    let stopped = plan_tokens::reconcile(&mut revocations)
        .await
        .map_err(|_| anyhow::anyhow!("plan grant check failed"))?;
    revocations.commit().await?;
    if app.stopping() {
        return Ok(planned || stopped);
    }
    let mut tx = app.pool.begin().await?;
    // The locked rows are the shard lease. A process failure rolls back the whole batch.
    // Partition due attempts across schedulers without waiting on rows currently being settled. Busy
    // rows stay discoverable by the next sweep because the deadline predicate has no advancing cursor.
    let expired = query(
        "SELECT id,workspace_id,public_id,phase,job_id FROM veriq_attempts \
            WHERE (capacity='HELD' OR phase='SETTLING') AND expires_at<=UTC_TIMESTAMP(6) \
            ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED",
    )
    .fetch_all(&mut *tx)
    .await?;
    for row in &expired {
        let pk: i64 = row.get("id");
        // A settling attempt may finish with incomplete evidence. Expiry while still holding
        // a slot requires quarantine until the controlled stop path establishes capacity release.
        // Settlement expiry closes the job with incomplete evidence. A running attempt may still
        // control a device after losing contact. Quarantine its capacity until a separate stop or
        // recovery path resolves ownership.
        if row.get::<String, _>("phase") == "SETTLING" {
            query("UPDATE veriq_attempts SET phase='CLOSED',closed_at=COALESCE(closed_at,UTC_TIMESTAMP(6)),\
                outcome='INCOMPLETE',evidence='INCOMPLETE' WHERE id=?")
            .bind(pk)
            .execute(&mut *tx)
            .await?;
            query("UPDATE veriq_jobs SET state='CLOSED' WHERE id=?")
                .bind(row.get::<i64, _>("job_id"))
                .execute(&mut *tx)
                .await?;
        } else {
            query(
                "UPDATE veriq_attempts SET capacity='QUARANTINED',phase='STOPPING',cancel=1 WHERE id=?",
            )
            .bind(pk)
            .execute(&mut *tx)
            .await?;
            query(
                "UPDATE veriq_capacity_reservations SET state='QUARANTINED' WHERE attempt_id=? \
                    AND state='HELD'",
            )
            .bind(pk)
            .execute(&mut *tx)
            .await?;
        }
        audit(
            &mut tx,
            row.get("workspace_id"),
            "scheduler",
            "attempt.expired",
            &row.get::<String, _>("public_id"),
            &id(),
        )
        .await
        .map_err(|_| anyhow::anyhow!("audit failed"))?;
    }
    tx.commit().await?;
    // Release attempt locks before entering the pool-locking path. Reconciliation must observe the
    // newly committed reservations and avoid coupling a batch of expirations to a busy pool.
    for pool_id in drift_candidates(&app.pool).await? {
        if app.stopping() {
            break;
        }
        if let Some((occupied, held)) = freeze_if_drifted(&app.pool, pool_id).await? {
            tracing::error!(target:"veriq",event="capacity.drift",pool_id,occupied,held);
        }
    }
    Ok(stopped || planned || !expired.is_empty())
}

// A correlated UPDATE can mix current (locking) pool reads with an older reservation
// snapshot under READ COMMITTED. Use one consistent non-locking view for discovery.
async fn drift_candidates(pool: &MySqlPool) -> sqlx::Result<Vec<i64>> {
    query_scalar(
        "SELECT p.id FROM veriq_capacity_pools p WHERE p.frozen=0 AND p.deleted=0
        AND p.occupied<>(SELECT COUNT(*) FROM veriq_capacity_reservations r
          WHERE r.pool_id=p.id AND r.state IN ('HELD','QUARANTINED'))
        ORDER BY p.id LIMIT 128",
    )
    .fetch_all(pool)
    .await
}

// Grants and releases take this same pool lock before changing the reservation count.
// Never freeze on discovery alone. A busy row is reconsidered on a subsequent sweep.
async fn freeze_if_drifted(pool: &MySqlPool, pool_id: i64) -> sqlx::Result<Option<(i32, i64)>> {
    let mut tx = pool.begin().await?;
    let occupied:Option<i32> = query_scalar(
        "SELECT occupied FROM veriq_capacity_pools WHERE id=? AND frozen=0 AND deleted=0 FOR UPDATE SKIP LOCKED")
        .bind(pool_id).fetch_optional(&mut *tx).await?;
    let Some(occupied) = occupied else {
        tx.commit().await?;
        return Ok(None);
    };
    let held: i64 = query_scalar(
        "SELECT COUNT(*) FROM veriq_capacity_reservations
        WHERE pool_id=? AND state IN ('HELD','QUARANTINED')",
    )
    .bind(pool_id)
    .fetch_one(&mut *tx)
    .await?;
    let drifted = i64::from(occupied) != held;
    if drifted {
        query("UPDATE veriq_capacity_pools SET frozen=1 WHERE id=?")
            .bind(pool_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(drifted.then_some((occupied, held)))
}

// Settlement holds the primary row before changing the timeout index.
// Never lock a range of the timeout index first, even for an empty range.
async fn expire_model_calls(pool: &MySqlPool) -> Result<()> {
    providers::expire_due(pool).await?;
    let ids: Vec<i64> = query_scalar(
        "SELECT id FROM veriq_assistant_turns
        WHERE state='RUNNING' AND deadline<=UTC_TIMESTAMP(6) ORDER BY deadline LIMIT 32",
    )
    .fetch_all(pool)
    .await?;
    for key in ids {
        query(
            "UPDATE veriq_assistant_turns FORCE INDEX (PRIMARY)
            SET state='FAILED',error_code='AI_GENERATION_EXPIRED'
            WHERE id=? AND state='RUNNING' AND deadline<=UTC_TIMESTAMP(6)",
        )
        .bind(key)
        .execute(pool)
        .await?;
    }
    Ok(())
}

/// Run exactly two bounded consumers per Worker. Joining both loops keeps them under the same
/// graceful shutdown deadline. A stalled remote handoff cannot block committed local notifications.
pub async fn worker(app: &App) {
    tokio::join!(consume(app, Lane::Maintenance), consume(app, Lane::Inbox));
}

#[derive(Clone, Copy)]
enum Lane {
    Maintenance,
    Inbox,
}

/// Take a fresh policy snapshot for each batch. Errors back off locally without dropping the other
/// consumer's pending transaction or SMTP handoff. Shutdown prevents admission to another batch.
async fn consume(app: &App, lane: Lane) {
    // Failure counters belong to this process and lane. Database backlog gauges, in contrast,
    // aggregate all replicas and remain visible through the administrator API after worker restarts.
    let mut failures = 0_u64;
    let inbox = matches!(lane, Lane::Inbox);
    while !app.stopping() {
        let started = std::time::Instant::now();
        let result = match app.settings_context().await {
            Ok(ctx) => match lane {
                Lane::Maintenance => ctx.run(worker_batch(app)).await,
                Lane::Inbox => ctx.run(inbox_batch(app)).await,
            },
            Err(_) => Ok(false),
        };
        let elapsed_us = started.elapsed().as_micros() as u64;
        match result {
            Ok(true) => {
                tracing::debug!(target:"veriq",event="worker.batch_finished",inbox,elapsed_us,failures);
                continue;
            }
            Err(_) => {
                failures = failures.saturating_add(1);
                tracing::warn!(target:"veriq",event="worker.batch_failed",inbox,elapsed_us,failures);
            }
            Ok(false) => {}
        }
        tokio::select! {
            _ = app.stopped() => break,
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
        }
    }
}

/// Give each maintenance operation one opportunity before the next mail handoff. Errors are recorded per
/// operation so one unavailable dependency cannot indefinitely suppress unrelated cleanup. The return
/// value indicates delivery progress.
async fn worker_batch(app: &App) -> anyhow::Result<bool> {
    // Check admission between independently leased jobs. Once started each
    // future owns its transaction or lease until completion or the deadline.
    macro_rules! step {
        ($work:expr, $event:literal) => {
            if app.stopping() {
                return Ok(false);
            }
            if $work.await.is_err() {
                tracing::warn!(target:"veriq",event=$event);
            }
        };
    }
    step!(
        evidence::attempts::collect(&app.pool),
        "evidence.collection_failed"
    );
    step!(
        reports::archive::retire(&app.pool),
        "archive.cleanup_failed"
    );
    step!(
        evidence::collectors::sweep(&app.pool),
        "repository.reconciliation_failed"
    );
    step!(reports::document::poll(&app.pool), "report.poll_failed");
    // Resolve overdue calls before asking for more follow-up work. A previous worker may have stopped
    // after dispatch and left a reservation with no response.
    step!(expire_model_calls(&app.pool), "agent.expiry_failed");
    step!(providers::assistant::tasks::poll(app), "agent.poll_failed");
    step!(tables::cleanup(&app.pool), "editor.cleanup_failed");
    step!(
        attachment_uploads::expire(&app.pool),
        "attachment.cleanup_failed"
    );
    step!(uploads::cleanup(app), "upload.cleanup_failed");
    if app.stopping() {
        return Ok(false);
    }
    // Recovery and ordinary delivery share this consumer. Check for shutdown between external calls so
    // a slow first handoff does not admit another after a stop request.
    let recovery = employees::deliver_reset(app).await.unwrap_or_else(|_| {
        tracing::error!(target:"veriq",event="recovery.unavailable");
        false
    });
    if app.stopping() {
        return Ok(false);
    }
    let delivered = veriq_delivery::deliver(&app.pool)
        .await
        .unwrap_or_else(|_| {
            tracing::error!(target:"veriq",event="delivery.unavailable");
            false
        });
    Ok(delivered || recovery)
}

/// Keep recipient insertion, per-account ordering and sent status on a single short transaction.
async fn inbox_batch(app: &App) -> anyhow::Result<bool> {
    if app.stopping() {
        return Ok(false);
    }
    let mut tx = app.pool.begin().await?;
    // A locked outbox row belongs to another consumer. Skipping it can invert insertion order, so
    // notification cursors must come from the per-account sequence allocated below.
    let Some(row) = query(
        "SELECT id,event_id,workspace_id FROM veriq_outbox WHERE state='PENDING' \
            AND next_at<=UTC_TIMESTAMP(6) ORDER BY next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED",
    )
    .fetch_optional(&mut *tx)
    .await?
    else {
        return Ok(false);
    };
    query(
        "INSERT INTO veriq_inbox(public_id,workspace_id,event_id,account_id) SELECT UUID(),m.workspace_id,?,\
        m.account_id FROM veriq_effective_memberships m WHERE m.workspace_id=? AND m.deleted=0 \
        AND EXISTS(SELECT 1 FROM veriq_audit_events e WHERE e.id=? \
        AND e.operation IN ('run.create','PUBLISHED','FAILED','attempt.expired','complete',\
        'device.revoke','offline.report')) ON DUPLICATE KEY UPDATE id=veriq_inbox.id")
            .bind(row.get::<i64,_>("event_id"))
            .bind(row.get::<i64,_>("workspace_id"))
            .bind(row.get::<i64,_>("event_id"))
            .execute(&mut *tx)
            .await?;
    // Insert recipient rows, assign their sequence and mark the outbox event sent atomically.
    // On rollback another worker must still see a pending event with no partial delivery.
    // An event with no matching recipients still completes. For recipients that do exist, publish their
    // stream positions atomically with the sent marker so the outbox cannot forget an invisible
    // delivery.
    sequence_inbox(&mut tx, row.get("event_id")).await?;
    query("UPDATE veriq_outbox SET state='SENT' WHERE id=?")
        .bind(row.get::<i64, _>("id"))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}
/// Return administrator-only pool measurements and selected database counters.
/// Pool sizes describe this process. MySQL lock totals include every client of the database server.
pub(super) async fn metrics(
    db: &mut Db,
    uid: i64,
    pools: &pools::Pools,
    exporter: Option<&otlp::Export>,
) -> Result<Response> {
    // Only installation administrators may observe other workspaces or the database.
    employees::admin(db, uid).await?;
    let (sources, readers) = veriq_assets::source_pool_occupancy();
    let mut output = pools.metrics();
    output.push_str(&traffic::metrics());
    if let Some(exporter) = exporter {
        output.push_str(&format!(
            "veriq_otlp_lost_spans_total {}\n",
            exporter.lost()
        ));
    }
    output.push_str(&format!(
        "veriq_source_pools {sources}\nveriq_source_reads {readers}\n"
    ));
    // Server-wide counters reset at MySQL restart. Export only this allowlist.
    let counters = query(
        "SHOW GLOBAL STATUS WHERE Variable_name IN ('Innodb_row_lock_waits',\
            'Innodb_row_lock_time')",
    )
    .fetch_all(&mut *db)
    .await?;
    for row in counters {
        let name = match row.try_get::<&str, _>(0)? {
            "Innodb_row_lock_waits" => "row_lock_waits_total",
            "Innodb_row_lock_time" => "row_lock_milliseconds_total",
            _ => continue,
        };
        if let Ok(value) = row.try_get::<&str, _>(1)?.parse::<u64>() {
            output.push_str(&format!("veriq_mysql_{name} {value}\n"));
        }
    }
    // Some MySQL accounts lack PROCESS. Keep all other series available and
    // distinguish denied access from an observed count of zero.
    let deadlocks = query_scalar::<_, i64>(
        "SELECT CAST(COUNT AS SIGNED) FROM information_schema.INNODB_METRICS \
            WHERE NAME='lock_deadlocks' AND STATUS='enabled'",
    )
    .fetch_optional(&mut *db)
    .await;
    match deadlocks {
        Ok(Some(value)) => output.push_str(&format!(
            "veriq_mysql_deadlocks_available 1\nveriq_mysql_deadlocks_total {value}\n"
        )),
        Ok(None) => output.push_str("veriq_mysql_deadlocks_available 0\n"),
        Err(sqlx::Error::Database(e))
            if e.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
                .is_some_and(|d| d.number() == 1227) =>
        {
            output.push_str("veriq_mysql_deadlocks_available 0\n")
        }
        Err(e) => return Err(e.into()),
    }
    for (name, sql) in [
        (
            "queue_depth",
            "SELECT COUNT(*) FROM veriq_jobs WHERE state='QUEUED'",
        ),
        (
            "occupied",
            "SELECT COUNT(*) FROM veriq_attempts WHERE capacity='HELD'",
        ),
        (
            "quarantined",
            "SELECT COUNT(*) FROM veriq_attempts WHERE capacity='QUARANTINED'",
        ),
        (
            // A reservation changes state once on entry to quarantine. Attempt
            // edits and operator inspection must not reset this clock.
            "quarantine_age_seconds",
            "SELECT CAST(COALESCE(TIMESTAMPDIFF(SECOND,MIN(r.updated_at),UTC_TIMESTAMP(6)),0) AS SIGNED)
             FROM veriq_attempts a JOIN veriq_capacity_reservations r ON r.attempt_id=a.id
             WHERE a.capacity='QUARANTINED' AND r.state='QUARANTINED'",
        ),
        (
            "frozen_pools",
            "SELECT COUNT(*) FROM veriq_capacity_pools WHERE frozen=1",
        ),
        (
            "lease_seconds",
            "SELECT IFNULL(MIN(TIMESTAMPDIFF(SECOND,UTC_TIMESTAMP(6),expires_at)),0) FROM veriq_attempts \
                WHERE capacity='HELD'",
        ),
        (
            "outbox_pending",
            "SELECT COUNT(*) FROM veriq_outbox WHERE state='PENDING'",
        ),
        (
            "delivery_retry",
            "SELECT COUNT(*) FROM veriq_deliveries WHERE state='RETRY' AND deleted=0",
        ),
        (
            "recovery_uncertain",
            "SELECT COUNT(*) FROM veriq_account_security WHERE mail_state='UNKNOWN' AND deleted=0",
        ),
        (
            "outbox_age_seconds",
            "SELECT IFNULL(MAX(TIMESTAMPDIFF(SECOND,created_at,UTC_TIMESTAMP(6))),0) FROM veriq_outbox \
                WHERE state='PENDING'",
        ),
    ] {
        let value: i64 = query_scalar(sql).fetch_one(&mut *db).await?;
        output.push_str(&format!("veriq_{name} {value}\n"));
    }
    Ok(output.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Both scheduler lanes must progress even when every replica can claim a due plan.
    #[tokio::test]
    #[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL with no other scheduler"]
    async fn due_backlog_does_not_starve_sequential_dependencies() -> anyhow::Result<()> {
        let f = run_query::fixture::Fixture::open().await?;
        let mut tx = f.pool.begin().await?;
        for result in ["PASSED", "FAILED"] {
            let (run, previous, _) = f.failed(&mut tx).await?;
            query("UPDATE veriq_plan_runs SET sequential=1 WHERE run_id=?")
                .bind(run)
                .execute(&mut *tx)
                .await?;
            query("UPDATE veriq_attempts SET outcome=? WHERE job_id=?")
                .bind(result)
                .bind(previous)
                .execute(&mut *tx)
                .await?;
            query(
                "INSERT INTO veriq_jobs(workspace_id,public_id,run_id,publication_id,matrix_index,payload,state,\
                    created_by)
                VALUES(?,UUID(),?,?,1,JSON_OBJECT(),'WAITING',?)",
            )
            .bind(f.w)
            .bind(run)
            .bind(f.publication)
            .bind(f.uid)
            .execute(&mut *tx)
            .await?;
        }
        // SKIP overdue plans exercise the real clock and audit without creating unrelated jobs.
        for _ in 0..12 {
            query(
                "INSERT INTO veriq_execution_plans(public_id,workspace_id,publication_id,name,matrix,sequential,
                 zone_name,wall_time,fold_policy,missed_policy,next_at,enabled,created_by,updated_by)
                 SELECT UUID(),workspace_id,publication_id,UUID(),matrix,0,zone_name,wall_time,fold_policy,
                 'SKIP',UTC_TIMESTAMP(6)-INTERVAL 1 DAY,1,created_by,updated_by FROM veriq_execution_plans WHERE id=?",
            )
            .bind(f.plan)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        for _ in 0..3 {
            let (a, b) = tokio::try_join!(veriq_plans::tick(&f.pool), veriq_plans::tick(&f.pool))?;
            assert!(a && b);
        }
        let jobs: Vec<String> = query_scalar(
            "SELECT state FROM veriq_jobs WHERE workspace_id=? AND matrix_index=1 ORDER BY id",
        )
        .bind(f.w)
        .fetch_all(&f.pool)
        .await?;
        let count = |action: &'static str| {
            query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM veriq_audit_events WHERE workspace_id=? AND operation=?",
            )
            .bind(f.w)
            .bind(action)
            .fetch_one(&f.pool)
        };
        let missed = count("plan.missed").await?;
        // Retire only these fixtures so a failed check cannot starve another test.
        query("UPDATE veriq_execution_plans SET enabled=0 WHERE workspace_id=?")
            .bind(f.w)
            .execute(&f.pool)
            .await?;
        query("UPDATE veriq_plan_runs SET sequential=0 WHERE workspace_id=?")
            .bind(f.w)
            .execute(&f.pool)
            .await?;
        assert_eq!(missed, 6);
        assert_eq!(jobs, ["QUEUED", "SKIPPED"]);
        assert_eq!(count("plan.advance").await?, 1);
        assert_eq!(count("plan.skip").await?, 1);
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
    async fn capacity_rechecks_stale_observations_and_freezes_only_confirmed_drift() {
        let url = std::env::var("VERIQ_TEST_DATABASE_URL").unwrap();
        assert!(url.ends_with("_test"));
        let pool = MySqlPool::connect(&url).await.unwrap();
        let key = format!("test:{}", id());
        let pk = query("INSERT INTO veriq_capacity_pools(pool_key,ceiling,occupied) VALUES(?,2,1)")
            .bind(&key)
            .execute(&pool)
            .await
            .unwrap()
            .last_insert_id() as i64;
        assert!(drift_candidates(&pool).await.unwrap().contains(&pk));

        // Another transaction resolves the suspected difference between observation and action.
        let mut change = pool.begin().await.unwrap();
        query("UPDATE veriq_capacity_pools SET occupied=0 WHERE id=?")
            .bind(pk)
            .execute(&mut *change)
            .await
            .unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), freeze_if_drifted(&pool, pk))
                .await
                .unwrap()
                .unwrap(),
            None
        );
        change.commit().await.unwrap();
        assert_eq!(freeze_if_drifted(&pool, pk).await.unwrap(), None);
        assert!(!drift_candidates(&pool).await.unwrap().contains(&pk));

        query("UPDATE veriq_capacity_pools SET occupied=1 WHERE id=?")
            .bind(pk)
            .execute(&pool)
            .await
            .unwrap();
        let (a, b) = tokio::join!(freeze_if_drifted(&pool, pk), freeze_if_drifted(&pool, pk));
        let mut results = [a.unwrap(), b.unwrap()];
        results.sort();
        assert_eq!(results, [None, Some((1, 0))]);
        let state: (i32, i8) =
            sqlx::query_as("SELECT occupied,frozen FROM veriq_capacity_pools WHERE id=?")
                .bind(pk)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(state, (1, 1));
        query("DELETE FROM veriq_capacity_pools WHERE id=? AND pool_key=?")
            .bind(pk)
            .bind(key)
            .execute(&pool)
            .await
            .unwrap();
    }
}

// Keep head locks until the enclosing delivery transaction commits. Each event has at
// most one inbox entry per recipient. A retried delivery must not consume a sequence.
/// Acquire stream heads in a deterministic workspace and account order for overlapping recipient sets.
/// Allocating while holding each head through commit lets a reader advance its watermark without missing
/// a slower transaction with a smaller inbox ID.
async fn sequence_inbox(db: &mut Db, event: i64) -> anyhow::Result<()> {
    query(
        "INSERT INTO veriq_inbox_stream_heads(workspace_id,account_id,last_seq)
        SELECT i.workspace_id,i.account_id,1 FROM veriq_inbox i
        LEFT JOIN veriq_inbox_stream_items s ON s.inbox_id=i.id
        WHERE i.event_id=? AND s.inbox_id IS NULL ORDER BY i.workspace_id,i.account_id
        ON DUPLICATE KEY UPDATE last_seq=veriq_inbox_stream_heads.last_seq+1",
    )
    .bind(event)
    .execute(&mut *db)
    .await?;
    query(
        "INSERT INTO veriq_inbox_stream_items(workspace_id,account_id,seq,inbox_id)
        SELECT i.workspace_id,i.account_id,h.last_seq,i.id FROM veriq_inbox i
        JOIN veriq_inbox_stream_heads h USING(workspace_id,account_id)
        LEFT JOIN veriq_inbox_stream_items s ON s.inbox_id=i.id
        WHERE i.event_id=? AND s.inbox_id IS NULL",
    )
    .bind(event)
    .execute(db)
    .await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn stream_follows_commit_order_across_inverted_inbox_ids() -> anyhow::Result<()> {
    let url = std::env::var("VERIQ_TEST_DATABASE_URL")?;
    assert!(url.ends_with("_test"));
    let pool = MySqlPool::connect(&url).await?;
    let w = query("INSERT INTO veriq_workspaces(public_id,name) VALUES(UUID(),'stream')")
        .execute(&pool)
        .await?
        .last_insert_id() as i64;
    let u = query(
        "INSERT INTO veriq_accounts(public_id,email,password_hash) VALUES(UUID(),UUID(),'unused')",
    )
    .execute(&pool)
    .await?
    .last_insert_id() as i64;
    async fn insert(db: &mut Db, w: i64, u: i64) -> anyhow::Result<i64> {
        let e = query(
            "INSERT INTO veriq_audit_events(public_id,workspace_id,actor,operation,target,request_key)
            VALUES(UUID(),?,'test','complete',UUID(),UUID())",
        )
        .bind(w)
        .execute(&mut *db)
        .await?
        .last_insert_id() as i64;
        query("INSERT INTO veriq_inbox(public_id,workspace_id,event_id,account_id) VALUES(UUID(),?,?,?)")
            .bind(w)
            .bind(e)
            .bind(u)
            .execute(db)
            .await?;
        Ok(e)
    }
    let mut slow = pool.begin().await?;
    let first = insert(&mut slow, w, u).await?;
    let mut fast = pool.begin().await?;
    let second = insert(&mut fast, w, u).await?;
    sequence_inbox(&mut fast, second).await?;
    fast.commit().await?;
    sequence_inbox(&mut slow, first).await?;
    sequence_inbox(&mut slow, first).await?;
    slow.commit().await?;
    let events: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT seq,event_id FROM veriq_inbox_stream_items s
        JOIN veriq_inbox i ON i.id=s.inbox_id WHERE s.workspace_id=? AND s.account_id=? ORDER BY seq",
    )
    .bind(w)
    .bind(u)
    .fetch_all(&pool)
    .await?;
    assert_eq!(events, [(1, second), (2, first)]);
    Ok(())
}

/// Exercise the real inbox loop during a blocked recovery handoff and drain both consumers on stop.
#[tokio::test]
#[ignore = "requires a migrated isolated database and no other workers"]
async fn stalled_smtp_does_not_block_ordered_inbox_delivery() -> anyhow::Result<()> {
    let f = crate::run_query::fixture::Fixture::open().await?;
    let mut app = App::connect().await?;
    app.pool = f.pool.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let mut snap = veriq_settings::Snapshot {
        generation: query_scalar("SELECT generation FROM veriq_config_clock WHERE singleton=1")
            .fetch_one(&f.pool)
            .await?,
        ..Default::default()
    };
    snap.values.insert(
        "SMTP".into(),
        json!({
            "host":"127.0.0.1","port":listener.local_addr()?.port(),"from":"support@example.test"
        })
        .to_string()
        .into(),
    );
    let ctx = veriq_settings::Context {
        pool: f.pool.clone(),
        snapshot: Arc::new(snap),
    };
    query(
        "INSERT INTO veriq_account_security(account_id,mail_requested_at,created_by,updated_by)
            VALUES(?,UTC_TIMESTAMP(6),?,?)",
    )
    .bind(f.uid)
    .bind(f.uid)
    .bind(f.uid)
    .execute(&f.pool)
    .await?;
    let slow = ctx.run(employees::deliver_reset(&app));
    tokio::pin!(slow);
    let socket = tokio::select! {
        result=&mut slow => panic!("unexpected early handoff: {result:?}"),
        socket=tokio::time::timeout(Duration::from_secs(6),listener.accept())=>socket??.0,
    };
    let mut tx = f.pool.begin().await?;
    for _ in 0..100 {
        veriq_audit::record(
            &mut tx,
            f.w,
            "test",
            "complete",
            "test",
            veriq_audit::Keys::Database,
        )
        .await?;
    }
    tx.commit().await?;
    let check = async {
        loop {
            let sent: i64 = query_scalar(
                "SELECT COUNT(*) FROM veriq_outbox WHERE workspace_id=? AND state='SENT'",
            )
            .bind(f.w)
            .fetch_one(&f.pool)
            .await?;
            if sent == 100 {
                break;
            }
            tokio::task::yield_now().await;
        }
        app.shutdown.stop();
        Ok::<_, sqlx::Error>(())
    };
    let delivery = tokio::time::timeout(Duration::from_secs(8), async {
        let (_, _, result) = tokio::join!(
            consume(&app, Lane::Inbox),
            consume(&app, Lane::Inbox),
            check
        );
        result
    });
    tokio::select! {
        result=&mut slow => panic!("SMTP completed before the greeting: {result:?}"),
        result=delivery => result??,
    }
    let seq: Vec<i64> = query_scalar(
        "SELECT seq FROM veriq_inbox_stream_items
        WHERE workspace_id=? AND account_id=? ORDER BY seq",
    )
    .bind(f.w)
    .bind(f.uid)
    .fetch_all(&f.pool)
    .await?;
    assert_eq!(seq, (1..=100).collect::<Vec<_>>());
    drop(socket);
    assert!(slow.await?);
    Ok(())
}
