use super::*;
use anyhow::ensure;
use std::process::Stdio;
use tokio::{io::AsyncWriteExt, process::Command};

pub async fn doctor(app: &App) -> anyhow::Result<()> {
    migrations::verify(&app.pool).await?;
    // Verify the grants projection, including its predicate. Column inspection
    // alone would not detect replacing the view with a more permissive one.
    let valid_view:i64=query_scalar("SELECT COUNT(*) FROM information_schema.views WHERE table_schema=DATABASE()
        AND table_name='effective_memberships' AND security_type='INVOKER'
        AND SHA2(REPLACE(view_definition,CONCAT(CHAR(96),DATABASE(),CHAR(96),'.'),''),256)='b1d4937e86893030d9ceb62b976a43ee0144647615bbfd7c87e07467f94744b1'")
        .fetch_one(&app.pool).await?;
    ensure!(valid_view == 1, "Authorization view mismatch");
    // Hash the live column definitions as well as the migration ledger. Recreate
    // the reference only on a freshly migrated MySQL 8.4 instance with:
    // mysql -N -r <schema> < database/mysql/column-inventory.sql | sha256sum
    // Compare against the upgrade path before accepting a new reference.
    let columns: Vec<String> = query_scalar(include_str!(
        "../../../../database/mysql/column-inventory.sql"
    ))
    .fetch_all(&app.pool)
    .await?;
    let mut hasher = Sha256::new();
    for column in columns {
        hasher.update(column.as_bytes());
        hasher.update(b"\n");
    }
    ensure!(
        hex::encode(hasher.finalize())
            == "00e07f2e61366ad73187342b2474b14be2bb121673c392cc2f68e39f47f93603",
        "Column inventory mismatch"
    );
    app.store.ready().await?;
    Ok(())
}
async fn compile(source: &str, editor: bool) -> anyhow::Result<Value> {
    use tokio::io::AsyncReadExt;
    let mut script = PathBuf::from(
        std::env::var("VERIQ_COMPILER")
            .unwrap_or_else(|_| "packages/compiler/src/control.mjs".into()),
    );
    if editor {
        script.set_file_name("editor.mjs");
    }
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
pub async fn compiler(app: &App) -> anyhow::Result<bool> {
    let mut tx = app.pool.begin().await?;
    // Lock a short-lived admission mutex. No SQL connection is held during Node execution.
    query("SELECT id FROM schema_versions WHERE version=1 FOR UPDATE")
        .fetch_one(&mut *tx)
        .await?;
    let active: i64 = query_scalar(
        "SELECT COUNT(*) FROM compilations WHERE state='COMPILING' AND deadline>UTC_TIMESTAMP(6)",
    )
    .fetch_one(&mut *tx)
    .await?;
    if active >= 2 {
        return Ok(false);
    }
    let Some(row)=query("SELECT c.*,EXISTS(SELECT 1 FROM draft_validations v WHERE v.workspace_id=c.workspace_id AND v.compilation_id=c.id) AS editor FROM compilations c WHERE (c.state='QUEUED' OR (c.state='COMPILING' AND c.deadline<=UTC_TIMESTAMP(6))) AND NOT EXISTS(SELECT 1 FROM compilations x WHERE x.workspace_id=c.workspace_id AND x.state='COMPILING' AND x.deadline>UTC_TIMESTAMP(6)) ORDER BY c.id LIMIT 1 FOR UPDATE SKIP LOCKED").fetch_optional(&mut *tx).await? else{return Ok(false)};
    let pk: i64 = row.get("id");
    let next = row.get::<i64, _>("fence") + 1;
    let w: i64 = row.get("workspace_id");
    let uid: i64 = row.get("created_by");
    query("UPDATE compilations SET state='COMPILING',deadline=UTC_TIMESTAMP(6)+INTERVAL 120 SECOND,fence=? WHERE id=?").bind(next).bind(pk).execute(&mut *tx).await?;
    tx.commit().await?;
    let source: String = row.get("source");
    let editor: bool = row.try_get("editor")?;
    let started = std::time::Instant::now();
    let output = compile(&source, editor)
        .await
        .unwrap_or_else(|_| json!({"diagnostics":["COMPILER_UNAVAILABLE"]}));
    tracing::info!(target:"veriq",source="compiler",event="compile.finished",proc_time=started.elapsed().as_secs_f64(),editor);
    if editor {
        return resources::compiler::finish(app, &row, next, output).await;
    }
    let mut tx = app.pool.begin().await?;
    let allowed=query("SELECT m.id FROM effective_memberships m JOIN accounts a ON m.account_id=a.id JOIN workspaces w ON w.id=m.workspace_id WHERE m.workspace_id=? AND m.account_id=? AND JSON_CONTAINS(m.permissions,JSON_QUOTE('edit')) AND m.deleted=0 AND a.deleted=0 AND w.deleted=0 AND NOT EXISTS(SELECT 1 FROM account_security sec WHERE sec.account_id=a.id AND sec.disabled=1 FOR SHARE) FOR SHARE").bind(w).bind(uid).fetch_optional(&mut *tx).await?.is_some();
    let current=query("SELECT * FROM compilations WHERE id=? AND fence=? AND state='COMPILING' AND deadline>UTC_TIMESTAMP(6) FOR UPDATE").bind(pk).bind(next).fetch_optional(&mut *tx).await?;
    let Some(current) = current else {
        return Ok(false);
    };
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
        let mut inventory = output["inventory"].clone();
        inventory["reviewSha256"] = json!(approved);
        inventory["engineId"] = json!(engine);
        inventory["inputSha256"] = json!(hex::encode(digest(&source)));
        let deps: Vec<String> = serde_json::from_value(current.get("dependencies"))?;
        sqlx::raw_sql("SAVEPOINT seal").execute(&mut *tx).await?;
        let inserted=query("INSERT INTO publications(workspace_id,public_id,compilation_id,revision,title,script,digest,inventory,frozen,resource_key,timeout_ms,engine,created_by) SELECT workspace_id,?,id,1,title,?,?,?,JSON_ARRAY(),resource_key,timeout_ms,engine,created_by FROM compilations WHERE id=?").bind(&publication).bind(script).bind(digest(script)).bind(inventory).bind(pk).execute(&mut *tx).await?.last_insert_id() as i64;
        match veriq_assets::seal(&mut tx, w, uid, inserted, &deps).await {
            Ok(frozen) => {
                query("UPDATE publications SET frozen=? WHERE id=?")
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
    let changed=query("UPDATE compilations SET state=?,diagnostics=? WHERE id=? AND fence=? AND deadline>UTC_TIMESTAMP(6)").bind(state).bind(diagnostics).bind(pk).bind(next).execute(&mut *tx).await?;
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

pub async fn sweep(app: &App) -> anyhow::Result<bool> {
    let planned = veriq_plans::tick(&app.pool).await?;
    if app.stopping() {
        return Ok(planned);
    }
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
    let expired=query("SELECT id,workspace_id,public_id,phase,job_id FROM attempts WHERE (capacity='HELD' OR phase='SETTLING') AND expires_at<=UTC_TIMESTAMP(6) ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED").fetch_all(&mut *tx).await?;
    for row in &expired {
        let pk: i64 = row.get("id");
        if row.get::<String, _>("phase") == "SETTLING" {
            query("UPDATE attempts SET phase='CLOSED',closed_at=COALESCE(closed_at,UTC_TIMESTAMP(6)),outcome='INCOMPLETE',evidence='INCOMPLETE' WHERE id=?").bind(pk).execute(&mut *tx).await?;
            query("UPDATE jobs SET state='CLOSED' WHERE id=?")
                .bind(row.get::<i64, _>("job_id"))
                .execute(&mut *tx)
                .await?;
        } else {
            query(
                "UPDATE attempts SET capacity='QUARANTINED',phase='STOPPING',cancel=1 WHERE id=?",
            )
            .bind(pk)
            .execute(&mut *tx)
            .await?;
            query("UPDATE capacity_reservations SET state='QUARANTINED' WHERE attempt_id=? AND state='HELD'").bind(pk).execute(&mut *tx).await?;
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
        "SELECT p.id FROM capacity_pools p WHERE p.frozen=0 AND p.deleted=0
        AND p.occupied<>(SELECT COUNT(*) FROM capacity_reservations r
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
        "SELECT occupied FROM capacity_pools WHERE id=? AND frozen=0 AND deleted=0 FOR UPDATE SKIP LOCKED")
        .bind(pool_id).fetch_optional(&mut *tx).await?;
    let Some(occupied) = occupied else {
        tx.commit().await?;
        return Ok(None);
    };
    let held: i64 = query_scalar(
        "SELECT COUNT(*) FROM capacity_reservations
        WHERE pool_id=? AND state IN ('HELD','QUARANTINED')",
    )
    .bind(pool_id)
    .fetch_one(&mut *tx)
    .await?;
    let drifted = i64::from(occupied) != held;
    if drifted {
        query("UPDATE capacity_pools SET frozen=1 WHERE id=?")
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
        "SELECT id FROM assistant_turns
        WHERE state='RUNNING' AND deadline<=UTC_TIMESTAMP(6) ORDER BY deadline LIMIT 32",
    )
    .fetch_all(pool)
    .await?;
    for key in ids {
        query(
            "UPDATE assistant_turns FORCE INDEX (PRIMARY)
            SET state='FAILED',error_code='AI_GENERATION_EXPIRED'
            WHERE id=? AND state='RUNNING' AND deadline<=UTC_TIMESTAMP(6)",
        )
        .bind(key)
        .execute(pool)
        .await?;
    }
    Ok(())
}

pub async fn worker(app: &App) -> anyhow::Result<bool> {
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
    step!(reports::archive::poll(&app.pool), "archive.queue_failed");
    step!(reports::document::poll(&app.pool), "report.poll_failed");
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
    if app.stopping() {
        return Ok(false);
    }
    let mut tx = app.pool.begin().await?;
    let Some(row)=query("SELECT id,event_id,workspace_id FROM outbox WHERE state='PENDING' AND next_at<=UTC_TIMESTAMP(6) ORDER BY next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED").fetch_optional(&mut *tx).await? else{return Ok(delivered||recovery)};
    query("INSERT INTO inbox(public_id,workspace_id,event_id,account_id) SELECT UUID(),m.workspace_id,?,m.account_id FROM effective_memberships m WHERE m.workspace_id=? AND m.deleted=0 AND EXISTS(SELECT 1 FROM audit_events e WHERE e.id=? AND e.operation IN ('run.create','PUBLISHED','FAILED','attempt.expired','complete','device.revoke','offline.report')) ON DUPLICATE KEY UPDATE id=inbox.id").bind(row.get::<i64,_>("event_id")).bind(row.get::<i64,_>("workspace_id")).bind(row.get::<i64,_>("event_id")).execute(&mut *tx).await?;
    sequence_inbox(&mut tx, row.get("event_id")).await?;
    query("UPDATE outbox SET state='SENT' WHERE id=?")
        .bind(row.get::<i64, _>("id"))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}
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
    let counters=query("SHOW GLOBAL STATUS WHERE Variable_name IN ('Innodb_row_lock_waits','Innodb_row_lock_time')").fetch_all(&mut *db).await?;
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
    let deadlocks = query_scalar::<_,i64>("SELECT CAST(COUNT AS SIGNED) FROM information_schema.INNODB_METRICS WHERE NAME='lock_deadlocks' AND STATUS='enabled'")
        .fetch_optional(&mut *db).await;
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
            "SELECT COUNT(*) FROM jobs WHERE state='QUEUED'",
        ),
        (
            "occupied",
            "SELECT COUNT(*) FROM attempts WHERE capacity='HELD'",
        ),
        (
            "quarantined",
            "SELECT COUNT(*) FROM attempts WHERE capacity='QUARANTINED'",
        ),
        (
            // A reservation changes state once on entry to quarantine. Attempt
            // edits and operator inspection must not reset this clock.
            "quarantine_age_seconds",
            "SELECT CAST(COALESCE(TIMESTAMPDIFF(SECOND,MIN(r.updated_at),UTC_TIMESTAMP(6)),0) AS SIGNED)
             FROM attempts a JOIN capacity_reservations r ON r.attempt_id=a.id
             WHERE a.capacity='QUARANTINED' AND r.state='QUARANTINED'",
        ),
        (
            "frozen_pools",
            "SELECT COUNT(*) FROM capacity_pools WHERE frozen=1",
        ),
        (
            "lease_seconds",
            "SELECT IFNULL(MIN(TIMESTAMPDIFF(SECOND,UTC_TIMESTAMP(6),expires_at)),0) FROM attempts WHERE capacity='HELD'",
        ),
        (
            "outbox_age_seconds",
            "SELECT IFNULL(MAX(TIMESTAMPDIFF(SECOND,created_at,UTC_TIMESTAMP(6))),0) FROM outbox WHERE state='PENDING'",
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

    #[tokio::test]
    #[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
    async fn capacity_rechecks_stale_observations_and_freezes_only_confirmed_drift() {
        let url = std::env::var("VERIQ_TEST_DATABASE_URL").unwrap();
        assert!(url.ends_with("_test"));
        let pool = MySqlPool::connect(&url).await.unwrap();
        let key = format!("test:{}", id());
        let pk = query("INSERT INTO capacity_pools(pool_key,ceiling,occupied) VALUES(?,2,1)")
            .bind(&key)
            .execute(&pool)
            .await
            .unwrap()
            .last_insert_id() as i64;
        assert!(drift_candidates(&pool).await.unwrap().contains(&pk));

        // Another transaction resolves the suspected difference between observation and action.
        let mut change = pool.begin().await.unwrap();
        query("UPDATE capacity_pools SET occupied=0 WHERE id=?")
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

        query("UPDATE capacity_pools SET occupied=1 WHERE id=?")
            .bind(pk)
            .execute(&pool)
            .await
            .unwrap();
        let (a, b) = tokio::join!(freeze_if_drifted(&pool, pk), freeze_if_drifted(&pool, pk));
        let mut results = [a.unwrap(), b.unwrap()];
        results.sort();
        assert_eq!(results, [None, Some((1, 0))]);
        let state: (i32, i8) =
            sqlx::query_as("SELECT occupied,frozen FROM capacity_pools WHERE id=?")
                .bind(pk)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(state, (1, 1));
        query("DELETE FROM capacity_pools WHERE id=? AND pool_key=?")
            .bind(pk)
            .bind(key)
            .execute(&pool)
            .await
            .unwrap();
    }
}

// Keep head locks until the enclosing delivery transaction commits. Each event has at
// most one inbox entry per recipient. A retried delivery must not consume a sequence.
async fn sequence_inbox(db: &mut Db, event: i64) -> anyhow::Result<()> {
    query(
        "INSERT INTO inbox_stream_heads(workspace_id,account_id,last_seq)
        SELECT i.workspace_id,i.account_id,1 FROM inbox i
        LEFT JOIN inbox_stream_items s ON s.inbox_id=i.id
        WHERE i.event_id=? AND s.inbox_id IS NULL ORDER BY i.workspace_id,i.account_id
        ON DUPLICATE KEY UPDATE last_seq=inbox_stream_heads.last_seq+1",
    )
    .bind(event)
    .execute(&mut *db)
    .await?;
    query(
        "INSERT INTO inbox_stream_items(workspace_id,account_id,seq,inbox_id)
        SELECT i.workspace_id,i.account_id,h.last_seq,i.id FROM inbox i
        JOIN inbox_stream_heads h USING(workspace_id,account_id)
        LEFT JOIN inbox_stream_items s ON s.inbox_id=i.id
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
    let w = query("INSERT INTO workspaces(public_id,name) VALUES(UUID(),'stream')")
        .execute(&pool)
        .await?
        .last_insert_id() as i64;
    let u =
        query("INSERT INTO accounts(public_id,email,password_hash) VALUES(UUID(),UUID(),'unused')")
            .execute(&pool)
            .await?
            .last_insert_id() as i64;
    async fn insert(db: &mut Db, w: i64, u: i64) -> anyhow::Result<i64> {
        let e = query(
            "INSERT INTO audit_events(public_id,workspace_id,actor,operation,target,request_key)
            VALUES(UUID(),?,'test','complete',UUID(),UUID())",
        )
        .bind(w)
        .execute(&mut *db)
        .await?
        .last_insert_id() as i64;
        query("INSERT INTO inbox(public_id,workspace_id,event_id,account_id) VALUES(UUID(),?,?,?)")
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
        "SELECT seq,event_id FROM inbox_stream_items s
        JOIN inbox i ON i.id=s.inbox_id WHERE s.workspace_id=? AND s.account_id=? ORDER BY seq",
    )
    .bind(w)
    .bind(u)
    .fetch_all(&pool)
    .await?;
    assert_eq!(events, [(1, second), (2, first)]);
    Ok(())
}
