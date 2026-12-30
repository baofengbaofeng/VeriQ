//! Explicit maintenance of one acknowledged attempt. No automatic expiry of
//! quarantined, incomplete, unconfirmed or referenced execution evidence.
use super::*;
use anyhow::ensure;

/// Snapshot the exact objects covered by one retirement decision. The audit fingerprint survives process
/// loss. The in-memory plan permits storage access after the attempt lock has been released.
struct Plan {
    attempt: i64,
    workspace: i64,
    keys: Vec<(String, i64, Vec<u8>)>,
    fingerprint: String,
    state: String,
}

/// Lock an attempt together with its matching completion receipt. Eligibility starts at the receipt
/// time, even when the execution itself finished much earlier. Capacity must already have been released
/// independently of evidence retention.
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
    // After a completed removal only the tombstones describe what was retired. Preserve artifact order
    // across retries so identical records reproduce the original audit fingerprint.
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
    // Verify both the key namespace and exclusive ownership. A well-formed path alone cannot establish
    // that a second attempt has no live reference to the same physical object.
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
    // Include the backend and retention interval as well as the file manifest. Resuming an interrupted
    // operation against a replacement bucket or a shorter retention policy requires a separate
    // decision.
    let fingerprint = hex::encode(digest(
        json!([workspace, aid, receipt, days, store, keys]).to_string(),
    ));
    // A terminal or in-progress flag alone cannot authorize deletion. The original intent must still
    // exist for this exact workspace, attempt, receipt and manifest.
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
/// An eligible preview verifies the bytes without recording intent. Applying the plan persists a
/// retiring state before touching storage. A retry in that state can continue even if a previous
/// invocation removed only part of the manifest.
pub async fn retire_evidence(
    app: &App,
    aid: &str,
    receipt: &str,
    days: u32,
    apply: bool,
) -> anyhow::Result<Value> {
    ensure!((1..=36500).contains(&days), "Invalid retention period");
    // Canonical public IDs participate in both object paths and the audit request key. Accepting an
    // alternative UUID spelling here would make retries depend on the operator's input format.
    for value in [aid, receipt] {
        ensure!(
            Uuid::parse_str(value)?.to_string() == value,
            "Invalid identity"
        );
    }
    doctor(app).await?;
    // Resolve local aliases before binding this operation to a store. For remote storage the same
    // bucket name can refer to different data at two endpoints.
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
    // A completed retirement can be reported from its tombstones. Reading the deleted objects at
    // this point would turn a successful previous run into a missing-evidence error.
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
        // A defect, retest or upload may have appeared while the evidence was being read. Repeat the
        // eligibility checks under lock and compare the manifest before making the intent durable.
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
    // The durable intent is the recovery point for this external step. Leave artifact rows live until
    // every removal succeeds so an interrupted retry can reconstruct the entire object list.
    for (key, _, _) in &plan.keys {
        app.store
            .remove_object(key)
            .await
            .map_err(|_| anyhow::anyhow!("Removal interrupted, retry with the same parameters"))?;
    }
    let mut tx = app.pool.begin().await?;
    // Two operators may finish the same removal concurrently. Only the first transaction still
    // observing RETIRING writes tombstones and a completion event. The other can return the same
    // summary.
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

/// Use the same request key for intent and completion so operators can correlate the two commits. Audit
/// failure is fatal to the enclosing state change, including after the storage phase.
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
