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
            && !record.released
            && !target.is_nil()
            && if startup {
                a.attempt_id == target && record.state() == "preparing"
            } else {
                a.job_id == target && matches!(record.state(), "preparing" | "running")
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
    pub(crate) async fn start_package(&mut self, package: Uuid, expected: String) -> Result<Value> {
        let (p, hash) = load(&self.rt, self.workspace, &self.user, package, &expected).await?;
        let records = self.rt.db.active().await?;
        // Keep the coordinator's pressure, rotation and quarantine gates.
        // A pending claim retains its reserved slot even after a timeout.
        let (effective, available, _) = self.capacity(&records, false);
        ensure!(
            available > 0
                && !self.awaiting_confirmation
                && self.in_flight.is_none()
                && self.rt.db.pending().await?.is_none()
                && records.iter().all(|r| r.package.is_none())
                && matches!(self.inventory["isolation"].as_str(), Some("L1" | "L2"))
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
            self.rt.for_attempt(),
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
            "SELECT o.receipt IS NOT NULL FROM offline_queue o
             JOIN attempt_journal j ON j.attempt=o.attempt AND j.deleted=0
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
        let payload = json!({"v":1,"packageId":package,"publicationId":Uuid::new_v4(),
            "runtimeId":rt.device,"workspaceId":workspace,
            "server":rt.api.server,"user":"local","issuedAt":veriq_clock::stamp(now-time::Duration::seconds(1)),
            "expiresAt":veriq_clock::stamp(now+time::Duration::minutes(1)), "engineId":crate::ENGINE,
            "title":"example","script":"source","sha256":digest("source"),"data":data,"timeoutMs":500}).to_string();
        let file = rt.root.join(format!("offline-package-{package}.json"));
        let envelope =
            json!({"payload":payload,"signature":hex::encode(pair.sign(payload.as_bytes()))});
        profile::persist(&file, &envelope.to_string())?;
        Ok(digest(payload))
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
            sqlx::query("UPDATE offline_queue SET report=? WHERE package=?")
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
            sqlx::query_scalar("SELECT receipt FROM offline_queue ORDER BY id")
                .fetch_all(&rt.db.1)
                .await?;
        assert_eq!(receipts, vec![None, Some(receipt.to_string())]);
        Ok(())
    }
}
