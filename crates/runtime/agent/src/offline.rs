//! Headless, single-use offline assignments. The trust anchor is operator provisioned,
//! never selected by a package. The CLI path loads no online credential.
use crate::{
    Journal, Metrics, Pressure, Runtime, executor,
    journal::{Record, digest},
    profile,
    transport::{Api, Assignment, boot_ms},
};
use anyhow::{Context, Result, ensure};
use veriq_desktop_contract::offline::{Package, verify};
pub(crate) mod desktop;
use serde_json::{Value, json};
use std::{env, fs, path::PathBuf};
use time::OffsetDateTime;
use uuid::Uuid;

/// Resolve trust independently of the selected package. Only the absence of a pinned record permits a
/// standalone operator key. A corrupt, inaccessible or revoked record must stop execution.
fn verification_key(
    root: &std::path::Path,
    server: &str,
    workspace: &str,
    device: &str,
    user: &str,
    operator: Option<PathBuf>,
) -> Result<Vec<u8>> {
    use veriq_desktop_contract::OfflineTrust;
    let file = root.join(OfflineTrust::FILE);
    // Use metadata from the path itself and require a raw public key of the expected length. An
    // operator-supplied path cannot redirect this read through a symbolic link.
    let operator_key = || -> Result<Vec<u8>> {
        let path = operator.as_ref().context("missing offline trust anchor")?;
        let meta = path.symlink_metadata()?;
        ensure!(meta.is_file() && meta.len() == 32, "invalid operator key");
        Ok(fs::read(path)?)
    };
    match file.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return operator_key(),
        Ok(meta) if meta.is_file() && meta.len() <= OfflineTrust::MAX => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                ensure!(
                    meta.uid() == rustix::process::geteuid().as_raw()
                        && meta.nlink() == 1
                        && meta.mode() & 0o077 == 0,
                    "insecure offline trust anchor"
                );
            }
            #[cfg(windows)]
            veriq_platform_native::private_path(&file, false)?;
        }
        _ => anyhow::bail!("invalid offline trust anchor"),
    }
    // Check the persisted scope before considering key material. Profiles sharing a filesystem may
    // still represent unrelated servers, workspaces, users or devices.
    let trusted: OfflineTrust = serde_json::from_slice(&fs::read(&file)?)?;
    ensure!(
        trusted.matches(server, workspace, device, user),
        "offline issuer scope mismatch"
    );
    let key = hex::decode(trusted.key.context("revoked offline issuer")?)?;
    ensure!(
        key.len() == 32
            && digest(&key) == trusted.fingerprint
            && !trusted.revoked.contains(&trusted.fingerprint),
        "invalid offline issuer"
    );
    // Supplying a second trust source asserts agreement with the pin. It cannot override an existing
    // profile decision during rotation or revocation.
    if operator.is_some() {
        ensure!(operator_key()? == key, "offline trust anchors disagree");
    }
    Ok(key)
}

/// Reconcile earlier reports before admitting a new, strictly headless package.
/// Verify the signed scope against local settings and finish recovery before claiming the package.
/// Pausing admission blocks new runs while still allowing an older attempt to reach a recoverable
/// report.
pub async fn run(root: PathBuf, db: Journal, path: PathBuf) -> Result<()> {
    ensure!(
        fs::metadata(&path)?.len() <= 768 * 1024,
        "package too large"
    );
    let api = Api::new(env::var("VERIQ_SERVER")?, String::new())?;
    let device = env::var("VERIQ_DEVICE")?;
    let workspace = env::var("VERIQ_WORKSPACE")?;
    let user = env::var("VERIQ_USER").unwrap_or_else(|_| "local".into());
    let key = verification_key(
        &root,
        &api.server,
        &workspace,
        &device,
        &user,
        env::var_os("VERIQ_OFFLINE_PUBLIC_KEY").map(PathBuf::from),
    )?;
    let (p, hash) = verify(&fs::read(path)?, &key, crate::ENGINE)?;
    ensure!(
        p.server == api.server
            && p.runtime_id.to_string() == device
            && p.workspace_id.to_string() == workspace
            && p.user == user,
        "scope mismatch"
    );
    let supervisor = env::var_os("VERIQ_SUPERVISOR")
        .map(PathBuf::from)
        .unwrap_or(env::current_exe()?.with_file_name(crate::SUPERVISOR))
        .canonicalize()?;
    // Load the admission policy for the same server and principal verified above. The empty online
    // epoch and token keep this invocation on the offline execution path.
    let binding = json!([api.server, p.workspace_id, p.runtime_id, p.user]).to_string();
    let (policy, paused) = db.policy(&binding, 1).await?;
    let rt = Runtime {
        headless: true,
        api,
        device: p.runtime_id,
        epoch: String::new(),
        db,
        root,
        supervisor,
    };
    // Offline recovery can only finish the original report, never issue a second START.
    for record in rt.db.active().await? {
        let a = record.assignment()?;
        if record.phase != "SETTLING" {
            rt.db.quarantine(a.attempt_id).await?;
            executor::recover(&rt, &record, &a).await?;
        }
    }
    // Recovery can replace a running record with its terminal proof. Read the journal again before
    // export, and stop if any record needs online reconciliation.
    for record in rt.db.active().await? {
        ensure!(
            export(&rt, &record.assignment()?, &record).await?,
            "online reconciliation required"
        );
    }
    ensure!(!paused, "admission denied: paused");
    ensure!(
        rt.db.pending().await?.is_none(),
        "admission denied: unresolved claim"
    );
    // A one-shot CLI launch has no history of load samples. Check the current memory high-water mark
    // and per-browser budgets before consuming the single-use package.
    let metrics = Metrics::read(&rt.root, Metrics::default())?;
    if let Some(reason) = Pressure::offline_denial(&policy, metrics) {
        tracing::warn!(target:"veriq.runtime",source="agent",event="offline.admission_denied",
            reason, total_mib=metrics.total, available_mib=metrics.total.saturating_sub(metrics.memory),
            disk_mib=metrics.disk, memory_reserve_mib=policy.memory, disk_reserve_mib=policy.disk,
            cores=metrics.cores);
        anyhow::bail!("admission denied: {reason}");
    }
    // The CLI never negotiates a visible browser. Probe the actual headless
    // executable before enqueue consumes the package's single-use grant.
    ensure!(
        crate::inventory::verify_headless().await,
        "admission denied: headless browser unavailable"
    );
    let (a, deadline) = enqueue(&rt.db, 1, p, hash).await?;
    let id = a.attempt_id;
    let (_cancel, rx) = tokio::sync::watch::channel(false);
    // An execution error may leave a live process or an unpublished terminal file. Preserve the slot
    // and let recovery establish the final state before attempting export.
    if executor::execute(rt.clone(), a, rx, Some(deadline))
        .await
        .is_err()
    {
        rt.db.quarantine(id).await?;
    }
    let record = rt.db.active().await?.pop().context("missing assignment")?;
    let a = record.assignment()?;
    executor::recover(&rt, &record, &a).await?;
    let record = rt.db.active().await?.pop().context("missing terminal")?;
    ensure!(export(&rt, &a, &record).await?, "export failed");
    tracing::info!(target:"veriq.runtime",source="agent",event="offline.exported",attempt=%id);
    Ok(())
}

/// Atomically bind the single-use package to its new local attempt and slot. If inserting the package
/// fails, the transaction also discards the tentative journal entry so a replay cannot create orphaned
/// work.
async fn enqueue(db: &Journal, slot: u32, p: Package, hash: String) -> Result<(Assignment, u64)> {
    let id = Uuid::new_v4();
    let a = Assignment {
        isolation: None,
        attempt_id: id,
        job_id: p.package_id,
        fencing_token: "1".into(),
        nonce: Uuid::new_v4().to_string(),
        title: p.title,
        timeout_ms: p.timeout_ms,
        lease_token: String::new(),
        script: p.script,
        data: p.data,
        sha256: p.sha256,
    };
    // Translate the signed wall-clock expiry to a monotonic deadline once, reserving five seconds for
    // shutdown. Reject near-expiry packages before writing either journal row.
    let remain = (p.expires_at - OffsetDateTime::now_utc()).whole_milliseconds();
    ensure!(remain > 5000, "insufficient authorization");
    let deadline = boot_ms() + remain as u64 - 5000;
    let mut metadata = serde_json::to_value(&a)?;
    // Keep the optional publication identity for report provenance. The package ID continues to
    // identify the particular offline authorization, including on legacy assignments.
    metadata["publicationId"] = json!(p.publication_id);
    let mut tx = db.0.begin().await?;
    sqlx::query("INSERT INTO veriq_attempt_journal(slot,attempt,assignment,phase,started) VALUES(?,?,?,'PREPARING',?)")
        .bind(slot)
        .bind(id.to_string())
        .bind(metadata.to_string())
        .bind(veriq_clock::stamp(OffsetDateTime::now_utc()))
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO veriq_offline_queue(package,attempt,digest) VALUES(?,?,?)")
        .bind(p.package_id.to_string())
        .bind(id.to_string())
        .bind(hash)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok((a, deadline))
}

/// A single regular report differs from an otherwise consistent local journal.
#[derive(Debug)]
pub(crate) struct ReportConflict;

impl std::fmt::Display for ReportConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("offline report file conflict")
    }
}

impl std::error::Error for ReportConflict {}

/// Verify the complete queue and receipt chain before classifying a local conflict.
/// Produce a create-only report from the settled journal and record local completion. A false result
/// identifies work without an offline package. A conflicting regular file is surfaced separately from a
/// broken receipt chain or an unsafe path.
pub async fn export(rt: &Runtime, a: &Assignment, record: &Record) -> Result<bool> {
    let id = a.attempt_id.to_string();
    let Some(package) = record.package.as_ref() else {
        return Ok(false);
    };
    ensure!(package == &a.job_id.to_string(), "offline package mismatch");
    let (hash, previous, uploaded, accepted): (
        String,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = sqlx::query_as(
        "SELECT o.digest,o.report,o.receipt,r.receipt FROM veriq_offline_queue o
            LEFT JOIN veriq_offline_receipts r ON r.attempt=o.attempt AND r.deleted=0
            WHERE o.attempt=? AND o.package=? AND o.deleted=0",
    )
    .bind(&id)
    .bind(package)
    .fetch_one(&rt.db.0)
    .await?;
    let terminal: Value =
        serde_json::from_str(record.terminal.as_deref().context("missing terminal")?)?;
    // Reconstruct the report solely from the assignment, package digest and persisted terminal facts.
    // Adding a fresh timestamp here would cause a retry to disagree with a valid existing file.
    let report = json!({
        "packageId":a.job_id,"attemptId":id,"proof":terminal["proof"],"outcome":terminal["outcome"],
        "manifest":{
            "source":"OFFLINE","packageSha256":hash,"scriptSha256":a.sha256,
            "reason":terminal["reason"],"artifacts":terminal["artifacts"]
        }
    })
    .to_string();
    // A local receipt can survive a crash before the upload marker is
    // committed. The reverse ordering would lose the proof of acceptance.
    ensure!(
        previous.as_ref().is_none_or(|saved| saved == &report)
            && uploaded
                .as_ref()
                .is_none_or(|receipt| Some(receipt) == accepted.as_ref())
            && accepted
                .as_ref()
                .is_none_or(|receipt| previous.is_some() && Uuid::parse_str(receipt).is_ok()),
        "offline report or receipt mismatch"
    );
    let directory = profile::dir(&rt.root, a.attempt_id);
    let file = directory.join("report.json");
    let meta = match tokio::fs::symlink_metadata(&file).await {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let output = report.clone();
            let path = file.clone();
            let result =
                tokio::task::spawn_blocking(move || profile::persist_new(&path, &output)).await?;
            // A concurrent writer can win the create-only publication. Check
            // its type and exact bytes below before treating it as a replay.
            if let Err(error) = result
                && error
                    .downcast_ref::<std::io::Error>()
                    .is_none_or(|e| e.kind() != std::io::ErrorKind::AlreadyExists)
            {
                return Err(error);
            }
            tokio::fs::symlink_metadata(&file).await?
        }
        Err(error) => return Err(error.into()),
    };
    // Classify a conflict only after confirming a regular file. Check its length first so an
    // unexpectedly large file cannot force an unbounded read during recovery.
    ensure!(meta.is_file(), "invalid offline report path");
    let length = report.len() as u64;
    if meta.len() != length || executor::read(&file, length).await? != report.as_bytes() {
        return Err(ReportConflict.into());
    }
    tokio::task::spawn_blocking(move || veriq_platform_native::sync_dir(&directory)).await??;
    let mut tx = rt.db.0.begin().await?;
    // Existing queue rows may already have server acknowledgments. Only fill missing data.
    if previous.is_none() {
        ensure!(sqlx::query("UPDATE veriq_offline_queue SET report=?,updated_at=CURRENT_TIMESTAMP
            WHERE attempt=? AND package=? AND digest=? AND report IS NULL AND receipt IS NULL AND deleted=0")
            .bind(report)
            .bind(id)
            .bind(package)
            .bind(hash)
            .execute(&mut *tx)
            .await?.rows_affected()==1, "offline queue changed");
    }
    // Commit the queue update and slot closure together. LOCAL_EXPORT marks durable local completion
    // while server acknowledgement remains a separate operation.
    Journal::close_on(&mut tx, a.attempt_id, Some("LOCAL_EXPORT")).await?;
    tx.commit().await?;
    Ok(true)
}

/// Retry at most one closed report, optionally restricted to a particular package. The server receipt is
/// persisted before transferring evidence, allowing a restart to verify the same acceptance before
/// resuming uploads.
pub async fn sync(rt: Runtime, package: Option<Uuid>) -> Result<()> {
    // Scan the partial pending index, independent of completed history size.
    let pending: Option<(i64, String, String, Option<String>)> = sqlx::query_as(
        "SELECT o.id,o.report,j.assignment,r.receipt FROM veriq_offline_queue o
         JOIN veriq_attempt_journal j ON j.attempt=o.attempt AND j.deleted=0
         LEFT JOIN veriq_offline_receipts r ON r.attempt=o.attempt
         WHERE j.phase='CLOSED' AND o.deleted=0 AND o.report IS NOT NULL AND o.receipt IS NULL
         AND (?1 IS NULL OR o.package=?1)
         ORDER BY o.updated_at,o.id LIMIT 1",
    )
    .bind(package.map(|id| id.to_string()))
    .fetch_optional(&rt.db.1)
    .await?;
    if let Some((id, report, assignment, previous)) = pending {
        let a: Assignment = serde_json::from_str(&assignment)?;
        let value: Value = serde_json::from_str(&report)?;
        ensure!(
            value["attemptId"] == a.attempt_id.to_string()
                && value["packageId"] == a.job_id.to_string(),
            "offline report mismatch"
        );
        // Validate the complete transfer plan before seeking a receipt. Move this record's scheduling
        // timestamp forward before network I/O so a repeatedly failing package can yield to others.
        let plan = crate::uploads::plan(&value["manifest"])?;
        let dir = profile::dir(&rt.root, a.attempt_id);
        sqlx::query("UPDATE veriq_offline_queue SET updated_at=CURRENT_TIMESTAMP WHERE id=?")
            .bind(id)
            .execute(&rt.db.0)
            .await?;
        let receipt = rt.api.offline(report).await?;
        // The upload authority must survive retries unchanged. A second receipt for the same local
        // attempt would make the original artifact confirmations ambiguous.
        if let Some(original) = previous {
            ensure!(original == receipt.to_string(), "offline receipt changed");
        } else {
            sqlx::query("INSERT INTO veriq_offline_receipts(attempt,receipt) VALUES(?,?)")
                .bind(a.attempt_id.to_string())
                .bind(receipt.to_string())
                .execute(&rt.db.0)
                .await?;
        }
        // Only mark the queue complete after every transfer succeeds. A crash during this loop leaves
        // the earlier receipt available to the next pass.
        for file in &plan {
            crate::uploads::transfer(&rt, &a, &dir, file, Some(receipt)).await?;
        }
        sqlx::query(
            "UPDATE veriq_offline_queue SET receipt=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
        )
        .bind(receipt.to_string())
        .bind(id)
        .execute(&rt.db.0)
        .await?;
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod trust_tests {
    use super::*;
    #[test]
    fn provisioned_trust_cannot_be_bypassed_by_command_environment() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join(veriq_desktop_contract::OfflineTrust::FILE);
        let key = [7; 32];
        let operator = dir.path().join("key.pub");
        fs::write(&operator, key)?;
        let mut value = json!({"issuer":"issuer","revision":1,"key":hex::encode(key),"fingerprint":digest(key),
            "server":"s","workspace":"w","device":"d","user":"u","revoked":[]});
        profile::persist(&file, &value.to_string())?;
        let load = |user, anchor| verification_key(dir.path(), "s", "w", "d", user, anchor);
        assert_eq!(load("u", None)?, key);
        assert!(load("other", None).is_err());
        fs::write(&operator, [2; 32])?;
        assert!(load("u", Some(operator.clone())).is_err());
        fs::write(&operator, key)?;
        value["revoked"] = json!([digest(key)]);
        profile::persist(&file, &value.to_string())?;
        assert!(load("u", Some(operator.clone())).is_err());
        profile::persist(&file, "{}")?;
        assert!(load("u", Some(operator)).is_err());
        Ok(())
    }
}
