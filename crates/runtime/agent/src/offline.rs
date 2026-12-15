//! Headless, single-use offline assignments. The trust anchor is operator provisioned,
//! never selected by a package. No online credential is loaded in this mode.
use crate::{
    Journal, Metrics, Pressure, Runtime, executor,
    journal::{Record, digest},
    profile,
    transport::{Api, Assignment, boot_ms},
};
use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Utc};
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{env, fs, path::PathBuf};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Package {
    v: u8,
    package_id: Uuid,
    publication_id: Option<Uuid>,
    runtime_id: Uuid,
    workspace_id: Uuid,
    server: String,
    user: String,
    issued_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
    engine_id: String,
    title: String,
    sha256: String,
    script: String,
    data: Value,
    timeout_ms: u64,
}

fn verify(raw: &[u8], key: &[u8]) -> Result<(Package, String)> {
    let envelope: Envelope = serde_json::from_slice(raw)?;
    let bytes = envelope.payload.as_bytes();
    UnparsedPublicKey::new(&ED25519, key)
        .verify(bytes, &hex::decode(envelope.signature)?)
        .map_err(|_| anyhow::anyhow!("signature verification failed"))?;
    let p: Package = serde_json::from_slice(bytes)?;
    ensure!(
        p.v == 1
            && p.engine_id == crate::ENGINE
            && p.sha256 == digest(&p.script)
            && !p.script.trim().is_empty()
            && !p.title.trim().is_empty()
            && p.data.is_object()
            && (101..=60000).contains(&p.timeout_ms)
            && p.issued_at <= Utc::now()
            && p.expires_at > Utc::now(),
        "invalid offline authorization"
    );
    Ok((p, digest(bytes)))
}

pub async fn run(root: PathBuf, db: Journal, path: PathBuf) -> Result<()> {
    ensure!(
        fs::metadata(&path)?.len() <= 768 * 1024,
        "package too large"
    );
    let key = fs::read(env::var("VERIQ_OFFLINE_PUBLIC_KEY")?)?;
    let (p, hash) = verify(&fs::read(path)?, &key)?;
    let api = Api::new(env::var("VERIQ_SERVER")?, String::new())?;
    ensure!(
        p.server == api.server
            && p.runtime_id.to_string() == env::var("VERIQ_DEVICE")?
            && p.workspace_id.to_string() == env::var("VERIQ_WORKSPACE")?
            && p.user == env::var("VERIQ_USER").unwrap_or_else(|_| "local".into()),
        "scope mismatch"
    );
    let supervisor = env::var_os("VERIQ_SUPERVISOR")
        .map(PathBuf::from)
        .unwrap_or(env::current_exe()?.with_file_name(crate::SUPERVISOR))
        .canonicalize()?;
    let binding = json!([api.server, p.workspace_id, p.runtime_id, p.user]).to_string();
    let (policy, paused) = db.policy(&binding, 1).await?;
    let rt = Runtime {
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
    let metrics = Metrics::read(&rt.root, Metrics::default())?;
    if let Some(reason) = Pressure::offline_denial(&policy, metrics) {
        tracing::warn!(target:"veriq.runtime",source="agent",event="offline.admission_denied",
            reason, total_mib=metrics.total, available_mib=metrics.total.saturating_sub(metrics.memory),
            disk_mib=metrics.disk, memory_reserve_mib=policy.memory, disk_reserve_mib=policy.disk,
            cores=metrics.cores);
        anyhow::bail!("admission denied: {reason}");
    }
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
    let remain = (p.expires_at - Utc::now()).num_milliseconds();
    ensure!(remain > 5000, "insufficient authorization");
    let deadline = boot_ms() + remain as u64 - 5000;
    let mut metadata = serde_json::to_value(&a)?;
    metadata["publicationId"] = json!(p.publication_id);
    let mut tx = rt.db.0.begin().await?;
    sqlx::query("INSERT INTO attempt_journal(slot,attempt,assignment,phase,started) VALUES(1,?,?,'PREPARING',?)")
        .bind(id.to_string()).bind(metadata.to_string()).bind(Utc::now().to_rfc3339()).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO offline_queue(package,attempt,digest) VALUES(?,?,?)")
        .bind(p.package_id.to_string())
        .bind(id.to_string())
        .bind(hash)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let (_cancel, rx) = tokio::sync::watch::channel(false);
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

pub async fn export(rt: &Runtime, a: &Assignment, record: &Record) -> Result<bool> {
    let id = a.attempt_id.to_string();
    let hash: Option<String> =
        sqlx::query_scalar("SELECT digest FROM offline_queue WHERE attempt=?")
            .bind(&id)
            .fetch_optional(&rt.db.0)
            .await?;
    let Some(hash) = hash else { return Ok(false) };
    let terminal: Value =
        serde_json::from_str(record.terminal.as_deref().context("missing terminal")?)?;
    let report=json!({"packageId":a.job_id,"attemptId":id,"proof":terminal["proof"],"outcome":terminal["outcome"],
        "manifest":{"source":"OFFLINE","packageSha256":hash,"scriptSha256":a.sha256,"reason":terminal["reason"],"artifacts":terminal["artifacts"]}}).to_string();
    let file = profile::dir(&rt.root, a.attempt_id).join("report.json");
    let output = report.clone();
    tokio::task::spawn_blocking(move || profile::persist(&file, &output)).await??;
    sqlx::query("UPDATE offline_queue SET report=?,updated_at=CURRENT_TIMESTAMP WHERE attempt=?")
        .bind(report)
        .bind(id)
        .execute(&rt.db.0)
        .await?;
    rt.db.close(a.attempt_id, Some("LOCAL_EXPORT")).await?;
    Ok(true)
}

pub async fn sync(rt: Runtime) -> Result<()> {
    // Scan the partial pending index, independent of completed history size.
    let pending: Option<(i64, String, String, Option<String>)> = sqlx::query_as(
        "SELECT o.id,o.report,j.assignment,r.receipt FROM offline_queue o
         JOIN attempt_journal j ON j.attempt=o.attempt AND j.deleted=0
         LEFT JOIN offline_receipts r ON r.attempt=o.attempt
         WHERE o.deleted=0 AND o.report IS NOT NULL AND o.receipt IS NULL
         ORDER BY o.updated_at,o.id LIMIT 1",
    )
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
        let plan = crate::uploads::plan(&value["manifest"])?;
        let dir = profile::dir(&rt.root, a.attempt_id);
        sqlx::query("UPDATE offline_queue SET updated_at=CURRENT_TIMESTAMP WHERE id=?")
            .bind(id)
            .execute(&rt.db.0)
            .await?;
        let receipt = rt.api.offline(report).await?;
        if let Some(original) = previous {
            ensure!(original == receipt.to_string(), "offline receipt changed");
        } else {
            sqlx::query("INSERT INTO offline_receipts(attempt,receipt) VALUES(?,?)")
                .bind(a.attempt_id.to_string())
                .bind(receipt.to_string())
                .execute(&rt.db.0)
                .await?;
        }
        for file in &plan {
            crate::uploads::transfer(&rt, &a, &dir, file, Some(receipt)).await?;
        }
        sqlx::query("UPDATE offline_queue SET receipt=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
            .bind(receipt.to_string())
            .bind(id)
            .execute(&rt.db.0)
            .await?;
    }
    Ok(())
}
