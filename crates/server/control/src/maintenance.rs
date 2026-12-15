use super::*;
use anyhow::ensure;
use argon2::{Argon2, PasswordHasher, password_hash::SaltString};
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
const MIGRATIONS: [(i64, &str); 11] = [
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
];
pub async fn migrate(app: &App) -> anyhow::Result<()> {
    let mut db = app.pool.acquire().await?;
    let v: String = query_scalar("SELECT VERSION()").fetch_one(&mut *db).await?;
    ensure!(v.starts_with("8.4."), "Requires MySQL 8.4");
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
            MIGRATIONS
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
            == MIGRATIONS
                .iter()
                .map(|(_, sql)| sql.matches("CREATE TABLE IF NOT EXISTS").count())
                .sum::<usize>(),
        "Table inventory mismatch"
    );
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
            == "6c7ff5abdcd7f7250dac1d99c0539f9f9119bb51f2555086ec8f583855479462",
        "Column inventory mismatch"
    );
    app.store.ready().await?;
    Ok(())
}
pub async fn bootstrap(app: &App, email: &str) -> anyhow::Result<Value> {
    doctor(app).await?;
    let password = std::env::var("VERIQ_ADMIN_PASSWORD")?;
    ensure!(
        email.contains('@')
            && email.len() <= 255
            && password.trim().chars().count() >= 12
            && password.len() <= 512,
        "Invalid administrator"
    );
    let hash = Argon2::default()
        .hash_password(
            password.as_bytes(),
            &SaltString::generate(&mut rand::rngs::OsRng),
        )
        .map_err(|_| anyhow::anyhow!("hashing failed"))?
        .to_string();
    let mut tx = app.pool.begin().await?;
    query("SELECT id FROM schema_versions WHERE version=1 FOR UPDATE")
        .fetch_one(&mut *tx)
        .await?;
    let n: i64 = query_scalar("SELECT COUNT(*) FROM accounts")
        .fetch_one(&mut *tx)
        .await?;
    ensure!(n == 0, "Already initialized");
    let uid = id();
    let wid = id();
    let account = query("INSERT INTO accounts(public_id,email,password_hash) VALUES(?,?,?)")
        .bind(&uid)
        .bind(email.to_lowercase())
        .bind(hash)
        .execute(&mut *tx)
        .await?
        .last_insert_id();
    query("INSERT INTO account_profiles(account_id,system_admin,created_by) VALUES(?,1,?)")
        .bind(account)
        .bind(account)
        .execute(&mut *tx)
        .await?;
    let workspace = query("INSERT INTO workspaces(public_id,name,created_by) VALUES(?,'VeriQ',?)")
        .bind(&wid)
        .bind(account)
        .execute(&mut *tx)
        .await?
        .last_insert_id();
    query("INSERT INTO memberships(account_id,workspace_id,role,created_by) VALUES(?,?,'ADMIN',?)")
        .bind(account)
        .bind(workspace)
        .bind(account)
        .execute(&mut *tx)
        .await?;
    audit(&mut tx, workspace as i64, &uid, "bootstrap", &wid, &id())
        .await
        .map_err(|_| anyhow::anyhow!("audit failed"))?;
    tx.commit().await?;
    Ok(json!({"accountId":uid,"workspaceId":wid}))
}
async fn compile(source: &str) -> anyhow::Result<Value> {
    let script = std::env::var("VERIQ_COMPILER")
        .unwrap_or_else(|_| "packages/compiler/src/control.mjs".into());
    let mut child = Command::new(std::env::var_os("VERIQ_NODE").unwrap_or_else(|| "node".into()))
        .args(["--max-old-space-size=384", &script])
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(source.as_bytes())
        .await?;
    let out = tokio::time::timeout(Duration::from_secs(90), child.wait_with_output()).await??;
    ensure!(
        out.status.success() && out.stdout.len() <= 1048576,
        "Compiler output rejected"
    );
    let v: Value = serde_json::from_slice(&out.stdout)?;
    Ok(v)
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
    let Some(row)=query("SELECT c.* FROM compilations c WHERE (c.state='QUEUED' OR (c.state='COMPILING' AND c.deadline<=UTC_TIMESTAMP(6))) AND NOT EXISTS(SELECT 1 FROM compilations x WHERE x.workspace_id=c.workspace_id AND x.state='COMPILING' AND x.deadline>UTC_TIMESTAMP(6)) ORDER BY c.id LIMIT 1 FOR UPDATE SKIP LOCKED").fetch_optional(&mut *tx).await? else{return Ok(false)};
    let pk: i64 = row.get("id");
    let next = row.get::<i64, _>("fence") + 1;
    let w: i64 = row.get("workspace_id");
    let uid: i64 = row.get("created_by");
    query("UPDATE compilations SET state='COMPILING',deadline=UTC_TIMESTAMP(6)+INTERVAL 120 SECOND,fence=? WHERE id=?").bind(next).bind(pk).execute(&mut *tx).await?;
    tx.commit().await?;
    let source: String = row.get("source");
    let output = compile(&source)
        .await
        .unwrap_or_else(|_| json!({"diagnostics":["COMPILER_UNAVAILABLE"]}));
    let mut tx = app.pool.begin().await?;
    let allowed=query("SELECT m.id FROM memberships m JOIN accounts a ON m.account_id=a.id JOIN workspaces w ON w.id=m.workspace_id WHERE m.workspace_id=? AND m.account_id=? AND m.role IN ('ADMIN','EDITOR') AND m.deleted=0 AND a.deleted=0 AND w.deleted=0 AND NOT EXISTS(SELECT 1 FROM account_security sec WHERE sec.account_id=a.id AND sec.disabled=1 FOR SHARE) FOR SHARE").bind(w).bind(uid).fetch_optional(&mut *tx).await?.is_some();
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
    Ok(planned || !expired.is_empty())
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

pub async fn worker(app: &App) -> anyhow::Result<bool> {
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
    query("INSERT INTO inbox(public_id,workspace_id,event_id,account_id) SELECT UUID(),m.workspace_id,?,m.account_id FROM memberships m WHERE m.workspace_id=? AND m.deleted=0 AND EXISTS(SELECT 1 FROM audit_events e WHERE e.id=? AND e.operation IN ('run.create','PUBLISHED','FAILED','attempt.expired','complete','device.revoke','offline.report')) ON DUPLICATE KEY UPDATE id=inbox.id").bind(row.get::<i64,_>("event_id")).bind(row.get::<i64,_>("workspace_id")).bind(row.get::<i64,_>("event_id")).execute(&mut *tx).await?;
    query("UPDATE outbox SET state='SENT' WHERE id=?")
        .bind(row.get::<i64, _>("id"))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}
pub(super) async fn metrics(db: &mut Db, uid: i64) -> Result<Response> {
    // Never grant global installation metrics to an administrator of only one workspace.
    let count:i64=query_scalar("SELECT COUNT(*) FROM workspaces w WHERE w.deleted=0 AND NOT EXISTS(SELECT 1 FROM memberships m WHERE m.workspace_id=w.id AND account_id=? AND role='ADMIN' AND m.deleted=0)").bind(uid).fetch_one(&mut *db).await?;
    checked(count == 0, FORBIDDEN)?;
    let mut output = String::new();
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
