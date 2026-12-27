//! Track only offline generations that reserved storage. The report and manifest
//! survive reclamation. The next transfer starts in a new, disjoint namespace.
use super::*;

// The caller has already locked the runtime and manifest declaration. A failed
// request rolls back both this touch and any reservation it was about to make.
pub(super) async fn activity(
    db: &mut Db,
    u: &Upload,
    device: &runtime::Device,
    rid: &str,
) -> Result<()> {
    let phase: Option<String> = query_scalar(
        "SELECT phase FROM veriq_offline_upload_generations WHERE upload_id=? AND namespace=? FOR UPDATE",
    )
    .bind(u.pk)
    .bind(&u.namespace)
    .fetch_optional(&mut *db)
    .await?;
    if let Some(phase) = phase {
        checked(matches!(phase.as_str(), "ACTIVE" | "QUARANTINED"), CONFLICT)?;
        query("UPDATE veriq_offline_upload_generations g JOIN veriq_runtimes d ON d.workspace_id=g.workspace_id \
                AND d.id=?
            SET g.phase='ACTIVE',g.last_activity_at=UTC_TIMESTAMP(6),g.review_at=UTC_TIMESTAMP(6)+INTERVAL 7 DAY,
                g.device_state='ONLINE',g.device_epoch=d.epoch,g.updated_by=d.id
            WHERE g.upload_id=? AND g.namespace=?")
            .bind(device.pk).bind(u.pk).bind(&u.namespace).execute(&mut *db).await?;
        if phase == "ACTIVE" {
            return Ok(());
        }
        audit(
            db,
            u.workspace,
            &device.did,
            "offline.upload.resumed",
            &u.namespace,
            rid,
        )
        .await
    } else {
        query(
            "INSERT INTO veriq_offline_upload_generations
            (workspace_id,upload_id,namespace,generation,phase,device_state,device_epoch,
             review_at,retired_chunks,created_by,updated_by)
            SELECT d.workspace_id,?,?,COALESCE(MAX(g.generation),0)+1,'ACTIVE','ONLINE',d.epoch,
                UTC_TIMESTAMP(6)+INTERVAL 7 DAY,JSON_ARRAY(),d.id,d.id
            FROM veriq_runtimes d LEFT JOIN veriq_offline_upload_generations g ON g.upload_id=?
            WHERE d.id=? AND d.workspace_id=? GROUP BY d.id,d.workspace_id,d.epoch",
        )
        .bind(u.pk)
        .bind(&u.namespace)
        .bind(u.pk)
        .bind(device.pk)
        .bind(u.workspace)
        .execute(&mut *db)
        .await?;
        audit(
            db,
            u.workspace,
            &device.did,
            "offline.upload.started",
            &u.namespace,
            rid,
        )
        .await
    }
}

pub(super) async fn sealed(db: &mut Db, u: &Upload, receipt: &str, rid: &str) -> Result<()> {
    let rows = query(
        "UPDATE veriq_offline_upload_generations SET phase='SEALED'
        WHERE upload_id=? AND namespace=? AND phase='ACTIVE'",
    )
    .bind(u.pk)
    .bind(&u.namespace)
    .execute(&mut *db)
    .await?;
    checked(rows.rows_affected() == 1, CONFLICT)?;
    audit(
        db,
        u.workspace,
        receipt,
        "offline.upload.sealed",
        &u.namespace,
        rid,
    )
    .await
}

// A stalled writer may finish after the worker retired its generation. Fence the
// cleanup lease and schedule another pass even if the device is now revoked.
pub(super) async fn after_write(pool: &MySqlPool, u: &Upload) -> Result<()> {
    let mut tx = pool.begin().await?;
    let stale = query(
        "UPDATE veriq_offline_upload_generations SET phase='RECLAIMING',revision=revision+1,
        review_at=UTC_TIMESTAMP(6),next_index=0,updated_by=0
        WHERE upload_id=? AND namespace=? AND phase IN ('RECLAIMING','RECLAIMED')",
    )
    .bind(u.pk)
    .bind(&u.namespace)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if stale != 0 {
        audit(
            &mut tx,
            u.workspace,
            "maintenance",
            "offline.upload.late_write",
            &u.namespace,
            &id(),
        )
        .await?;
    }
    tx.commit().await?;
    checked(stale == 0, CONFLICT)
}

async fn review(pool: &MySqlPool) -> Result<()> {
    let mut tx = pool.begin().await?;
    let row = query("SELECT f.*,f.report_id AS attempt_id,g.id generation_id,g.phase,d.epoch,
        CASE WHEN d.deleted=1 OR d.enrolled=0 THEN 'REVOKED'
             WHEN d.last_seen>UTC_TIMESTAMP(6)-INTERVAL 15 SECOND THEN 'ONLINE' ELSE 'OFFLINE' END device_state
        FROM veriq_offline_upload_generations g
        JOIN veriq_offline_uploads f ON f.workspace_id=g.workspace_id AND f.id=g.upload_id AND f.public_id=g.namespace
        JOIN veriq_runtimes d ON d.workspace_id=f.workspace_id AND d.id=f.created_by
        WHERE g.phase IN ('ACTIVE','QUARANTINED') AND g.review_at<=UTC_TIMESTAMP(6)
            AND g.last_activity_at<=UTC_TIMESTAMP(6)-INTERVAL 7 DAY
            AND f.deleted=0 AND f.sealed=0 AND f.object_key IS NULL
        ORDER BY g.phase,g.review_at,g.id LIMIT 1 FOR UPDATE SKIP LOCKED")
        .fetch_optional(&mut *tx).await?;
    let Some(row) = row else {
        tx.commit().await?;
        return Ok(());
    };
    let u = Upload::decode(&row)?;
    let generation: i64 = row.try_get("generation_id")?;
    let state: &str = row.try_get("device_state")?;
    let epoch: i64 = row.try_get("epoch")?;
    let event = if row.try_get::<&str, _>("phase")? == "ACTIVE" {
        query("UPDATE veriq_offline_upload_generations SET phase='QUARANTINED',device_state=?,device_epoch=?,
            review_at=TIMESTAMPADD(HOUR,?,UTC_TIMESTAMP(6)),updated_by=0 WHERE id=?")
            .bind(state).bind(epoch).bind(if state=="ONLINE" {48} else {24})
            .bind(generation).execute(&mut *tx).await?;
        "quarantined"
    } else {
        // Detach all reserved keys atomically, including unconfirmed writes.
        // No storage I/O runs until a later pass, after pending writes can drain.
        query("UPDATE veriq_offline_upload_generations SET phase='RECLAIMING',device_state=?,device_epoch=?,
            retired_chunks=?,review_at=UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE,updated_by=0 WHERE id=?")
            .bind(state).bind(epoch).bind(json!(u.chunks)).bind(generation).execute(&mut *tx).await?;
        let reset = query(
            "UPDATE veriq_offline_uploads SET public_id=?,confirmed_bytes=0,chunks=JSON_ARRAY(),\
                updated_by=0
            WHERE id=? AND public_id=? AND sealed=0 AND object_key IS NULL",
        )
        .bind(id())
        .bind(u.pk)
        .bind(&u.namespace)
        .execute(&mut *tx)
        .await?;
        checked(reset.rows_affected() == 1, CONFLICT)?;
        "detached"
    };
    audit(
        &mut tx,
        u.workspace,
        "maintenance",
        &format!("offline.upload.{event}.{state}"),
        &u.namespace,
        &id(),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

struct Batch {
    pk: i64,
    workspace: i64,
    namespace: String,
    revision: i64,
    keys: Vec<String>,
    end: usize,
}

impl Batch {
    async fn claim(pool: &MySqlPool) -> Result<Option<Self>> {
        let mut tx = pool.begin().await?;
        let row=query("SELECT g.*,LOWER(HEX(f.digest)) AS hash FROM veriq_offline_upload_generations g
            JOIN veriq_offline_uploads f ON f.workspace_id=g.workspace_id AND f.id=g.upload_id
            WHERE g.phase='RECLAIMING' AND g.review_at<=UTC_TIMESTAMP(6) AND g.namespace<>f.public_id
            ORDER BY g.review_at,g.id LIMIT 1 FOR UPDATE SKIP LOCKED")
            .fetch_optional(&mut *tx).await?;
        let Some(row) = row else {
            tx.commit().await?;
            return Ok(None);
        };
        let workspace: i64 = row.try_get("workspace_id")?;
        let namespace: String = row.try_get("namespace")?;
        let hash: String = row.try_get("hash")?;
        let chunks: Vec<String> =
            serde_json::from_value(row.try_get("retired_chunks")?).map_err(|_| BUSY)?;
        let index = row.try_get::<i32, _>("next_index")? as usize;
        checked(
            Uuid::parse_str(&namespace).is_ok()
                && valid_hash(&hash)
                && index <= chunks.len()
                && chunks.len() <= (MAX_BYTES / CHUNK) as usize
                && chunks.iter().all(|s| valid_hash(s)),
            BUSY,
        )?;
        let mut keys = chunks
            .iter()
            .enumerate()
            .map(|(i, sum)| format!("{workspace}/{namespace}/{i}-{sum}"))
            .collect::<Vec<_>>();
        // A server can stop between writing an assembled object and sealing it.
        // Never remove a key referenced by published offline evidence.
        let assembled = format!("{workspace}/{namespace}/{hash}");
        let linked: Option<i64> = query_scalar(
            "SELECT id FROM veriq_offline_uploads WHERE object_key=? OR public_id=?
            UNION ALL SELECT id FROM veriq_attempts WHERE public_id=?
            UNION ALL SELECT id FROM veriq_uploads WHERE public_id=? LIMIT 1",
        )
        .bind(&assembled)
        .bind(&namespace)
        .bind(&namespace)
        .bind(&namespace)
        .fetch_optional(&mut *tx)
        .await?;
        checked(linked.is_none(), CONFLICT)?;
        keys.push(assembled);
        let pk: i64 = row.try_get("id")?;
        let revision = row.try_get::<i64, _>("revision")? + 1;
        query("UPDATE veriq_offline_upload_generations SET revision=?,review_at=UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE
            WHERE id=?").bind(revision).bind(pk).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(Some(Self {
            pk,
            workspace,
            namespace,
            revision,
            keys,
            end: index,
        }))
    }

    async fn remove(&mut self, store: &storage::Store) -> Result<()> {
        let directory = match store {
            storage::Store::Local(root) => {
                let dir = root.join(self.workspace.to_string()).join(&self.namespace);
                match tokio::fs::symlink_metadata(&dir).await {
                    Ok(meta) => checked(meta.is_dir(), BUSY)?,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => return Err(BUSY),
                }
                Some(dir)
            }
            #[cfg(feature = "s3")]
            storage::Store::Bucket(_) => None,
        };
        for key in self.keys.iter().skip(self.end).take(4) {
            store.remove_object(key).await?;
            if self.end + 1 == self.keys.len()
                && let Some(dir) = &directory
            {
                prune(dir).await?;
            }
            self.end += 1;
        }
        Ok(())
    }

    async fn finish(self, pool: &MySqlPool, failed: bool) -> Result<()> {
        let done = self.end == self.keys.len();
        let mut tx = pool.begin().await?;
        let updated = query(
            "UPDATE veriq_offline_upload_generations SET next_index=?,phase=?,
            review_at=IF(?,review_at,UTC_TIMESTAMP(6)),revision=revision+1
            WHERE id=? AND revision=? AND phase='RECLAIMING'",
        )
        .bind(self.end as i32)
        .bind(if done { "RECLAIMED" } else { "RECLAIMING" })
        .bind(failed)
        .bind(self.pk)
        .bind(self.revision)
        .execute(&mut *tx)
        .await?;
        checked(updated.rows_affected() == 1, CONFLICT)?;
        if done || failed {
            let op = if done {
                "offline.upload.reclaimed"
            } else {
                "offline.upload.cleanup_failed"
            };
            audit(
                &mut tx,
                self.workspace,
                "maintenance",
                op,
                &self.namespace,
                &id(),
            )
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

// A local write interrupted before rename leaves a UUID-named temporary file.
// Only remove those regular files inside the detached generation, in bounded batches.
async fn prune(dir: &std::path::Path) -> Result<()> {
    let mut entries = match tokio::fs::read_dir(dir).await {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(BUSY),
    };
    for _ in 0..32 {
        let Some(entry) = entries.next_entry().await.map_err(|_| BUSY)? else {
            break;
        };
        let name = entry.file_name();
        checked(
            name.to_str()
                .is_some_and(|s| Uuid::parse_str(s).is_ok_and(|v| v.to_string() == s))
                && entry.file_type().await.map_err(|_| BUSY)?.is_file(),
            BUSY,
        )?;
        tokio::fs::remove_file(entry.path())
            .await
            .map_err(|_| BUSY)?;
    }
    drop(entries);
    tokio::fs::remove_dir(dir).await.map_err(|_| BUSY)
}

pub(super) async fn cleanup(app: &App) -> Result<()> {
    review(&app.pool).await?;
    if let Some(mut batch) = Batch::claim(&app.pool).await? {
        let result = batch.remove(&app.store).await;
        batch.finish(&app.pool, result.is_err()).await?;
        result?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
