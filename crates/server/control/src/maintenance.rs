use super::*;
use anyhow::ensure;
use std::process::Stdio;
use tokio::{io::AsyncWriteExt, process::Command};

const DDL: &str = concat!(
    include_str!("../../../../database/mysql/migrations/0001_initial/up.sql"),
    "\n",
    include_str!("../../../../database/mysql/assets.sql"),
    "\n",
    include_str!("../../../../database/mysql/intelligence.sql"),
    "\n",
    include_str!("../../../../database/mysql/identity.sql"),
    "\n",
    include_str!("../../../../database/mysql/delivery.sql"),
    "\n",
    include_str!("../../../../database/mysql/plans.sql")
);
const DEVICE_ACCESS: &str =
    include_str!("../../../../database/mysql/migrations/0002_device_access/up.sql");
const UPLOADS: &str = include_str!("../../../../database/mysql/migrations/0003_uploads/up.sql");
const SOURCE_RECEIPTS: &str =
    include_str!("../../../../database/mysql/migrations/0004_source_receipts/up.sql");
const WORKSPACE_CHANGES: &str =
    include_str!("../../../../database/mysql/migrations/0005_workspace_changes/up.sql");
const REVIEWS: &str =
    include_str!("../../../../database/mysql/migrations/0006_publication_reviews/up.sql");
const GENERATED_CASES: &str =
    include_str!("../../../../database/mysql/migrations/0007_generated_cases/up.sql");
const WORKSPACE_KEYS: &str =
    include_str!("../../../../database/mysql/migrations/0008_workspace_keys/up.sql");
const OBSERVATIONS: &str =
    include_str!("../../../../database/mysql/migrations/0009_client_audit/up.sql");
const NOTIFICATIONS: &str =
    include_str!("../../../../database/mysql/migrations/0010_notifications/up.sql");
const EMPLOYEES: &str = include_str!("../../../../database/mysql/migrations/0011_employees/up.sql");
const MEMBER_ROLES: &str =
    include_str!("../../../../database/mysql/migrations/0012_member_roles/up.sql");
const ROLE_POLICY: &str =
    include_str!("../../../../database/mysql/migrations/0013_role_policy/up.sql");
const SERVICE_ACCOUNTS: &str =
    include_str!("../../../../database/mysql/migrations/0014_service_accounts/up.sql");
const DEVICE_CREDENTIALS: &str =
    include_str!("../../../../database/mysql/migrations/0015_device_credentials/up.sql");
const REQUIREMENT_DOCUMENTS: &str =
    include_str!("../../../../database/mysql/migrations/0016_requirement_documents/up.sql");
const RESOURCE_DRAFTS: &str =
    include_str!("../../../../database/mysql/migrations/0017_resource_drafts/up.sql");
const RESOURCE_VERSIONS: &str =
    include_str!("../../../../database/mysql/migrations/0018_resource_versions/up.sql");
const EXECUTION_BINDINGS: &str =
    include_str!("../../../../database/mysql/migrations/0019_execution_bindings/up.sql");
const FIXTURE_BINDINGS: &str =
    include_str!("../../../../database/mysql/migrations/0020_fixture_bindings/up.sql");
const CONSOLE_PLANS: &str =
    include_str!("../../../../database/mysql/migrations/0021_console_plans/up.sql");
const EXECUTION_TOKENS: &str =
    include_str!("../../../../database/mysql/migrations/0022_execution_tokens/up.sql");
const MANUAL_SOURCES: &str =
    include_str!("../../../../database/mysql/migrations/0023_manual_sources/up.sql");
const DEFECT_DETAILS: &str =
    include_str!("../../../../database/mysql/migrations/0024_defect_details/up.sql");
const EDITOR_QUERIES: &str =
    include_str!("../../../../database/mysql/migrations/0025_editor_queries/up.sql");
const HTTP_SAMPLES: &str =
    include_str!("../../../../database/mysql/migrations/0026_http_preview_samples/up.sql");
const DATABASE_OBSERVATIONS: &str =
    include_str!("../../../../database/mysql/migrations/0027_database_observations/up.sql");
const DATASET_READS: &str =
    include_str!("../../../../database/mysql/migrations/0028_dataset_reads/up.sql");
const WORKSPACE_PROVIDERS: &str =
    include_str!("../../../../database/mysql/migrations/0029_workspace_providers/up.sql");
const ASSISTANT: &str = include_str!("../../../../database/mysql/migrations/0030_assistant/up.sql");
const ASSISTANT_APPROVALS: &str =
    include_str!("../../../../database/mysql/migrations/0031_assistant_approvals/up.sql");
const OFFLINE_PACKAGES: &str =
    include_str!("../../../../database/mysql/migrations/0032_offline_packages/up.sql");
const OFFLINE_UPLOADS: &str =
    include_str!("../../../../database/mysql/migrations/0033_offline_uploads/up.sql");
const DRAFT_TRIALS: &str =
    include_str!("../../../../database/mysql/migrations/0034_draft_trials/up.sql");
const WORKER_ISOLATION: &str =
    include_str!("../../../../database/mysql/migrations/0035_worker_isolation/up.sql");
const ASSISTANT_FILES: &str =
    include_str!("../../../../database/mysql/migrations/0036_assistant_files/up.sql");
const INBOX_STREAM: &str =
    include_str!("../../../../database/mysql/migrations/0037_inbox_stream/up.sql");
const ATTACHMENT_UPLOADS: &str =
    include_str!("../../../../database/mysql/migrations/0038_attachment_uploads/up.sql");
const OFFLINE_LIFECYCLE: &str =
    include_str!("../../../../database/mysql/migrations/0039_offline_lifecycle/up.sql");
const CLAIM_PROGRESS: &str =
    include_str!("../../../../database/mysql/migrations/0040_claim_progress/up.sql");
const EXECUTION_EVIDENCE: &str =
    include_str!("../../../../database/mysql/migrations/0041_execution_evidence/up.sql");
const ATTEMPT_SOURCES: &str =
    include_str!("../../../../database/mysql/migrations/0042_attempt_sources/up.sql");
const MIGRATIONS: [(i64, &str); 47] = [
    (1, DDL),
    (2, DEVICE_ACCESS),
    (3, UPLOADS),
    (4, SOURCE_RECEIPTS),
    (5, WORKSPACE_CHANGES),
    (6, REVIEWS),
    (7, GENERATED_CASES),
    (8, WORKSPACE_KEYS),
    (9, OBSERVATIONS),
    (10, NOTIFICATIONS),
    (11, EMPLOYEES),
    (12, MEMBER_ROLES),
    (13, ROLE_POLICY),
    (14, SERVICE_ACCOUNTS),
    (15, DEVICE_CREDENTIALS),
    (16, REQUIREMENT_DOCUMENTS),
    (17, RESOURCE_DRAFTS),
    (18, RESOURCE_VERSIONS),
    (19, EXECUTION_BINDINGS),
    (20, FIXTURE_BINDINGS),
    (21, CONSOLE_PLANS),
    (22, EXECUTION_TOKENS),
    (23, MANUAL_SOURCES),
    (24, DEFECT_DETAILS),
    (25, EDITOR_QUERIES),
    (26, HTTP_SAMPLES),
    (27, DATABASE_OBSERVATIONS),
    (28, DATASET_READS),
    (29, WORKSPACE_PROVIDERS),
    (30, ASSISTANT),
    (31, ASSISTANT_APPROVALS),
    (32, OFFLINE_PACKAGES),
    (33, OFFLINE_UPLOADS),
    (34, DRAFT_TRIALS),
    (35, WORKER_ISOLATION),
    (36, ASSISTANT_FILES),
    (37, INBOX_STREAM),
    (38, ATTACHMENT_UPLOADS),
    (39, OFFLINE_LIFECYCLE),
    (40, CLAIM_PROGRESS),
    (41, EXECUTION_EVIDENCE),
    (42, ATTEMPT_SOURCES),
    (
        43,
        include_str!("../../../../database/mysql/migrations/0043_analysis/up.sql"),
    ),
    (
        44,
        include_str!("../../../../database/mysql/migrations/0044_workspace_archives/up.sql"),
    ),
    (
        45,
        include_str!("../../../../database/mysql/migrations/0045_session_devices/up.sql"),
    ),
    (
        46,
        include_str!("../../../../database/mysql/migrations/0046_device_login/up.sql"),
    ),
    (
        47,
        include_str!("../../../../database/mysql/migrations/0047_assistant_notifications/up.sql"),
    ),
];
pub async fn migrate(app: &App) -> anyhow::Result<()> {
    let mut db = app.pool.acquire().await?;
    let v: String = query_scalar("SELECT VERSION()").fetch_one(&mut *db).await?;
    ensure!(v.starts_with("8."), "Requires MySQL 8");
    let held: i64 = query_scalar("SELECT GET_LOCK(CONCAT('veriq:',DATABASE()),5)")
        .fetch_one(&mut *db)
        .await?;
    ensure!(held == 1, "Migration locked");
    db.close_on_drop();
    let tables: Vec<String> = query_scalar(
        "SELECT CONVERT(table_name USING utf8mb4) COLLATE utf8mb4_0900_as_cs FROM information_schema.tables WHERE table_schema=DATABASE()",
    )
    .fetch_all(&mut *db)
    .await?;
    for t in &tables {
        ensure!(
            t == "effective_memberships"
                || MIGRATIONS
                    .iter()
                    .any(|(_, sql)| sql.contains(&format!("CREATE TABLE IF NOT EXISTS {t} ("))),
            "Unrecognized table, use an isolated empty database"
        );
    }
    let mut installed = Vec::new();
    if tables.iter().any(|t| t == "schema_versions") {
        installed = sqlx::query_as::<_, (i64, Vec<u8>)>(
            "SELECT version,digest FROM schema_versions ORDER BY version",
        )
        .fetch_all(&mut *db)
        .await?;
    }
    ensure!(installed.len() <= MIGRATIONS.len(), "Unsupported schema");
    for (i, (version, sql)) in MIGRATIONS.into_iter().enumerate() {
        if let Some((v, hash)) = installed.get(i) {
            ensure!(
                *v == version && hash == &digest(sql),
                "Migration checksum mismatch"
            );
            continue;
        }
        sqlx::raw_sql(sql).execute(&mut *db).await?;
        query("INSERT INTO schema_versions(version,digest) VALUES(?,?)")
            .bind(version)
            .bind(digest(sql))
            .execute(&mut *db)
            .await?;
    }
    Ok(())
}
pub async fn doctor(app: &App) -> anyhow::Result<()> {
    let installed = sqlx::query_as::<_, (i64, Vec<u8>)>(
        "SELECT version,digest FROM schema_versions ORDER BY version",
    )
    .fetch_all(&app.pool)
    .await?;
    ensure!(
        installed == MIGRATIONS.map(|(v, sql)| (v, digest(sql))),
        "Unverified migration"
    );
    let n: i64 = query_scalar(
        "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE()",
    )
    .fetch_one(&app.pool)
    .await?;
    ensure!(
        n as usize
            == 1 + MIGRATIONS
                .iter()
                .map(|(_, sql)| sql.matches("CREATE TABLE IF NOT EXISTS").count())
                .sum::<usize>(),
        "Table inventory mismatch"
    );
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
            == "fde38106d31176f23f6d58a874f1217378bc957b3c90441e7481d173d2ac617e",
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
    let mut revocations = app.pool.begin().await?;
    let stopped = plan_tokens::reconcile(&mut revocations)
        .await
        .map_err(|_| anyhow::anyhow!("plan grant check failed"))?;
    revocations.commit().await?;
    let mut tx = app.pool.begin().await?;
    // The locked rows are the shard lease. A process failure rolls back the whole batch.
    let expired=query("SELECT id,workspace_id,public_id,phase,job_id FROM attempts WHERE (capacity='HELD' OR phase='SETTLING') AND expires_at<=UTC_TIMESTAMP(6) ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED").fetch_all(&mut *tx).await?;
    for row in &expired {
        let pk: i64 = row.get("id");
        if row.get::<String, _>("phase") == "SETTLING" {
            query("UPDATE attempts SET phase='CLOSED',outcome='INCOMPLETE',evidence='INCOMPLETE' WHERE id=?").bind(pk).execute(&mut *tx).await?;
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
    for (table, assignment) in [
        (
            "workspace_generations",
            "result=JSON_OBJECT('errorCode','AI_GENERATION_EXPIRED')",
        ),
        ("assistant_turns", "error_code='AI_GENERATION_EXPIRED'"),
    ] {
        let due = "state='RUNNING' AND deadline<=UTC_TIMESTAMP(6)";
        let ids: Vec<i64> = query_scalar(&format!(
            "SELECT id FROM {table} WHERE {due} ORDER BY deadline LIMIT 32"
        ))
        .fetch_all(pool)
        .await?;
        for key in ids {
            query(&format!("UPDATE {table} FORCE INDEX (PRIMARY) SET state='FAILED',{assignment} WHERE id=? AND {due}")).bind(key).execute(pool).await?;
        }
    }
    Ok(())
}

pub async fn worker(app: &App) -> anyhow::Result<bool> {
    if evidence::attempts::collect(&app.pool).await.is_err() {
        tracing::warn!(target:"veriq",event="evidence.collection_failed");
    }
    if reports::document::poll(&app.pool).await.is_err() {
        tracing::warn!(target:"veriq",event="report.poll_failed");
    }
    if expire_model_calls(&app.pool).await.is_err() {
        tracing::warn!(target:"veriq",event="agent.expiry_failed");
    }
    if providers::assistant::tasks::poll(app).await.is_err() {
        tracing::warn!(target:"veriq",event="agent.poll_failed");
    }
    if tables::cleanup(&app.pool).await.is_err() {
        tracing::warn!(target:"veriq",event="editor.cleanup_failed");
    }
    if attachment_uploads::expire(&app.pool).await.is_err() {
        tracing::warn!(target:"veriq",event="attachment.cleanup_failed");
    }
    if uploads::cleanup(app).await.is_err() {
        tracing::warn!(target:"veriq",event="upload.cleanup_failed");
    }
    let recovery = employees::deliver_reset(app).await.unwrap_or_else(|_| {
        tracing::error!(target:"veriq",event="recovery.unavailable");
        false
    });
    let delivered = veriq_delivery::deliver(&app.pool)
        .await
        .unwrap_or_else(|_| {
            tracing::error!(target:"veriq",event="delivery.unavailable");
            false
        });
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
