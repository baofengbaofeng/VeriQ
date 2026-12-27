//! Desktop requests enter the existing owner's coordinator. Only the signed
//! package id and its digest cross IPC, never scripts, paths or device tokens.
use super::{Package, enqueue, verification_key, verify};
use crate::{Coordinator, Journal, Pressure, Runtime, executor, journal::Record};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use tokio::sync::watch;
use uuid::Uuid;

async fn load(
    rt: &Runtime,
    workspace: Uuid,
    user: &str,
    package: Uuid,
    expected: &str,
) -> Result<(Package, String)> {
    ensure!(!package.is_nil() && expected.len() == 64, "invalid package");
    let file = rt.root.join(format!("offline-package-{package}.json"));
    let raw = executor::read(&file, veriq_desktop_contract::offline::MAX_BYTES as u64).await?;
    // Only use the enrolled issuer for desktop launches. A package must
    // never supply a public key or select the CLI fallback trust source.
    let key = verification_key(
        &rt.root,
        &rt.api.server,
        &workspace.to_string(),
        &rt.device.to_string(),
        user,
        None,
    )?;
    let (p, hash) = verify(&raw, &key, crate::ENGINE)?;
    ensure!(
        p.package_id == package
            && hash == expected
            && p.publication_id.is_some_and(|v| !v.is_nil())
            && p.user == user
            && p.server == rt.api.server
            && p.runtime_id == rt.device
            && p.workspace_id == workspace,
        "package scope changed"
    );
    ensure!(
        !p.script.starts_with("VERIQ_EDITOR_V1\n")
            && p.data.get("secretVersions").is_none_or(|v| v == &json!([])),
        "live credential binding required"
    );
    Ok((p, hash))
}

pub(crate) fn local_state(records: &[Record], workspace: Uuid) -> Result<Value> {
    let Some(r) = records.iter().find(|r| r.package.is_some()) else {
        return Ok(Value::Null);
    };
    let a = r.assignment()?;
    ensure!(r.package == Some(a.job_id.to_string()), "package mismatch");
    Ok(
        json!({"runId":a.job_id,"workspaceId":workspace,"attemptId":a.attempt_id,
        "startupId":a.attempt_id,"state":r.state()}),
    )
}

async fn cancel(
    db: &Journal,
    record: &Record,
    target: Uuid,
    startup: bool,
    signal: &watch::Sender<bool>,
) -> Result<()> {
    let a = record.assignment()?;
    ensure!(
        record.package == Some(a.job_id.to_string())
            && !target.is_nil()
            && if startup {
                !record.released && a.attempt_id == target && record.state() == "preparing"
            } else {
                a.job_id == target
                    && crate::journal::phase_allows_cancel(&record.phase, record.released)
            },
        "stale cancellation"
    );
    ensure!(
        db.transition(a.attempt_id, &record.phase, "STOPPING")
            .await?,
        "phase changed"
    );
    signal.send_replace(true);
    Ok(())
}

impl Coordinator {
    /// Recheck local browser availability before reserving the single-use grant.
    pub(crate) async fn start_package(&mut self, package: Uuid, expected: String) -> Result<Value> {
        let (p, hash) = load(&self.rt, self.workspace, &self.user, package, &expected).await?;
        let records = self.rt.db.active().await?;
        // Keep the coordinator's pressure, rotation and quarantine gates.
        // A pending claim retains its reserved slot even after a timeout.
        // A headed online session says nothing about the separate headless
        // executable required by the signed offline package.
        let (effective, available, _) = self.capacity(&records, false);
        ensure!(
            available > 0
                && !self.awaiting_confirmation
                && self.in_flight.is_none()
                && self.rt.db.pending().await?.is_none()
                && records.iter().all(|r| r.package.is_none())
                && matches!(self.inventory["isolation"].as_str(), Some("L1" | "L2"))
                && crate::inventory::headless_ready()
                && Pressure::offline_denial(&self.settings, self.metrics).is_none(),
            "package admission denied"
        );
        let slot = (1..=effective)
            .find(|&n| records.iter().all(|r| r.released || r.slot != n))
            .context("no slot")?;
        // Journal the reservation and the unique grant together before
        // spawning. Recovery may export a result but never repeat START.
        let (a, deadline) = enqueue(&self.rt.db, slot, p, hash).await?;
        self.journal_empty = false;
        self.inventory["historyCount"] =
            json!(self.inventory["historyCount"].as_u64().unwrap_or(0) + 1);
        let id = a.attempt_id;
        let (signal, rx) = watch::channel(false);
        let task = tokio::spawn(executor::execute(
            self.rt.for_signed_package(),
            a,
            rx,
            Some(deadline),
        ));
        self.executing.insert(id, (signal, task));
        Ok(json!({"runId":package,"startupId":id,"state":"preparing"}))
    }

    pub(crate) async fn cancel_package(&self, target: Uuid, startup: bool) -> Result<Value> {
        let records = self.rt.db.active().await?;
        let record = records
            .iter()
            .find(|r| r.package.is_some())
            .context("no active package")?;
        let a = record.assignment()?;
        let (signal, _) = self.executing.get(&a.attempt_id).context("not executing")?;
        cancel(&self.rt.db, record, target, startup, signal).await?;
        Ok(json!({"runId":a.job_id,"startupId":a.attempt_id,"state":"stopping"}))
    }

    pub(crate) async fn upload_package(&mut self, package: Uuid) -> Result<Value> {
        ensure!(
            !package.is_nil()
                && self.online()
                && self.rotation.is_none()
                && !self.awaiting_confirmation,
            "upload denied"
        );
        let complete: bool = sqlx::query_scalar(
            "SELECT o.receipt IS NOT NULL FROM veriq_offline_queue o
             JOIN veriq_attempt_journal j ON j.attempt=o.attempt AND j.deleted=0
             WHERE o.package=? AND o.deleted=0 AND o.report IS NOT NULL AND j.phase='CLOSED'",
        )
        .bind(package.to_string())
        .fetch_one(&self.rt.db.1)
        .await?;
        // Share the background uploader so periodic reconciliation and a
        // manual retry cannot race over receipts or chunk cursors.
        if !complete {
            ensure!(
                self.offline_upload
                    .as_ref()
                    .is_none_or(|task| task.is_finished()),
                "upload busy"
            );
            self.offline_upload = Some(tokio::spawn(super::sync(
                self.rt.for_attempt(),
                Some(package),
            )));
        }
        Ok(json!({"runId":package,"uploadState":if complete {"COMPLETE"} else {"PENDING"}}))
    }
}

#[cfg(test)]
mod tests {
    mod live;
    use super::*;
    use crate::{Api, journal::digest, profile};
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use time::OffsetDateTime;

    async fn runtime(root: std::path::PathBuf, server: String) -> Result<Runtime> {
        Ok(Runtime {
            headless: crate::inventory::default_headless(),
            device: Uuid::new_v4(),
            db: Journal::open(&root).await?,
            api: Api::new(server, "test".into())?,
            epoch: String::new(),
            supervisor: root.join("unavailable"),
            root,
        })
    }

    fn sign(rt: &Runtime, workspace: Uuid, package: Uuid, data: Value) -> Result<String> {
        let pair = Ed25519KeyPair::from_seed_unchecked(&[9; 32]).unwrap();
        let key = pair.public_key().as_ref();
        let trust = json!({"issuer":"issuer","revision":1,"key":hex::encode(key),"fingerprint":digest(key),
            "server":rt.api.server,"workspace":workspace,"device":rt.device,"user":"local","revoked":[]});
        profile::persist(
            &rt.root.join(veriq_desktop_contract::OfflineTrust::FILE),
            &trust.to_string(),
        )?;
        let now = OffsetDateTime::now_utc();
        let script = r#"export default async function({page, expect}) {
            expect(process.env.VERIQ_HEADLESS).toBe("1");
            expect(await page.evaluate(() => navigator.userAgent)).toContain("HeadlessChrome/");
            await page.setContent("<p>local</p>");
            await expect(page.locator("p")).toHaveText("local");
        }"#;
        let payload = json!({"v":1,"packageId":package,"publicationId":Uuid::new_v4(),
            "runtimeId":rt.device,"workspaceId":workspace,
            "server":rt.api.server,"user":"local","issuedAt":veriq_clock::stamp(now-time::Duration::seconds(1)),
            "expiresAt":veriq_clock::stamp(now+time::Duration::minutes(1)), "engineId":crate::ENGINE,
            "title":"example","script":script,"sha256":digest(script),"data":data,"timeoutMs":30000}).to_string();
        let file = rt.root.join(format!("offline-package-{package}.json"));
        let envelope =
            json!({"payload":payload,"signature":hex::encode(pair.sign(payload.as_bytes()))});
        profile::persist(&file, &envelope.to_string())?;
        Ok(digest(payload))
    }

    #[tokio::test]
    async fn signed_package_mode_is_independent_of_active_attempts_and_future_presence()
    -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("profile");
        let _guard = profile::lock(&root)?;
        let mut runtime = runtime(root, "https://example.org".into()).await?;
        runtime.headless = false;
        let online = runtime.for_attempt();
        let offline = runtime.for_signed_package();
        assert!(offline.headless);
        assert!(!online.headless && !runtime.headless);
        runtime.headless = true;
        assert!(runtime.for_attempt().headless && offline.headless && !online.headless);
        runtime.headless = false;
        assert!(!runtime.for_attempt().headless && offline.headless && !online.headless);
        Ok(())
    }

    async fn coordinator(rt: &Runtime, workspace: Uuid) -> Result<Coordinator> {
        use std::time::{Duration, Instant};
        let now = Instant::now();
        let mut metrics = crate::Metrics::default();
        metrics.cores = 4;
        metrics.total = 32768;
        metrics.disk = 16384;
        Ok(Coordinator {
            snapshots: crate::ipc::Versions::open(&rt.db).await?,
            inventory: json!({"isolation":"L1","browserReady":true}),
            rt: rt.clone(),
            workspace,
            user: "local".into(),
            binding: String::new(),
            settings: crate::Settings {
                revision: 1,
                limit: 2,
                dynamic: false,
                memory: 1024,
                disk: 512,
                transfers: 1,
            },
            paused: false,
            metrics,
            sampled: now,
            usage: Default::default(),
            pressure: Default::default(),
            executing: Default::default(),
            settling: Default::default(),
            retry: Default::default(),
            in_flight: None,
            next_claim: now,
            disk_retry: None,
            idle_backoff: 1,
            journal_empty: false,
            presence: None,
            rotation: None,
            awaiting_confirmation: false,
            next_presence: now + Duration::from_secs(60),
            last_seen: now,
            quota: 2,
            offline_upload: None,
            pruning: None,
        })
    }

    #[tokio::test]
    async fn conflicting_report_preserves_the_slot_across_restart_until_safe_export() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("profile");
        let _guard = profile::lock(&root)?;
        let mut rt = runtime(root, "https://example.org".into()).await?;
        let workspace = Uuid::new_v4();
        let package = Uuid::new_v4();
        let hash = sign(&rt, workspace, package, json!({}))?;
        let (p, hash) = load(&rt, workspace, "local", package, &hash).await?;
        let (a, _) = enqueue(&rt.db, 1, p, hash).await?;
        let id = a.attempt_id;
        let terminal = json!({"proof":{"drained":true},"outcome":"CANCELLED"});
        rt.db.stopped(id, &terminal).await?;
        let directory = profile::dir(&rt.root, id);
        std::fs::create_dir(&directory)?;
        let file = directory.join("report.json");
        let original = b"unrelated report";
        std::fs::write(&file, original)?;
        for _ in 0..2 {
            let mut owner = coordinator(&rt, workspace).await?;
            assert_eq!(owner.capacity(&[], false).1, 2);
            owner.tick_with_disk_backoff().await?;
            let records = rt.db.active().await?;
            assert_eq!(records.len(), 1);
            assert_eq!(records[0].phase, "SETTLING");
            assert_eq!(records[0].terminal, Some(terminal.to_string()));
            assert!(!records[0].released && owner.disk_retry.is_none());
            assert_eq!(owner.capacity(&records, false).1, 0);
            assert!(owner.retry.contains_key(&id) && owner.in_flight.is_none());
            assert!(rt.db.pending().await?.is_none());
            assert_eq!(std::fs::read(&file)?, original);
            drop(owner);
            rt.db.0.close().await;
            rt.db.1.close().await;
            rt.db = Journal::open(&rt.root).await?;
        }
        // A directory in place of a regular file and inconsistent database receipts
        // still fail the whole coordinator, even after a local conflict was seen.
        let retained = directory.join("retained.json");
        std::fs::rename(&file, &retained)?;
        std::fs::create_dir(&file)?;
        let mut owner = coordinator(&rt, workspace).await?;
        assert!(owner.supervise().await.is_err());
        std::fs::remove_dir(&file)?;
        sqlx::query("UPDATE veriq_offline_queue SET report='{}'")
            .execute(&rt.db.0)
            .await?;
        assert!(owner.supervise().await.is_err());
        assert!(!file.exists());
        sqlx::query("UPDATE veriq_offline_queue SET report=NULL")
            .execute(&rt.db.0)
            .await?;
        owner.supervise().await?;
        owner.supervise().await?;
        assert!(rt.db.active().await?.is_empty());
        assert_eq!(std::fs::read(&retained)?, original);
        let report: Value = serde_json::from_slice(&std::fs::read(&file)?)?;
        assert_eq!(report["attemptId"], json!(id));
        assert_eq!(report["proof"], terminal["proof"]);
        let saved: Vec<(String, String)> = sqlx::query_as(
            "SELECT j.receipt,o.report FROM veriq_attempt_journal j
             JOIN veriq_offline_queue o ON j.attempt=o.attempt WHERE j.phase='CLOSED'",
        )
        .fetch_all(&rt.db.1)
        .await?;
        assert_eq!(saved, vec![("LOCAL_EXPORT".into(), report.to_string())]);
        assert_eq!(owner.capacity(&[], false).1, 2);
        Ok(())
    }

    #[tokio::test]
    async fn full_export_backs_off_one_attempt_without_shortening_the_claim_delay() -> Result<()> {
        use std::time::{Duration, Instant};
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("profile");
        let _guard = profile::lock(&root)?;
        let rt = runtime(root, "https://example.org".into()).await?;
        let workspace = Uuid::new_v4();
        let now = Instant::now();
        let mut owner = coordinator(&rt, workspace).await?;
        let mut ids = vec![];
        for slot in 1..=2 {
            let package = Uuid::new_v4();
            let hash = sign(&rt, workspace, package, json!({}))?;
            let (p, hash) = load(&rt, workspace, "local", package, &hash).await?;
            let (a, _) = enqueue(&rt.db, slot, p, hash).await?;
            let proof = if slot == 1 {
                "x".repeat(262144)
            } else {
                "valid".into()
            };
            rt.db
                .stopped(a.attempt_id, &json!({"proof":proof,"outcome":"CANCELLED"}))
                .await?;
            std::fs::create_dir_all(profile::dir(&rt.root, a.attempt_id))?;
            ids.push(a.attempt_id);
        }
        let pages: i64 = sqlx::query_scalar("PRAGMA page_count")
            .fetch_one(&rt.db.0)
            .await?;
        sqlx::query(&format!("PRAGMA max_page_count={}", pages + 4))
            .execute(&rt.db.0)
            .await?;
        owner.supervise().await?;
        let pending = rt.db.active().await?;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].assignment()?.attempt_id, ids[0]);
        let until = owner.retry[&ids[0]];
        assert!(until >= now + Duration::from_secs(30));
        assert_eq!(owner.disk_retry, Some(until));
        owner.in_flight = Some((
            "request".into(),
            tokio::spawn(async { anyhow::bail!("claim unavailable") }),
        ));
        while !owner.in_flight.as_ref().unwrap().1.is_finished() {
            tokio::task::yield_now().await;
        }
        owner.poll_claim().await?;
        assert!(owner.next_claim >= until);
        sqlx::query("PRAGMA max_page_count=100000")
            .execute(&rt.db.0)
            .await?;
        owner.supervise().await?;
        assert_eq!(rt.db.active().await?.len(), 1);
        owner.retry.insert(ids[0], now);
        owner.supervise().await?;
        assert!(rt.db.active().await?.is_empty());
        assert!(owner.executing.is_empty() && owner.settling.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn failed_close_keeps_the_durable_file_and_rolls_back_the_queue() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("profile");
        let _guard = profile::lock(&root)?;
        let rt = runtime(root, "https://example.org".into()).await?;
        let workspace = Uuid::new_v4();
        let package = Uuid::new_v4();
        let hash = sign(&rt, workspace, package, json!({}))?;
        let (p, hash) = load(&rt, workspace, "local", package, &hash).await?;
        let (a, _) = enqueue(&rt.db, 1, p, hash).await?;
        let attempt = a.attempt_id;
        let directory = profile::dir(&rt.root, attempt);
        std::fs::create_dir_all(&directory)?;
        let file = directory.join("report.json");
        rt.db
            .stopped(attempt, &json!({"proof":{},"outcome":"CANCELLED"}))
            .await?;
        let record = rt.db.active().await?.pop().unwrap();
        sqlx::query(
            "CREATE TRIGGER reject_close BEFORE UPDATE OF phase ON veriq_attempt_journal
            BEGIN SELECT RAISE(ABORT, 'stop'); END",
        )
        .execute(&rt.db.0)
        .await?;
        let export = || super::super::export(&rt, &a, &record);
        assert!(export().await.is_err());
        let report = std::fs::read_to_string(&file)?;
        let queued: Option<String> = sqlx::query_scalar("SELECT report FROM veriq_offline_queue")
            .fetch_one(&rt.db.1)
            .await?;
        assert!(queued.is_none());
        sqlx::query("DROP TRIGGER reject_close")
            .execute(&rt.db.0)
            .await?;
        std::fs::write(&file, "conflict")?;
        assert!(export().await.is_err());
        assert_eq!(std::fs::read_to_string(&file)?, "conflict");
        std::fs::write(&file, &report)?;
        let receipt = Uuid::new_v4().to_string();
        sqlx::query("UPDATE veriq_offline_queue SET report=?, receipt=?")
            .bind(&report)
            .bind(&receipt)
            .execute(&rt.db.0)
            .await?;
        assert!(export().await.is_err());
        sqlx::query("INSERT INTO veriq_offline_receipts(attempt,receipt) VALUES(?,?)")
            .bind(attempt.to_string())
            .bind(&receipt)
            .execute(&rt.db.0)
            .await?;
        assert!(export().await?);
        assert!(rt.db.active().await?.is_empty());
        let saved: (String, String) =
            sqlx::query_as("SELECT report,receipt FROM veriq_offline_queue")
                .fetch_one(&rt.db.1)
                .await?;
        assert_eq!(saved, (report, receipt));
        Ok(())
    }

    #[tokio::test]
    async fn signed_package_scope_replay_and_cancellation_are_bound_to_one_attempt() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("profile");
        let _guard = profile::lock(&root)?;
        let rt = runtime(root, "https://example.org".into()).await?;
        let workspace = Uuid::new_v4();
        let protected = Uuid::new_v4();
        let hash = sign(&rt, workspace, protected, json!({"secretVersions":[{}]}))?;
        assert!(
            load(&rt, workspace, "local", protected, &hash)
                .await
                .is_err()
        );
        assert!(rt.db.active().await?.is_empty());

        for startup in [true, false] {
            let id = Uuid::new_v4();
            let hash = sign(&rt, workspace, id, json!({"sample":"private-data"}))?;
            assert!(load(&rt, workspace, "other", id, &hash).await.is_err());
            assert!(
                load(&rt, workspace, "local", id, &"0".repeat(64))
                    .await
                    .is_err()
            );
            let (p, hash) = load(&rt, workspace, "local", id, &hash).await?;
            let (a, _) = enqueue(&rt.db, 1, p, hash.clone()).await?;
            let (replay, hash) = load(&rt, workspace, "local", id, &hash).await?;
            assert!(enqueue(&rt.db, 2, replay, hash).await.is_err());
            let active = rt.db.active().await?;
            assert_eq!(active.len(), 1);
            assert!(!active[0].assignment.contains("private-data"));
            assert_eq!(local_state(&active, workspace)?["runId"], id.to_string());
            let (tx, rx) = watch::channel(false);
            let attempt = a.attempt_id;
            assert!(
                cancel(&rt.db, &active[0], Uuid::new_v4(), startup, &tx)
                    .await
                    .is_err()
            );
            assert!(!*rx.borrow());
            if startup {
                cancel(&rt.db, &active[0], attempt, true, &tx).await?;
            } else {
                assert!(rt.db.transition(attempt, "PREPARING", "ACTIVATED").await?);
                assert!(rt.db.transition(attempt, "ACTIVATED", "RUNNING").await?);
                assert!(
                    cancel(&rt.db, &active[0], attempt, true, &tx)
                        .await
                        .is_err()
                );
                let running = rt.db.active().await?;
                assert!(
                    cancel(&rt.db, &running[0], attempt, true, &tx)
                        .await
                        .is_err()
                );
                assert!(!*rx.borrow());
                cancel(&rt.db, &running[0], id, false, &tx).await?;
            }
            assert!(*rx.borrow());
            let stopping = rt.db.active().await?;
            assert_eq!(stopping[0].phase, "STOPPING");
            assert!(rt.db.close(attempt, Some("premature")).await.is_err());
            assert!(!stopping[0].released);
            rt.db
                .stopped(attempt, &json!({"proof":{},"outcome":"CANCELLED"}))
                .await?;
            rt.db.close(attempt, Some("LOCAL_EXPORT")).await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn selected_upload_skips_older_pending_package_and_persists_receipt() -> Result<()> {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("profile");
        let _guard = profile::lock(&root)?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let rt = runtime(root, format!("http://{}", listener.local_addr()?)).await?;
        let workspace = Uuid::new_v4();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        for package in [first, second] {
            let hash = sign(&rt, workspace, package, json!({}))?;
            let (p, hash) = load(&rt, workspace, "local", package, &hash).await?;
            let (a, _) = enqueue(&rt.db, 1, p, hash).await?;
            let report =
                json!({"packageId":package,"attemptId":a.attempt_id,"manifest":{"artifacts":[]}});
            rt.db.stopped(a.attempt_id, &json!({"proof":{}})).await?;
            sqlx::query("UPDATE veriq_offline_queue SET report=? WHERE package=?")
                .bind(report.to_string())
                .bind(package.to_string())
                .execute(&rt.db.0)
                .await?;
            rt.db.close(a.attempt_id, Some("LOCAL_EXPORT")).await?;
        }
        let receipt = Uuid::new_v4();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await?;
            let mut bytes = Vec::new();
            while !String::from_utf8_lossy(&bytes).contains(&second.to_string()) {
                let count = socket.read_buf(&mut bytes).await?;
                ensure!(count > 0 && bytes.len() < 8192, "unexpected request");
            }
            let request = String::from_utf8(bytes)?;
            assert!(request.starts_with("POST /api/v1/runtime/offline "));
            assert!(!request.contains(&first.to_string()));
            let payload = json!({"receipt":receipt,"transfer":"CHUNKED"}).to_string();
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                        payload.len(),
                        payload
                    )
                    .as_bytes(),
                )
                .await?;
            Ok::<_, anyhow::Error>(())
        });
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            super::super::sync(rt.clone(), Some(second)),
        )
        .await??;
        server.await??;
        let receipts: Vec<Option<String>> =
            sqlx::query_scalar("SELECT receipt FROM veriq_offline_queue ORDER BY id")
                .fetch_all(&rt.db.1)
                .await?;
        assert_eq!(receipts, vec![None, Some(receipt.to_string())]);
        Ok(())
    }
}
