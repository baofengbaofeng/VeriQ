//! Explicit maintenance of one acknowledged attempt. No automatic expiry of
//! quarantined, incomplete, unconfirmed or referenced execution evidence.
use super::*;
use anyhow::ensure;

struct Plan {
    attempt: i64,
    workspace: i64,
    keys: Vec<(String, i64, Vec<u8>)>,
    fingerprint: String,
    state: String,
}

async fn inspect(
    db: &mut Db,
    aid: &str,
    receipt: &str,
    days: u32,
    store: &str,
) -> anyhow::Result<Plan> {
    let row=query("SELECT a.id,a.workspace_id,a.evidence,c.created_at<=UTC_TIMESTAMP(6)-INTERVAL ? DAY AS aged
        FROM veriq_attempts a JOIN veriq_completion_receipts c ON c.attempt_id=a.id AND c.workspace_id=a.workspace_id
        WHERE a.public_id=? AND c.public_id=? AND a.deleted=0 AND c.deleted=0
        AND a.phase='CLOSED' AND a.capacity='RELEASED' FOR UPDATE")
        .bind(days).bind(aid).bind(receipt).fetch_one(&mut *db).await?;
    let attempt: i64 = row.get("id");
    let workspace: i64 = row.get("workspace_id");
    let state: String = row.get("evidence");
    ensure!(
        matches!(state.as_str(), "ACKNOWLEDGED" | "RETIRING" | "RETIRED"),
        "Evidence is not settled"
    );
    ensure!(
        row.get::<i64, _>("aged") == 1,
        "Retention period not reached"
    );
    // Writers of a new defect/retest take a shared lock on this same attempt
    // and refuse the transition once this transaction has marked it retiring.
    let pinned: i64 = query_scalar(
        "SELECT CAST(EXISTS(SELECT 1 FROM veriq_defects WHERE attempt_id=? AND deleted=0)
        OR EXISTS(SELECT 1 FROM veriq_retests WHERE attempt_id=? AND deleted=0)
        OR EXISTS(SELECT 1 FROM veriq_uploads WHERE attempt_id=? AND sealed=0 AND deleted=0) AS SIGNED)",
    )
    .bind(attempt)
    .bind(attempt)
    .bind(attempt)
    .fetch_one(&mut *db)
    .await?;
    ensure!(pinned == 0, "Evidence is referenced or in transit");
    let keys: Vec<(String, i64, Vec<u8>)> = sqlx::query_as(
        "SELECT object_key,size_bytes,digest FROM veriq_artifacts
        WHERE workspace_id=? AND attempt_id=? AND deleted=? ORDER BY id FOR UPDATE",
    )
    .bind(workspace)
    .bind(attempt)
    .bind(state == "RETIRED")
    .fetch_all(&mut *db)
    .await?;
    ensure!(!keys.is_empty(), "No verified evidence");
    for (key, _, sha) in &keys {
        ensure!(
            *key == format!("{workspace}/{aid}/{}", hex::encode(sha)),
            "Unexpected object ownership"
        );
        let other = query(
            "SELECT id FROM veriq_artifacts WHERE object_key=? AND attempt_id<>? AND deleted=0 \
                LIMIT 1 FOR SHARE",
        )
        .bind(key)
        .bind(attempt)
        .fetch_optional(&mut *db)
        .await?;
        ensure!(other.is_none(), "Object is shared");
    }
    let fingerprint = hex::encode(digest(
        json!([workspace, aid, receipt, days, store, keys]).to_string(),
    ));
    if state != "ACKNOWLEDGED" {
        ensure!(
            query(
                "SELECT id FROM veriq_audit_events WHERE workspace_id=? AND operation='evidence.retiring'
            AND target=? AND request_key=? AND deleted=0 FOR SHARE"
            )
            .bind(workspace)
            .bind(aid)
            .bind(&fingerprint)
            .fetch_optional(db)
            .await?
            .is_some(),
            "Retirement parameters changed"
        );
    }
    Ok(Plan {
        attempt,
        workspace,
        keys,
        fingerprint,
        state,
    })
}

/// The privileged maintenance CLI requires the original attempt and receipt.
/// Preview is the default. On restart, repeat the identical operation.
pub async fn retire_evidence(
    app: &App,
    aid: &str,
    receipt: &str,
    days: u32,
    apply: bool,
) -> anyhow::Result<Value> {
    ensure!((1..=36500).contains(&days), "Invalid retention period");
    for value in [aid, receipt] {
        ensure!(
            Uuid::parse_str(value)?.to_string() == value,
            "Invalid identity"
        );
    }
    doctor(app).await?;
    let store = match &app.store {
        storage::Store::Local(root) => format!("file:{}", root.canonicalize()?.display()),
        #[cfg(feature = "s3")]
        storage::Store::Bucket(_) => format!(
            "s3:{}/{}",
            std::env::var("AWS_ENDPOINT")?,
            std::env::var("VERIQ_S3_BUCKET")?
        ),
    };
    let mut tx = app.pool.begin().await?;
    let plan = inspect(&mut tx, aid, receipt, days, &store).await?;
    tx.commit().await?;
    let summary = |state: &str| {
        json!({"attemptId":aid,"receipt":receipt,"state":state,"days":days,
        "files":plan.keys.len(),"bytes":plan.keys.iter().map(|(_,n,_)|n).sum::<i64>()})
    };
    if plan.state == "RETIRED" {
        return Ok(summary("RETIRED"));
    }
    if plan.state == "ACKNOWLEDGED" {
        // Detect a misconfigured backend before committing the intent. Never
        // hold the attempt or a database connection while accessing objects.
        for (key, size, sha) in &plan.keys {
            let bytes = app
                .store
                .get(key)
                .await
                .map_err(|_| anyhow::anyhow!("Missing evidence"))?;
            let expected = sha.clone();
            ensure!(
                bytes.len() as i64 == *size
                    && tokio::task::spawn_blocking(move || digest(bytes) == expected).await?,
                "Evidence mismatch"
            );
        }
        if !apply {
            return Ok(summary("ELIGIBLE"));
        }
        let mut tx = app.pool.begin().await?;
        let fresh = inspect(&mut tx, aid, receipt, days, &store).await?;
        ensure!(fresh.fingerprint == plan.fingerprint, "Evidence changed");
        if fresh.state == "ACKNOWLEDGED" {
            query("UPDATE veriq_attempts SET evidence='RETIRING' WHERE id=?")
                .bind(plan.attempt)
                .execute(&mut *tx)
                .await?;
            record(&mut tx, &plan, aid, "evidence.retiring").await?;
        }
        tx.commit().await?;
        if fresh.state == "RETIRED" {
            return Ok(summary("RETIRED"));
        }
    } else if !apply {
        return Ok(summary("RETIRING"));
    }
    for (key, _, _) in &plan.keys {
        app.store
            .remove_object(key)
            .await
            .map_err(|_| anyhow::anyhow!("Removal interrupted, retry with the same parameters"))?;
    }
    let mut tx = app.pool.begin().await?;
    let current = inspect(&mut tx, aid, receipt, days, &store).await?;
    ensure!(
        current.fingerprint == plan.fingerprint,
        "Retirement intent changed"
    );
    if current.state == "RETIRING" {
        query("UPDATE veriq_artifacts SET deleted=1 WHERE attempt_id=? AND deleted=0")
            .bind(plan.attempt)
            .execute(&mut *tx)
            .await?;
        query("UPDATE veriq_attempts SET evidence='RETIRED' WHERE id=?")
            .bind(plan.attempt)
            .execute(&mut *tx)
            .await?;
        record(&mut tx, &plan, aid, "evidence.retired").await?;
    } else {
        ensure!(current.state == "RETIRED", "Retirement intent lost");
    }
    tx.commit().await?;
    Ok(summary("RETIRED"))
}

async fn record(db: &mut Db, plan: &Plan, aid: &str, operation: &str) -> anyhow::Result<()> {
    audit(
        db,
        plan.workspace,
        "maintenance",
        operation,
        aid,
        &plan.fingerprint,
    )
    .await
    .map_err(|_| anyhow::anyhow!("Retirement audit failed"))
}
