//! Stop-bound evidence transfers. Serialize reservations on the attempt, never
//! hold a database lock while touching storage, and reauthorize every commit.
mod lifecycle;
use super::*;
use std::collections::BTreeMap;
use tokio::sync::Semaphore;

pub(super) const MAX_BYTES: i64 = 128 * 1024 * 1024;
const CHUNK: i64 = 1024 * 1024;
static ASSEMBLY: Semaphore = Semaphore::const_new(2);
static WAITING: Semaphore = Semaphore::const_new(32);

// Never keep a transaction or assembled bytes in the wait queue. In a completion
// burst, wait briefly for the two memory-intensive assembly slots before returning 503.
async fn assembly_slot<'a>(
    running: &'a Semaphore,
    waiting: &Semaphore,
    budget: Duration,
) -> Result<tokio::sync::SemaphorePermit<'a>> {
    let _ticket = waiting.try_acquire().map_err(|_| BUSY)?;
    tokio::time::timeout(budget, running.acquire())
        .await
        .map_err(|_| BUSY)?
        .map_err(|_| BUSY)
}

pub(super) use protocol::UploadDeclaration as Declaration;
fn valid_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn declarations(files: Vec<Declaration>) -> Result<BTreeMap<String, i64>> {
    checked(files.len() <= 4, INVALID)?;
    let mut plan = BTreeMap::new();
    for file in files {
        checked(
            valid_hash(&file.sha256) && (1..=MAX_BYTES).contains(&file.size),
            INVALID,
        )?;
        checked(plan.insert(file.sha256, file.size).is_none(), INVALID)?;
    }
    Ok(plan)
}
pub(super) async fn check_capture(db: &mut Db, attempt: i64) -> Result<()> {
    let sensitive: Option<i8> =
        query_scalar("SELECT is_sensitive FROM veriq_attempt_evidence_policies WHERE attempt_id=?")
            .bind(attempt)
            .fetch_optional(db)
            .await?;
    checked(sensitive != Some(1), FORBIDDEN)
}

pub(super) async fn declare(
    db: &mut Db,
    d: &runtime::Device,
    attempt: i64,
    files: Vec<Declaration>,
    replay: bool,
) -> Result<()> {
    let plan = declarations(files)?;
    if replay {
        let rows = sqlx::query_as::<_, (String, i64)>(
            "SELECT LOWER(HEX(digest)),size_bytes FROM veriq_uploads WHERE attempt_id=?",
        )
        .bind(attempt)
        .fetch_all(db)
        .await?;
        return checked(plan == rows.into_iter().collect(), CONFLICT);
    }
    if !plan.is_empty() {
        check_capture(db, attempt).await?;
    }
    for (hash, size) in plan {
        query("INSERT INTO veriq_uploads(workspace_id,public_id,attempt_id,digest,size_bytes,chunks,created_by,\
                cleanup_at)
            VALUES(?,?,?,UNHEX(?),?,JSON_ARRAY(),?,UTC_TIMESTAMP(6)+INTERVAL 25 HOUR)")
            .bind(d.w).bind(id()).bind(attempt).bind(hash).bind(size).bind(d.pk).execute(&mut *db).await?;
    }
    Ok(())
}

pub(super) async fn require_sealed(db: &mut Db, attempt: i64, files: &[String]) -> Result<()> {
    let rows = sqlx::query_as::<_, (String, i8)>(
        "SELECT LOWER(HEX(digest)),sealed FROM veriq_uploads WHERE attempt_id=?",
    )
    .bind(attempt)
    .fetch_all(db)
    .await?;
    checked(
        rows.iter()
            .all(|(hash, sealed)| *sealed == 1 && files.contains(hash)),
        CONFLICT,
    )
}

#[derive(Clone, Copy)]
pub(super) enum Target<'a> {
    Attempt(&'a str),
    Offline(&'a str),
}
impl<'a> Target<'a> {
    fn identifier(self) -> &'a str {
        match self {
            Self::Attempt(id) | Self::Offline(id) => id,
        }
    }
    fn table(self) -> &'static str {
        match self {
            Self::Attempt(_) => "veriq_uploads",
            Self::Offline(_) => "veriq_offline_uploads",
        }
    }
}
struct Upload {
    pk: i64,
    workspace: i64,
    attempt: i64,
    namespace: String,
    total: i64,
    offset: i64,
    chunks: Vec<String>,
    sealed: bool,
}
impl Upload {
    fn status(&self) -> Response {
        let confirmed = self.confirmed();
        Json(protocol::UploadCursor {
            size: self.total,
            offset: self.offset,
            complete: self.sealed,
            chunks: self.chunks[..confirmed].to_vec(),
            chunk_size: CHUNK,
        })
        .into_response()
    }
    fn confirmed(&self) -> usize {
        ((self.offset + CHUNK - 1) / CHUNK) as usize
    }
    fn key(&self, index: usize) -> String {
        format!(
            "{}/{}/{}-{}",
            self.workspace, self.namespace, index, self.chunks[index]
        )
    }
    async fn load(db: &mut Db, r: &Request<'_>, target: Target<'_>, hash: &str) -> Result<Self> {
        let d = runtime::device(db, r).await?;
        let aid = target.identifier();
        if let Target::Offline(receipt) = target {
            checked(
                header(r.headers, "x-fencing-token").is_none()
                    && header(r.headers, "x-lease-token").is_none(),
                INVALID,
            )?;
            let row=query("SELECT f.*,f.report_id AS attempt_id FROM veriq_offline_reports o
                JOIN veriq_offline_packages p ON p.workspace_id=o.workspace_id AND p.report_id=o.id AND \
                    p.runtime_id=o.runtime_id
                JOIN veriq_device_permissions dp ON dp.workspace_id=o.workspace_id AND \
                    dp.runtime_id=o.runtime_id AND dp.owner_id=p.created_by
                JOIN veriq_effective_memberships m ON m.workspace_id=o.workspace_id AND m.account_id=p.created_by
                JOIN veriq_offline_uploads f ON f.workspace_id=o.workspace_id AND f.report_id=o.id AND \
                    f.created_by=o.runtime_id
                WHERE o.workspace_id=? AND o.runtime_id=? AND o.public_id=? AND f.digest=UNHEX(?)
                AND o.deleted=0 AND p.deleted=0 AND dp.deleted=0 AND m.deleted=0 AND f.deleted=0
                AND JSON_CONTAINS(m.permissions,JSON_QUOTE('download')) AND JSON_CONTAINS(m.permissions,\
                    JSON_QUOTE('execute'))
                FOR UPDATE").bind(d.w).bind(d.pk).bind(receipt).bind(hash)
                .fetch_optional(&mut *db).await?.ok_or(FORBIDDEN)?;
            let upload = Self::decode(&row)?;
            if !upload.sealed && (!upload.chunks.is_empty() || r.method == "PUT") {
                lifecycle::activity(db, &upload, &d, r.rid).await?;
            }
            return Ok(upload);
        }
        let a = runtime::attempt(
            db,
            &d,
            aid,
            header(r.headers, "x-fencing-token").ok_or(UNAUTH)?,
            Some(header(r.headers, "x-lease-token").ok_or(UNAUTH)?),
        )
        .await?;
        checked(
            a.get::<String, _>("phase") == "SETTLING"
                && a.get::<String, _>("capacity") == "RELEASED"
                && a.get::<PlainDateTime, _>("expires_at")
                    > a.get::<PlainDateTime, _>("server_time"),
            CONFLICT,
        )?;
        let attempt = a.get::<i64, _>("id");
        let row = query(
            "SELECT * FROM veriq_uploads WHERE workspace_id=? AND attempt_id=? AND digest=UNHEX(?) \
                FOR UPDATE",
        )
        .bind(d.w)
        .bind(attempt)
        .bind(hash)
        .fetch_one(db)
        .await?;
        Self::decode(&row)
    }
    fn decode(row: &MySqlRow) -> Result<Self> {
        let u = Self {
            pk: row.get("id"),
            workspace: row.get("workspace_id"),
            attempt: row.get("attempt_id"),
            namespace: row.get("public_id"),
            total: row.get("size_bytes"),
            offset: row.get("confirmed_bytes"),
            chunks: serde_json::from_value(row.get("chunks")).map_err(|_| BUSY)?,
            sealed: row.get::<i8, _>("sealed") == 1,
        };
        checked(
            Uuid::parse_str(&u.namespace).is_ok()
                && (1..=MAX_BYTES).contains(&u.total)
                && (0..=u.total).contains(&u.offset)
                && (u.offset == u.total || u.offset % CHUNK == 0)
                && u.chunks.len() >= u.confirmed()
                && u.chunks.len() <= u.confirmed() + 1
                && u.chunks.iter().all(|v| valid_hash(v)),
            BUSY,
        )?;
        Ok(u)
    }
}

fn decimal(value: &str) -> Result<i64> {
    let number = value.parse::<i64>().map_err(|_| INVALID)?;
    checked(number >= 0 && number.to_string() == value, INVALID)?;
    Ok(number)
}
pub(super) async fn dispatch(r: &Request<'_>, target: Target<'_>, hash: &str) -> Result<Response> {
    checked(
        valid_hash(hash)
            && Uuid::parse_str(target.identifier())
                .is_ok_and(|id| id.to_string() == target.identifier())
            && r.query.is_empty(),
        INVALID,
    )?;
    if r.method == "PUT" {
        checked(
            header(r.headers, "content-type") == Some("application/octet-stream")
                && (1..=CHUNK as usize).contains(&r.body.len()),
            INVALID,
        )?;
        let offset = decimal(header(r.headers, "x-upload-offset").ok_or(INVALID)?)?;
        let sum = header(r.headers, "x-chunk-sha256").ok_or(INVALID)?;
        checked(
            valid_hash(sum) && hex::encode(digest(r.body)) == sum,
            INVALID,
        )?;
        return append(r, target, hash, offset, sum).await;
    }
    checked(matches!(r.method, "GET" | "POST"), MISSING)?;
    checked(r.body.is_empty(), INVALID)?;
    let mut tx = r.app.pool.begin().await?;
    let upload = Upload::load(&mut tx, r, target, hash).await?;
    checked(
        r.method != "POST" || upload.offset == upload.total,
        CONFLICT,
    )?;
    tx.commit().await?;
    match r.method {
        "GET" => Ok(upload.status()),
        "POST" if upload.sealed => Ok(upload.status()),
        "POST" => seal(r, target, hash, upload).await,
        _ => Err(MISSING),
    }
}

async fn append(
    r: &Request<'_>,
    target: Target<'_>,
    hash: &str,
    offset: i64,
    sum: &str,
) -> Result<Response> {
    let mut tx = r.app.pool.begin().await?;
    let mut u = Upload::load(&mut tx, r, target, hash).await?;
    checked(
        offset <= u.offset && offset < u.total && offset % CHUNK == 0,
        CONFLICT,
    )?;
    let size = r.body.len() as i64;
    checked(size == (u.total - offset).min(CHUNK), INVALID)?;
    let index = (offset / CHUNK) as usize;
    if let Some(reserved) = u.chunks.get(index) {
        checked(reserved == sum, CONFLICT)?;
        if offset < u.offset {
            tx.commit().await?;
            return Ok(u.status());
        }
    } else {
        // Reserve one immutable hash before I/O. A retry may only write the same bytes.
        u.chunks.push(sum.to_owned());
        query(&format!(
            "UPDATE {} SET chunks=? WHERE id=?",
            target.table()
        ))
        .bind(json!(&u.chunks))
        .bind(u.pk)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    r.app.store.put(&u.key(index), r.body).await?;
    if matches!(target, Target::Offline(_)) {
        lifecycle::after_write(&r.app.pool, &u).await?;
    }
    let mut tx = r.app.pool.begin().await?;
    let mut current = Upload::load(&mut tx, r, target, hash).await?;
    checked(
        current.pk == u.pk
            && current.namespace == u.namespace
            && current.chunks.get(index) == Some(&u.chunks[index]),
        CONFLICT,
    )?;
    if current.offset == offset {
        current.offset += size;
        query(&format!(
            "UPDATE {} SET confirmed_bytes=? WHERE id=?",
            target.table()
        ))
        .bind(current.offset)
        .bind(u.pk)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(current.status())
}

async fn assemble(store: &storage::Store, u: &Upload, hash: &str) -> Result<Vec<u8>> {
    let mut bytes = Vec::with_capacity(u.total as usize);
    for (index, sum) in u.chunks.iter().enumerate() {
        let part = store.get(&u.key(index)).await?;
        checked(
            part.len() as i64 == (u.total - index as i64 * CHUNK).min(CHUNK)
                && hex::encode(digest(&part)) == *sum,
            Fault(410, "EVIDENCE_CORRUPT"),
        )?;
        bytes.extend(part);
    }
    let (bytes, computed) = tokio::task::spawn_blocking(move || {
        let h = hex::encode(digest(&bytes));
        (bytes, h)
    })
    .await
    .map_err(|_| BUSY)?;
    checked(bytes.len() as i64 == u.total && computed == hash, INVALID)?;
    Ok(bytes)
}

async fn seal(r: &Request<'_>, target: Target<'_>, hash: &str, u: Upload) -> Result<Response> {
    checked(u.offset == u.total, CONFLICT)?;
    let namespace = match target {
        Target::Attempt(id) => id,
        Target::Offline(_) => &u.namespace,
    };
    let key = format!("{}/{namespace}/{hash}", u.workspace);
    {
        let _permit = assembly_slot(&ASSEMBLY, &WAITING, Duration::from_secs(1)).await?;
        let bytes = assemble(&r.app.store, &u, hash).await?;
        r.app.store.put(&key, &bytes).await?;
    }
    if matches!(target, Target::Offline(_)) {
        lifecycle::after_write(&r.app.pool, &u).await?;
    }
    let mut tx = r.app.pool.begin().await?;
    let mut current = Upload::load(&mut tx, r, target, hash).await?;
    checked(
        current.pk == u.pk && current.namespace == u.namespace && current.chunks == u.chunks,
        CONFLICT,
    )?;
    if !current.sealed
        && let Target::Offline(receipt) = target
    {
        lifecycle::sealed(&mut tx, &u, receipt, r.rid).await?;
        query("UPDATE veriq_offline_uploads SET sealed=1,object_key=?,cleanup_at=UTC_TIMESTAMP(6)+INTERVAL 5 \
                MINUTE WHERE id=?")
            .bind(&key).bind(u.pk).execute(&mut *tx).await?;
        audit(
            &mut tx,
            u.workspace,
            receipt,
            "offline.artifact.sealed",
            hash,
            r.rid,
        )
        .await?;
        current.sealed = true;
    } else if !current.sealed {
        query(
            "INSERT INTO veriq_artifacts(workspace_id,public_id,attempt_id,digest,size_bytes,object_key)
          VALUES(?,?,?,UNHEX(?),?,?) ON DUPLICATE KEY UPDATE id=id",
        )
        .bind(u.workspace)
        .bind(id())
        .bind(u.attempt)
        .bind(hash)
        .bind(u.total)
        .bind(&key)
        .execute(&mut *tx)
        .await?;
        let known: Option<i64> = query_scalar(
            "SELECT id FROM veriq_artifacts WHERE attempt_id=? AND \
                digest=UNHEX(?) AND size_bytes=? AND object_key=? AND deleted=0",
        )
        .bind(u.attempt)
        .bind(hash)
        .bind(u.total)
        .bind(&key)
        .fetch_optional(&mut *tx)
        .await?;
        checked(known.is_some(), CONFLICT)?;
        query(
            "UPDATE veriq_uploads SET sealed=1,cleanup_at=UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE WHERE id=?",
        )
        .bind(u.pk)
        .execute(&mut *tx)
        .await?;
        current.sealed = true;
    }
    tx.commit().await?;
    Ok(current.status())
}

// Retain the cursor and digests for retries. Only remove private staging
// keys, and keep a retry deadline if the worker or the object store fails.
pub(super) async fn cleanup(app: &App) -> Result<()> {
    let attempts = cleanup_one(app, false).await;
    let sealed = cleanup_one(app, true).await;
    let interrupted = lifecycle::cleanup(app).await;
    attempts.and(sealed).and(interrupted)
}
async fn cleanup_one(app: &App, offline: bool) -> Result<()> {
    let mut tx = app.pool.begin().await?;
    let row=query(if offline {
        "SELECT *,report_id AS attempt_id FROM veriq_offline_uploads WHERE deleted=0 AND sealed=1 AND \
                cleanup_at<=UTC_TIMESTAMP(6)
        ORDER BY cleanup_at,id LIMIT 1 FOR UPDATE SKIP LOCKED"
    } else {
        "SELECT * FROM veriq_uploads WHERE deleted=0 AND cleanup_at<=UTC_TIMESTAMP(6)
        ORDER BY cleanup_at,id LIMIT 1 FOR UPDATE SKIP LOCKED"
    })
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        tx.commit().await?;
        return Ok(());
    };
    let u = Upload::decode(&row)?;
    let table = if offline {
        "veriq_offline_uploads"
    } else {
        "veriq_uploads"
    };
    query(&format!(
        "UPDATE {table} SET cleanup_at=UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE WHERE id=?"
    ))
    .bind(u.pk)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    for i in 0..u.chunks.len() {
        app.store.remove_object(&u.key(i)).await?;
    }
    query(if offline {
        "UPDATE veriq_offline_uploads SET cleanup_at=NULL WHERE id=?"
    } else {
        "UPDATE veriq_uploads SET deleted=1,cleanup_at=NULL WHERE id=?"
    })
    .bind(u.pk)
    .execute(&app.pool)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn assembly_bursts_have_bounded_wait_and_preserve_the_memory_limit() {
        let running = Semaphore::new(2);
        let waiting = Semaphore::new(1);
        let budget = Duration::from_secs(1);
        let first = assembly_slot(&running, &waiting, budget).await.unwrap();
        let second = assembly_slot(&running, &waiting, budget).await.unwrap();
        assert_eq!(running.available_permits(), 0);
        assert_eq!(
            assembly_slot(&running, &waiting, Duration::from_millis(1))
                .await
                .unwrap_err()
                .0,
            503
        );
        assert_eq!(waiting.available_permits(), 1);
        let third = assembly_slot(&running, &waiting, budget);
        tokio::pin!(third);
        tokio::select! {
            biased;
            _=&mut third=>panic!("assembly budget exceeded"),
            _=tokio::task::yield_now()=>{}
        }
        assert_eq!(waiting.available_permits(), 0);
        assert_eq!(
            assembly_slot(&running, &waiting, budget)
                .await
                .unwrap_err()
                .0,
            503
        );
        drop(first);
        let permit = third.await.unwrap();
        assert_eq!(waiting.available_permits(), 1);
        assert_eq!(running.available_permits(), 0);
        drop((second, permit));
        assert_eq!(running.available_permits(), 2);
    }

    #[test]
    fn reject_invalid_plans_and_offsets() {
        let item = || Declaration {
            sha256: "b".repeat(64),
            size: MAX_BYTES,
        };
        assert!(declarations(vec![item()]).is_ok());
        assert!(declarations(vec![item(), item()]).is_err());
        assert!(
            declarations(vec![Declaration {
                size: MAX_BYTES + 1,
                ..item()
            }])
            .is_err()
        );
        assert!(!valid_hash(&"A".repeat(64)));
        for s in ["-1", "01", "+1", " 1", "9223372036854775808"] {
            assert!(decimal(s).is_err());
        }
    }

    #[tokio::test]
    async fn recheck_parts_and_whole_before_publication() {
        let root = std::env::temp_dir().join(id());
        let store = storage::Store::Local(root.clone());
        let data = b"original bytes";
        let hash = hex::encode(digest(data));
        let u = Upload {
            pk: 1,
            workspace: 1,
            attempt: 1,
            namespace: id(),
            total: data.len() as i64,
            offset: data.len() as i64,
            chunks: vec![hash.clone()],
            sealed: false,
        };
        let key = u.key(0);
        store.put(&key, data).await.unwrap();
        assert_eq!(assemble(&store, &u, &hash).await.unwrap(), data);
        assert_eq!(
            assemble(&store, &u, &"0".repeat(64)).await.unwrap_err().0,
            422
        );
        tokio::fs::write(root.join(&key), b"modified bytes")
            .await
            .unwrap();
        assert_eq!(assemble(&store, &u, &hash).await.unwrap_err().0, 410);
        store.remove_object(&key).await.unwrap();
        store.remove_object(&key).await.unwrap();
        assert_eq!(assemble(&store, &u, &hash).await.unwrap_err().0, 410);
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}
