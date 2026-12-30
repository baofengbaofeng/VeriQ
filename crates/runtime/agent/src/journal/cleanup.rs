//! Optional local cache retirement. Never remove the exclusive attempt directory,
//! logs, stop proof, receipt, pending uploads or the offline report inventory.
use super::*;
use crate::profile;
use std::{fs, path::PathBuf};
use tokio::{sync::oneshot, task::JoinHandle};

/// An absent setting leaves periodic cleanup unconfigured. Reject malformed values so a typo cannot
/// silently shorten the retention period.
pub(crate) fn configured() -> Result<Option<u32>> {
    let Some(raw) = std::env::var_os("VERIQ_LOCAL_RETENTION_DAYS") else {
        return Ok(None);
    };
    let days = raw.to_str().context("invalid local retention")?.parse()?;
    ensure!((1..=36500).contains(&days), "invalid local retention");
    Ok(Some(days))
}

/// Check metadata obtained without following the final path component. Windows directory junctions
/// require an explicit check because they can still appear to be directories.
fn plain_directory(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Reject reparse points including directory junctions.
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    meta.is_dir()
}

/// Remove only disposable subdirectories of the identified attempt. Keep the attempt root as a durable
/// record of ownership and sync it before marking cleanup complete in SQLite.
fn remove_cache(root: &Path, id: Uuid) -> Result<()> {
    let dir = profile::dir(root, id);
    // Validate the parent chain before descending into the attempt directory. Checking only the leaf
    // would miss redirection through an intermediate link.
    for path in [
        root.join("execution"),
        root.join("execution/attempts"),
        dir.clone(),
    ] {
        let meta = path.symlink_metadata()?;
        ensure!(plain_directory(&meta), "invalid attempt directory");
    }
    // This allowlist deliberately omits the receipt, logs and process proof. An absent payload
    // directory is expected if a previous cleanup stopped between removals.
    for name in ["tmp", "downloads", "workspace", "evidence"] {
        let path = dir.join(name);
        match path.symlink_metadata() {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            other => ensure!(plain_directory(&other?), "invalid payload directory"),
        }
        fs::remove_dir_all(path)?;
    }
    veriq_platform_native::sync_dir(&dir)?;
    Ok(())
}

// Interactive and periodic cleanup share a process-wide gate. Do not queue a second filesystem sweep
// while an earlier one still owns the retirement step.
static CLEANER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

impl Journal {
    /// Bound an operator-triggered batch by examined attempts, including removals deferred for retry. A
    /// local minimum can extend either requested age independently, even when one outcome has a shorter
    /// troubleshooting window.
    pub(crate) async fn prune(
        &self,
        root: &Path,
        policy: veriq_desktop_contract::Retention,
    ) -> Result<Value> {
        ensure!(policy.valid(), "invalid retention policy");
        let _guard = CLEANER.try_acquire()?;
        let minimum = configured()?.unwrap_or(1);
        let success = policy.raw_success_days.max(minimum);
        let failure = policy.raw_failure_days.max(minimum);
        let mut retired = 0;
        let mut retained = 0;
        let mut more = false;
        for _ in 0..policy.batch_size {
            let Some((removed, pending)) = self.sweep_cache(root, success, failure).await? else {
                more = false;
                break;
            };
            if removed {
                retired += 1;
            } else {
                retained += 1;
            }
            more = pending;
            if !more {
                break;
            }
        }
        Ok(serde_json::json!({
            "examinedRuns": retired + retained, "rawRetiredRuns":retired,
            "metadataRetiredRuns":0,"bundlesRetired":0,"retained":retained,"hasMore":more
        }))
    }

    /// Return whether the periodic loop found a candidate. A failed removal is also progress for
    /// scheduling purposes because its retry timestamp yields to other eligible attempts.
    async fn retire_one(&self, root: &Path, days: u32) -> Result<bool> {
        let _guard = CLEANER.try_acquire()?;
        Ok(self.sweep_cache(root, days, days).await?.is_some())
    }

    /// Claim at most one closed attempt and report removal success plus a hint that another candidate
    /// was due. No row means this pass has exhausted its eligible work. Neither result changes the
    /// original execution or slot-release decision.
    async fn sweep_cache(
        &self,
        root: &Path,
        success: u32,
        failure: u32,
    ) -> Result<Option<(bool, bool)>> {
        ensure!(
            (1..=36500).contains(&success) && (1..=36500).contains(&failure),
            "invalid local retention"
        );
        // Commit intent on the shared writer, then release the connection
        // before filesystem work. A crash leaves a resumable REMOVING row.
        // Materialize two candidates before updating one to obtain a bounded backlog hint. Require a
        // confirmed receipt, drained process, closed gate and complete manifest-to-upload
        // correspondence. All offline queue entries remain outside this cleanup path.
        let row: Option<(String, String, bool)> = sqlx::query_as(
            "WITH due AS MATERIALIZED (SELECT a.id FROM veriq_attempt_journal a
             WHERE phase='CLOSED' AND released=1 AND deleted=0 AND receipt IS NOT NULL
             AND cleanup_state!='CLEANED' AND updated_at<=datetime('now',CASE
               WHEN json_extract(terminal,'$.outcome')='PASSED' THEN ? ELSE ? END)
             AND (cleanup_at IS NULL OR cleanup_at<=datetime('now','-5 minutes'))
             AND json_valid(terminal) AND json_valid(manifest)
             AND json_extract(terminal,'$.proof.drained')=1 AND json_extract(terminal,'$.proof.gate_closed')=1
             AND json_extract(terminal,'$.proof.attempt_id')=attempt
             AND json_type(manifest,'$.artifacts')='array'
             AND json_array_length(terminal,'$.artifacts')=json_array_length(manifest,'$.artifacts')
             AND NOT EXISTS (SELECT 1 FROM veriq_offline_queue o WHERE o.attempt=a.attempt)
             AND NOT EXISTS (SELECT 1 FROM veriq_upload_queue u WHERE u.attempt=a.attempt AND (sealed=0 OR \
                    confirmed_bytes!=size_bytes))
             AND NOT EXISTS (SELECT 1 FROM json_each(a.terminal,'$.artifacts') f
               LEFT JOIN veriq_upload_queue u ON u.attempt=a.attempt AND u.sha256=json_extract(f.value,'$.sha256')
               WHERE u.sha256 IS NULL OR u.size_bytes IS NOT json_extract(f.value,'$.size')
               OR u.sha256 IS NOT json_extract(a.manifest,'$.artifacts['||f.key||']'))
             ORDER BY updated_at,id LIMIT 2)
             UPDATE veriq_attempt_journal SET cleanup_state='REMOVING',cleanup_at=CURRENT_TIMESTAMP
             WHERE id=(SELECT id FROM due LIMIT 1)
             RETURNING attempt,receipt,(SELECT COUNT(*)>1 FROM due)")
            .bind(format!("-{success} days")).bind(format!("-{failure} days")).fetch_optional(&self.0).await?;
        let Some((attempt, receipt, pending)) = row else {
            return Ok(None);
        };
        // Reject noncanonical identifiers before constructing a path. Reformatting an arbitrary journal
        // string could direct cleanup to a different directory from the one that was recorded.
        let id = Uuid::parse_str(&attempt)?;
        ensure!(
            id.to_string() == attempt && Uuid::parse_str(&receipt)?.to_string() == receipt,
            "invalid cleanup identity"
        );
        let root = root.to_path_buf();
        let done = tokio::task::spawn_blocking(move || remove_cache(&root, id))
            .await?
            .is_ok();
        // Completion must match the same receipt and intent that authorized removal. A filesystem error
        // records a delayed retry without reopening execution or changing upload acknowledgement.
        let updated = sqlx::query(
            "UPDATE veriq_attempt_journal SET cleanup_state=?,cleanup_at=CURRENT_TIMESTAMP
             WHERE attempt=? AND receipt=? AND cleanup_state='REMOVING'",
        )
        .bind(if done { "CLEANED" } else { "RETRY" })
        .bind(&attempt)
        .bind(receipt)
        .execute(&self.0)
        .await?;
        ensure!(updated.rows_affected() == 1, "cleanup intent missing");
        if done {
            tracing::info!(target:"veriq.runtime",source="agent",event="cache.retired",attempt=%id);
        } else {
            tracing::warn!(target:"veriq.runtime",source="agent",event="cache.retry",attempt=%id);
        }
        Ok(Some((done, pending)))
    }
}

/// Drain a backlog gradually, one attempt per iteration. Back off after an idle scan or a journal error.
/// Shutdown interrupts the delay while an in-flight cleanup can still persist its outcome.
pub(crate) fn start(
    db: Journal,
    root: PathBuf,
    days: u32,
) -> (oneshot::Sender<()>, JoinHandle<()>) {
    let (stop, mut stopped) = oneshot::channel();
    let handle = tokio::spawn(async move {
        loop {
            let delay = match db.retire_one(&root, days).await {
                Ok(true) => Duration::from_secs(1),
                Ok(false) => Duration::from_secs(60),
                Err(_) => {
                    tracing::warn!(target:"veriq.runtime",source="agent",event="cache.unavailable");
                    Duration::from_secs(60)
                }
            };
            tokio::select! {
                _=&mut stopped=>break,
                _=tokio::time::sleep(delay)=>{}
            }
        }
    });
    (stop, handle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn cleanup_retries_after_interruption_and_never_reopens_a_slot() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().join("profile");
        let _guard = profile::lock(&root)?;
        let db = Journal::open(&root).await?;
        let id = Uuid::new_v4();
        let receipt = Uuid::new_v4().to_string();
        let dir = profile::dir(&root, id);
        fs::create_dir(&dir)?;
        fs::create_dir(dir.join("evidence"))?;
        fs::write(dir.join("evidence/trace.zip"), b"abc")?;
        fs::write(dir.join("stopped.json"), b"proof")?;
        let hash = "a".repeat(64);
        let terminal = json!({"proof":{"gate_closed":true,"drained":true,"attempt_id":id},
            "artifacts":[{"sha256":hash,"size":3}]})
        .to_string();
        let manifest = json!({"artifacts":[hash]}).to_string();
        sqlx::query("INSERT INTO veriq_attempt_journal(slot,attempt,assignment,phase,started,terminal,manifest,\
                released)
            VALUES(1,?,'{}','CLOSED','now',?,?,1)")
            .bind(id
                .to_string())
            .bind(&terminal)
            .bind(&manifest)
            .execute(&db
                .0).await?;
        assert!(db.retire_one(&root, 0).await.is_err());
        sqlx::query("UPDATE veriq_attempt_journal SET updated_at=datetime('now','-2 days')")
            .execute(&db.0)
            .await?;
        assert!(!db.retire_one(&root, 1).await?);
        sqlx::query("UPDATE veriq_attempt_journal SET receipt=?")
            .bind(&receipt)
            .execute(&db.0)
            .await?;
        assert!(!db.retire_one(&root, 1).await?);
        sqlx::query("INSERT INTO veriq_upload_queue(attempt,sha256,size_bytes,confirmed_bytes,chunks,sealed) \
                VALUES(?,?,3,3,'[]',0)")
            .bind(id.to_string()).bind(hash).execute(&db.0).await?;
        assert!(!db.retire_one(&root, 1).await?);
        sqlx::query("UPDATE veriq_upload_queue SET sealed=1")
            .execute(&db.0)
            .await?;
        assert!(!db.retire_one(&root, 3).await?);
        sqlx::query(
            "INSERT INTO veriq_offline_queue(package,attempt,digest) VALUES('package',?,'hash')",
        )
        .bind(id.to_string())
        .execute(&db.0)
        .await?;
        assert!(!db.retire_one(&root, 1).await?);
        sqlx::query("DELETE FROM veriq_offline_queue")
            .execute(&db.0)
            .await?;
        #[cfg(windows)]
        let lock = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(dir.join("evidence/trace.zip"))?
        };
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("database"), dir.join("tmp"))?;
        assert!(db.retire_one(&root, 1).await?);
        let state: String = sqlx::query_scalar("SELECT cleanup_state FROM veriq_attempt_journal")
            .fetch_one(&db.1)
            .await?;
        assert_eq!(state, "RETRY");
        assert!(!db.retire_one(&root, 1).await?);
        #[cfg(windows)]
        drop(lock);
        #[cfg(unix)]
        fs::remove_file(dir.join("tmp"))?;
        assert_eq!(fs::read(dir.join("evidence/trace.zip"))?, b"abc");
        sqlx::query("UPDATE veriq_attempt_journal SET cleanup_state='REMOVING',cleanup_at=datetime('now','-6 \
                minutes')").execute(&db.0).await?;
        db.0.close().await;
        db.1.close().await;
        let db = Journal::open(&root).await?;
        assert!(db.retire_one(&root, 1).await?);
        assert!(!db.retire_one(&root, 1).await?);
        assert_eq!(fs::read(dir.join("stopped.json"))?, b"proof");
        assert!(!dir.join("evidence").exists());
        assert!(fs::create_dir(&dir).is_err());
        let result: (String, String, String, String) = sqlx::query_as(
            "SELECT cleanup_state,receipt,terminal,manifest FROM veriq_attempt_journal",
        )
        .fetch_one(&db.1)
        .await?;
        assert_eq!(result, ("CLEANED".into(), receipt, terminal, manifest));
        Ok(())
    }
}
