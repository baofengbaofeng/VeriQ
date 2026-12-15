//! Only the API loads the installation key. Signed envelopes carry the exact
//! published script, no execution credentials or online authorization.
use super::*;
use auth::Access;
use ring::signature::Ed25519KeyPair;
use std::{io::Read, path::PathBuf};

pub(super) fn key() -> anyhow::Result<Option<Arc<Ed25519KeyPair>>> {
    let Some(path) = std::env::var_os("VERIQ_OFFLINE_SIGNING_KEY_FILE") else {
        return Ok(None);
    };
    let path = PathBuf::from(path);
    anyhow::ensure!(
        path.is_absolute() && path.symlink_metadata()?.is_file(),
        "invalid offline key file"
    );
    let mut options = std::fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    let meta = file.metadata()?;
    anyhow::ensure!(meta.is_file() && meta.len() <= 1024, "invalid offline key");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        anyhow::ensure!(
            meta.mode() & 0o077 == 0 && meta.nlink() == 1,
            "offline key must be private"
        );
    }
    let mut bytes = Vec::new();
    file.take(1025).read_to_end(&mut bytes)?;
    let pair = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&bytes);
    bytes.fill(0);
    Ok(Some(Arc::new(pair.map_err(|_| {
        anyhow::anyhow!("invalid offline signing key")
    })?)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Issue {
    request_id: Uuid,
    publication_id: Uuid,
    runtime_id: Uuid,
    valid_seconds: i64,
}

pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    path: &[&str],
) -> Result<Response> {
    checked(a.execute && a.download, FORBIDDEN)?;
    checked(r.query.is_empty(), INVALID)?;
    let (w, u) = (a.w, a.uid);
    if let ("GET", [package]) = (r.method, path) {
        let row=query("SELECT o.public_id,r.public_id runtime,p.public_id publication,o.expires_at,HEX(o.payload_hash) hash,
            q.attempt_key,q.public_id receipt,q.outcome,q.manifest,q.created_at
            FROM offline_packages o JOIN runtimes r ON r.workspace_id=o.workspace_id AND r.id=o.runtime_id
            JOIN publications p ON p.id=o.publication_id AND p.workspace_id=o.workspace_id
            LEFT JOIN offline_reports q ON q.workspace_id=o.workspace_id AND o.report_id=q.id AND q.deleted=0
            WHERE o.workspace_id=? AND o.public_id=? AND o.created_by=? AND o.deleted=0")
            .bind(w).bind(package).bind(u).fetch_one(db).await?;
        let mut data = json!({"source":"OFFLINE_IMPORT","packageId":row.get::<String,_>("public_id"),
            "runtimeId":row.get::<String,_>("runtime"),"publicationId":row.get::<String,_>("publication"),
            "expiresAt":timestamp(row.get("expires_at")),"packageSha256":row.get::<String,_>("hash").to_lowercase(),
            "report":null});
        if let Some(receipt) = row.try_get::<Option<String>, _>("receipt")? {
            data["report"] = json!({"receipt":receipt,"attemptId":row.get::<String,_>("attempt_key"),
                "outcome":row.get::<String,_>("outcome"),"manifest":row.try_get::<Value,_>("manifest")?,
                "importedAt":timestamp(row.get("created_at"))});
        }
        return Ok(response(data));
    }
    checked(r.method == "POST" && path.is_empty(), MISSING)?;
    let signer = r
        .app
        .signing
        .as_ref()
        .ok_or(Fault(409, "OFFLINE_SIGNING_DISABLED"))?;
    let input: Issue = parse(r.body)?;
    checked(
        !input.request_id.is_nil() && (120..=86400).contains(&input.valid_seconds),
        INVALID,
    )?;
    let request = input.request_id.to_string();
    let fingerprint = digest(veriq_crypto::canonical_json(parse(r.body)?));
    let device=query("SELECT d.id,d.engine,a.public_id actor FROM runtimes d
        JOIN device_permissions dp ON d.id=dp.runtime_id AND d.workspace_id=dp.workspace_id
        JOIN accounts a ON a.id=dp.owner_id
        WHERE d.workspace_id=? AND d.public_id=? AND dp.owner_id=? AND d.deleted=0 AND d.enrolled=1 AND dp.deleted=0 AND a.deleted=0 FOR UPDATE")
        .bind(w).bind(input.runtime_id.to_string()).bind(u).fetch_optional(&mut *db).await?.ok_or(FORBIDDEN)?;
    let publication=query("SELECT p.id,p.script,p.digest,p.title,p.timeout_ms,p.engine,p.frozen,p.resource_key,p.inventory,
        UTC_TIMESTAMP(6) issued FROM publications p WHERE p.workspace_id=? AND p.public_id=? AND p.deleted=0 FOR SHARE")
        .bind(w).bind(input.publication_id.to_string()).fetch_one(&mut *db).await?;
    let engine: String = device.get("engine");
    let timeout: i32 = publication.get("timeout_ms");
    let inventory: Value = publication.try_get("inventory")?;
    // Managed bindings, external dependencies and shared locks need online reauthorization.
    checked(
        publication.get::<String, _>("engine") == engine
            && inventory["engineId"] == engine
            && inventory["reviewSha256"].is_string()
            && publication
                .try_get::<Option<String>, _>("resource_key")?
                .is_none()
            && publication.try_get::<Value, _>("frozen")? == json!([])
            && (101..=60000).contains(&timeout),
        Fault(409, "OFFLINE_DEPENDENCY_UNAVAILABLE"),
    )?;
    let script: String = publication.get("script");
    let hash: Vec<u8> = publication.get("digest");
    checked(hash == digest(&script), CONFLICT)?;
    let issued: NaiveDateTime = publication.get("issued");
    let expires = issued + chrono::Duration::seconds(input.valid_seconds);
    let package = id();
    let payload = veriq_crypto::canonical_json(json!({
        "v":1,"packageId":package,"publicationId":input.publication_id,"runtimeId":input.runtime_id,"workspaceId":wid,"server":r.app.origin,
        "user":device.get::<String,_>("actor"),"issuedAt":timestamp(issued),"expiresAt":timestamp(expires),
        "engineId":engine,"title":publication.get::<String,_>("title"),"sha256":hex::encode(&hash),
        "script":script,"data":{},"timeoutMs":timeout
    }));
    let signature = hex::encode(signer.sign(payload.as_bytes()).as_ref());
    let envelope = json!({"payload":payload,"signature":signature});
    checked(
        envelope.to_string().len() <= 768 * 1024,
        Fault(413, "OFFLINE_PACKAGE_TOO_LARGE"),
    )?;
    query("INSERT INTO offline_packages(workspace_id,public_id,runtime_id,publication_id,request_key,request_hash,payload_hash,script_hash,envelope,expires_at,created_by,updated_by)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id")
        .bind(w).bind(&package).bind(device.get::<i64,_>("id")).bind(publication.get::<i64,_>("id"))
        .bind(&request).bind(&fingerprint).bind(digest(payload)).bind(hash).bind(envelope).bind(expires).bind(u).bind(u).execute(&mut *db).await?;
    let record=query("SELECT public_id,request_hash,envelope,deleted FROM offline_packages WHERE workspace_id=? AND created_by=? AND request_key=? FOR UPDATE")
        .bind(w).bind(u).bind(&request).fetch_one(&mut *db).await?;
    checked(
        record.get::<Vec<u8>, _>("request_hash") == fingerprint
            && record.get::<i8, _>("deleted") == 0,
        CONFLICT,
    )?;
    if record.get::<String, _>("public_id") == package {
        audit(db, w, &u.to_string(), "offline.issued", &package, r.rid).await?;
    }
    Ok(response(record.try_get("envelope")?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Manifest {
    source: String,
    package_sha256: String,
    script_sha256: String,
    reason: String,
    artifacts: Vec<Artifact>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Artifact {
    name: String,
    size: u64,
    sha256: String,
}
pub(super) fn manifest(package: &MySqlRow, value: &Value) -> Result<()> {
    let m: Manifest = serde_json::from_value(value.clone()).map_err(|_| INVALID)?;
    checked(
        m.source == "OFFLINE"
            && m.package_sha256 == hex::encode(package.get::<Vec<u8>, _>("payload_hash"))
            && m.script_sha256 == hex::encode(package.get::<Vec<u8>, _>("script_hash")),
        CONFLICT,
    )?;
    let mut names = std::collections::BTreeSet::new();
    let mut hashes = std::collections::BTreeSet::new();
    checked(
        matches!(
            m.reason.as_str(),
            "COMPLETED"
                | "DEADLINE_EXCEEDED"
                | "TERMINATED"
                | "CANCELLED"
                | "AGENT_DISCONNECTED"
                | "BROWSER_CRASH"
                | "ENGINE_MISMATCH"
                | "ENGINE_UNAVAILABLE"
                | "SCRIPT_ERROR"
                | "WORKER_OR_PROTOCOL_FAILURE"
        ) && m.artifacts.len() <= 4
            && m.artifacts.iter().all(|a| {
                (1..=134217728).contains(&a.size)
                    && a.sha256.len() == 64
                    && a.sha256
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                    && matches!(
                        a.name.as_str(),
                        "screenshot.png" | "trace.zip" | "video.webm" | "downloads.tar"
                    )
                    && names.insert(&a.name)
                    && hashes.insert(&a.sha256)
            }),
        INVALID,
    )
}

// Replaying a matching report can populate declarations for an import that
// predates evidence transfer. A receipt never authorizes an undeclared digest.
pub(super) async fn declare(
    db: &mut Db,
    d: &runtime::Device,
    report: i64,
    manifest: &Value,
) -> Result<()> {
    let files: Manifest = serde_json::from_value(manifest.clone()).map_err(|_| INVALID)?;
    for file in files.artifacts {
        query("INSERT INTO offline_uploads(workspace_id,public_id,report_id,digest,size_bytes,chunks,created_by,updated_by)
            VALUES(?,?,?,UNHEX(?),?,JSON_ARRAY(),?,?) ON DUPLICATE KEY UPDATE id=id")
            .bind(d.w).bind(id()).bind(report).bind(file.sha256).bind(file.size).bind(d.pk).bind(d.pk).execute(&mut *db).await?;
    }
    Ok(())
}

async fn evidence(
    db: &mut Db,
    r: &Request<'_>,
    wid: &str,
    package: &str,
    hash: &str,
) -> Result<(i64, i64, String, i64)> {
    let uid = auth::actor(db, r).await?;
    let access = auth::access(db, uid, wid).await?;
    checked(
        access.download && access.environment && access.execute,
        FORBIDDEN,
    )?;
    let (key,size):(String,i64)=sqlx::query_as("SELECT f.object_key,f.size_bytes FROM offline_packages p
        JOIN offline_reports o ON p.report_id=o.id AND p.workspace_id=o.workspace_id AND p.runtime_id=o.runtime_id
        JOIN offline_uploads f ON f.workspace_id=o.workspace_id AND f.report_id=o.id AND f.created_by=o.runtime_id
        WHERE p.workspace_id=? AND p.public_id=? AND p.created_by=? AND f.digest=UNHEX(?)
        AND p.deleted=0 AND o.deleted=0 AND f.deleted=0 AND f.sealed=1 FOR SHARE")
        .bind(access.w).bind(package).bind(uid).bind(hash).fetch_optional(&mut *db).await?.ok_or(MISSING)?;
    Ok((uid, access.w, key, size))
}

pub(super) async fn download(
    r: &Request<'_>,
    wid: &str,
    package: &str,
    hash: &str,
) -> Result<Response> {
    checked(
        r.query.is_empty()
            && hash.len() == 64
            && hash
                .bytes()
                .all(|v| v.is_ascii_hexdigit() && !v.is_ascii_uppercase()),
        INVALID,
    )?;
    let mut tx = r.app.pool.begin().await?;
    let initial = evidence(&mut tx, r, wid, package, hash).await?;
    tx.commit().await?;
    let bytes = r.app.store.get(&initial.2).await?;
    let expected = hex::decode(hash).map_err(|_| INVALID)?;
    let size = initial.3;
    let verified = tokio::task::spawn_blocking(move || {
        (bytes.len() as i64 == size && digest(&bytes) == expected).then_some(bytes)
    })
    .await
    .map_err(|_| BUSY)?
    .ok_or(Fault(410, "EVIDENCE_CORRUPT"))?;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    checked(
        evidence(&mut tx, r, wid, package, hash).await? == initial,
        FORBIDDEN,
    )?;
    audit(
        &mut tx,
        initial.1,
        &initial.0.to_string(),
        "offline.artifact.read",
        package,
        r.rid,
    )
    .await?;
    tx.commit().await?;
    Ok((
        [
            ("content-type", "application/octet-stream"),
            ("content-disposition", "attachment"),
            ("cache-control", "no-store"),
            ("x-content-type-options", "nosniff"),
        ],
        verified,
    )
        .into_response())
}
