use crate::{admission::Settings, transport::Assignment};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{
    SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};
use std::{path::Path, time::Duration};
use time::OffsetDateTime;
use uuid::Uuid;
pub(crate) mod cleanup;
mod maintenance;

// Only a reported storage limit is recoverable here. Integrity, permission
// and other SQLite errors still stop the owner.
pub(crate) fn is_full(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        if let Some(e) = cause.downcast_ref::<std::io::Error>() {
            return matches!(
                e.kind(),
                std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded
            );
        }
        matches!(cause.downcast_ref::<sqlx::Error>(),
            Some(sqlx::Error::Database(db)) if db.code().as_deref()==Some("13"))
    })
}

#[derive(Clone)]
pub struct Journal(pub SqlitePool, pub(crate) SqlitePool);

#[derive(sqlx::FromRow)]
pub struct Record {
    pub package: Option<String>,
    pub slot: u32,
    pub released: bool,
    pub assignment: String,
    pub phase: String,
    pub identity: Option<String>,
    pub terminal: Option<String>,
    pub manifest: Option<String>,
    pub heartbeat: Option<String>,
    pub started: String,
    pub sequence: i64,
}
impl Record {
    pub fn assignment(&self) -> Result<Assignment> {
        Ok(serde_json::from_str(&self.assignment)?)
    }
    pub fn state(&self) -> &'static str {
        phase_state(&self.phase)
    }
}

pub(crate) fn phase_allows_cancel(phase: &str, released: bool) -> bool {
    !released && matches!(phase_state(phase), "preparing" | "running")
}

fn phase_state(phase: &str) -> &'static str {
    match phase {
        "PREPARING" | "ACTIVATED" => "preparing",
        "RUNNING" => "running",
        "STOPPING" => "stopping",
        "SETTLING" => "reconciling",
        _ => "quarantined",
    }
}
pub fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

impl Journal {
    pub async fn open(root: &Path) -> Result<Self> {
        let opts = SqliteConnectOptions::new()
            .filename(root.join("database/runtime.db"))
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Full)
            .busy_timeout(Duration::from_secs(2))
            .foreign_keys(true);
        let db = SqlitePoolOptions::new()
            .max_connections(1)
            .acquire_timeout(Duration::from_secs(3))
            .connect_with(opts)
            .await?;
        let mut tx = db.begin().await?;
        let version: i32 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&mut *tx)
            .await?;
        if version == 0 {
            sqlx::raw_sql(include_str!(
                "../../../../database/sqlite/runtime/migrations/0001_initial/state.sql"
            ))
            .execute(&mut *tx)
            .await?;
        }
        ensure!((0..=8).contains(&version), "unsupported runtime schema");
        if version < 2 {
            sqlx::raw_sql(include_str!(
                "../../../../database/sqlite/runtime/migrations/0002_uploads/state.sql"
            ))
            .execute(&mut *tx)
            .await?;
        }
        if version < 3 {
            sqlx::raw_sql(include_str!(
                "../../../../database/sqlite/runtime/migrations/0003_slot_release/state.sql"
            ))
            .execute(&mut *tx)
            .await?;
        }
        if version < 4 {
            sqlx::raw_sql(include_str!(
                "../../../../database/sqlite/runtime/migrations/0004_offline_receipts/state.sql"
            ))
            .execute(&mut *tx)
            .await?;
        }
        if version < 5 {
            sqlx::raw_sql(include_str!(
                "../../../../database/sqlite/runtime/migrations/0005_local_cleanup/state.sql"
            ))
            .execute(&mut *tx)
            .await?;
        }
        if version < 6 {
            sqlx::raw_sql(include_str!(
                "../../../../database/sqlite/runtime/migrations/0006_snapshot_epoch/state.sql"
            ))
            .execute(&mut *tx)
            .await?;
        }
        if version < 7 {
            sqlx::raw_sql(include_str!(
                "../../../../database/sqlite/runtime/migrations/0007_active_slots/state.sql"
            ))
            .execute(&mut *tx)
            .await?;
        }
        if version < 8 {
            sqlx::raw_sql(include_str!(
                "../../../../database/sqlite/runtime/migrations/0008_table_prefix/state.sql"
            ))
            .execute(&mut *tx)
            .await?;
        }
        let checks: Vec<String> = sqlx::query_scalar("PRAGMA integrity_check")
            .fetch_all(&mut *tx)
            .await?;
        ensure!(checks == ["ok"], "runtime journal integrity failure");
        tx.commit().await?;
        // Report scans never wait on, or take the single journal writer connection.
        let readers = SqlitePoolOptions::new()
            .max_connections(2)
            .idle_timeout(Duration::from_secs(60))
            .acquire_timeout(Duration::from_secs(1))
            .connect_lazy_with(
                SqliteConnectOptions::new()
                    .filename(root.join("database/runtime.db"))
                    .read_only(true)
                    .pragma("query_only", "ON")
                    .busy_timeout(Duration::from_millis(500)),
            );
        Ok(Self(db, readers))
    }
    pub async fn policy(&self, binding: &str, limit: u32) -> Result<(Settings, bool)> {
        let row: Option<(String, String, bool)> = sqlx::query_as(
            "SELECT binding,settings,paused FROM veriq_desired_state ORDER BY id DESC LIMIT 1",
        )
        .fetch_optional(&self.0)
        .await?;
        if let Some((owner, value, paused)) = row {
            ensure!(owner == binding, "profile scope mismatch");
            let settings: Settings = serde_json::from_str(&value)?;
            settings.validate()?;
            return Ok((settings, paused));
        }
        let settings = Settings {
            revision: 1,
            limit,
            dynamic: true,
            memory: 1024,
            disk: 512,
            transfers: 2,
        };
        self.update(binding, &settings, false).await?;
        Ok((settings, false))
    }
    pub async fn update(&self, binding: &str, s: &Settings, paused: bool) -> Result<()> {
        s.validate()?;
        sqlx::query("INSERT INTO veriq_desired_state(binding,revision,settings,paused,created_by,updated_by) \
                VALUES(?,?,?,?,json_extract(?,'$[3]'),json_extract(?,'$[3]'))")
          .bind(binding)
            .bind(s
              .revision)
            .bind(serde_json::to_string(s)?)
            .bind(paused)
            .bind(binding)
            .bind(binding)
            .execute(&self
              .0).await?;
        Ok(())
    }
    pub async fn reserve(&self, slot: u32, request: &str) -> Result<()> {
        let result=sqlx::query("INSERT INTO veriq_pending_claim(slot,request,sha256) SELECT ?,?,? WHERE NOT \
                EXISTS (SELECT 1 FROM veriq_attempt_journal WHERE slot=? AND phase!='CLOSED' AND released=0)")
          .bind(slot).bind(request).bind(digest(request)).bind(slot).execute(&self.0).await?;
        ensure!(result.rows_affected() == 1, "slot occupied");
        Ok(())
    }
    pub async fn pending(&self) -> Result<Option<(u32, String)>> {
        let row: Option<(u32, String, String)> =
            sqlx::query_as("SELECT slot,request,sha256 FROM veriq_pending_claim")
                .fetch_optional(&self.0)
                .await?;
        if let Some((slot, request, hash)) = row {
            ensure!(digest(&request) == hash, "claim digest mismatch");
            return Ok(Some((slot, request)));
        }
        Ok(None)
    }
    pub async fn register(&self, request: &str, assignment: Option<&Assignment>) -> Result<()> {
        let mut tx = self.0.begin().await?;
        let slot: u32 =
            sqlx::query_scalar("DELETE FROM veriq_pending_claim WHERE request=? RETURNING slot")
                .bind(request)
                .fetch_one(&mut *tx)
                .await
                .context("claim identity mismatch")?;
        if let Some(a) = assignment {
            sqlx::query("INSERT INTO veriq_attempt_journal(slot,attempt,assignment,phase,started) VALUES(?,?,?,\
                    'PREPARING',?)")
              .bind(slot)
                .bind(a
                  .attempt_id
                  .to_string())
                .bind(serde_json::to_string(&a)?)
                .bind(veriq_clock::stamp(OffsetDateTime::now_utc()))
              .execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }
    pub async fn active(&self) -> Result<Vec<Record>> {
        Ok(sqlx::query_as(
            "SELECT j.*,o.package FROM veriq_attempt_journal j
             LEFT JOIN veriq_offline_queue o ON j.attempt=o.attempt
             WHERE j.phase!='CLOSED' ORDER BY j.slot",
        )
        .fetch_all(&self.0)
        .await?)
    }
    pub async fn identity(&self, id: Uuid, value: &Value) -> Result<()> {
        sqlx::query("UPDATE veriq_attempt_journal SET identity=?,updated_at=CURRENT_TIMESTAMP WHERE attempt=? \
                AND identity IS NULL")
           .bind(value.to_string()).bind(id.to_string()).execute(&self.0).await?;
        Ok(())
    }
    pub async fn transition(&self, id: Uuid, from: &str, to: &str) -> Result<bool> {
        Ok(sqlx::query("UPDATE veriq_attempt_journal SET phase=?, updated_at=CURRENT_TIMESTAMP WHERE attempt=? \
                AND phase=?")
            .bind(to).bind(id.to_string()).bind(from).execute(&self.0).await?.rows_affected()==1)
    }
    pub async fn heartbeat(&self, id: Uuid) -> Result<()> {
        sqlx::query(
            "UPDATE veriq_attempt_journal SET heartbeat=?,updated_at=CURRENT_TIMESTAMP WHERE attempt=?",
        )
        .bind(veriq_clock::stamp(OffsetDateTime::now_utc()))
        .bind(id.to_string())
        .execute(&self.0)
        .await?;
        Ok(())
    }
    pub async fn quarantine(&self, id: Uuid) -> Result<()> {
        sqlx::query("UPDATE veriq_attempt_journal SET phase='QUARANTINED',updated_at=CURRENT_TIMESTAMP WHERE \
                attempt=? AND phase NOT IN ('CLOSED','SETTLING','QUARANTINED')")
          .bind(id.to_string()).execute(&self.0).await?;
        Ok(())
    }
    pub async fn stopped(&self, id: Uuid, body: &Value) -> Result<()> {
        ensure!(
            sqlx::query(
                "UPDATE veriq_attempt_journal SET phase='SETTLING',terminal=?,\
                updated_at=CURRENT_TIMESTAMP WHERE attempt=? AND terminal IS NULL"
            )
            .bind(body.to_string())
            .bind(id.to_string())
            .execute(&self.0)
            .await?
            .rows_affected()
                == 1,
            "duplicate terminal"
        );
        Ok(())
    }
    pub async fn release_slot(&self, id: Uuid) -> Result<()> {
        ensure!(
            sqlx::query(
                "UPDATE veriq_attempt_journal SET released=1,updated_at=CURRENT_TIMESTAMP WHERE \
                attempt=? AND phase='SETTLING' AND terminal IS NOT NULL"
            )
            .bind(id.to_string())
            .execute(&self.0)
            .await?
            .rows_affected()
                == 1,
            "release without stop"
        );
        Ok(())
    }
    pub async fn event(&self, id: Uuid, sequence: i64) -> Result<()> {
        sqlx::query(
            "UPDATE veriq_attempt_journal SET sequence=?,updated_at=CURRENT_TIMESTAMP WHERE attempt=?",
        )
        .bind(sequence)
        .bind(id.to_string())
        .execute(&self.0)
        .await?;
        Ok(())
    }
    pub async fn close(&self, id: Uuid, receipt: Option<&str>) -> Result<()> {
        let mut connection = self.0.acquire().await?;
        Self::close_on(&mut connection, id, receipt).await
    }
    pub(crate) async fn close_on(
        connection: &mut sqlx::SqliteConnection,
        id: Uuid,
        receipt: Option<&str>,
    ) -> Result<()> {
        ensure!(
            sqlx::query(
                "UPDATE veriq_attempt_journal SET phase='CLOSED',receipt=?,updated_at=CURRENT_TIMESTAMP
             WHERE attempt=? AND phase='SETTLING' AND terminal IS NOT NULL AND receipt IS NULL"
            )
            .bind(receipt)
            .bind(id.to_string())
            .execute(connection)
            .await?
            .rows_affected()
                == 1,
            "receipt without verified stop"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile;

    #[test]
    fn ordinary_cancel_requires_an_active_unreleased_phase() {
        for phase in [
            "PREPARING",
            "ACTIVATED",
            "RUNNING",
            "STOPPING",
            "SETTLING",
            "CLOSED",
            "QUARANTINED",
            "OTHER",
        ] {
            assert_eq!(
                phase_allows_cancel(phase, false),
                matches!(phase, "PREPARING" | "ACTIVATED" | "RUNNING")
            );
            assert!(!phase_allows_cancel(phase, true));
        }
    }
    use serde_json::json;
    #[tokio::test]
    async fn full_journal_never_half_reserves_or_loses_the_previous_receipt() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("profile");
        let _guard = profile::lock(&root)?;
        let db = Journal::open(&root).await?;
        sqlx::query(
            "INSERT INTO veriq_attempt_journal(slot,attempt,assignment,phase,started,receipt)
            VALUES(1,'old','{}','CLOSED','now','accepted')",
        )
        .execute(&db.0)
        .await?;
        let pages: i64 = sqlx::query_scalar("PRAGMA page_count")
            .fetch_one(&db.0)
            .await?;
        sqlx::query(&format!("PRAGMA max_page_count={pages}"))
            .execute(&db.0)
            .await?;
        let request = serde_json::json!({"payload":"x".repeat(256*1024)}).to_string();
        let full = db.reserve(1, &request).await.unwrap_err();
        assert!(
            is_full(&full.context("reservation")),
            "expected SQLITE_FULL"
        );
        assert!(db.pending().await?.is_none());
        assert!(!is_full(&db.reserve(1, "not-json").await.unwrap_err()));
        sqlx::query("PRAGMA max_page_count=100000")
            .execute(&db.0)
            .await?;
        db.reserve(1, &request).await?;
        assert_eq!(db.pending().await?, Some((1, request)));
        let receipt: String =
            sqlx::query_scalar("SELECT receipt FROM veriq_attempt_journal WHERE attempt='old'")
                .fetch_one(&db.1)
                .await?;
        assert_eq!(receipt, "accepted");
        Ok(())
    }

    #[tokio::test]
    async fn v6_upgrade_indexes_all_active_slots_without_weakening_occupancy() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("profile");
        let _guard = profile::lock(&root)?;
        use sqlx::Connection;
        let mut db = sqlx::SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(root.join("database/runtime.db"))
                .create_if_missing(true),
        )
        .await?;
        for sql in [
            include_str!("../../../../database/sqlite/runtime/migrations/0001_initial/state.sql"),
            include_str!("../../../../database/sqlite/runtime/migrations/0002_uploads/state.sql"),
            include_str!(
                "../../../../database/sqlite/runtime/migrations/0003_slot_release/state.sql"
            ),
            include_str!(
                "../../../../database/sqlite/runtime/migrations/0004_offline_receipts/state.sql"
            ),
            include_str!(
                "../../../../database/sqlite/runtime/migrations/0005_local_cleanup/state.sql"
            ),
            include_str!(
                "../../../../database/sqlite/runtime/migrations/0006_snapshot_epoch/state.sql"
            ),
        ] {
            sqlx::raw_sql(sql).execute(&mut db).await?;
        }
        sqlx::raw_sql("INSERT INTO attempt_journal(slot,attempt,assignment,phase,started,terminal,released) VALUES
             (2,'waiting','{}','SETTLING','now','{}',1),
             (1,'active','{}','RUNNING','now',NULL,0),
             (2,'next','{}','RUNNING','now',NULL,0),
             (1,'old','{}','CLOSED','now',NULL,0);")
            .execute(&mut db).await?;
        db.close().await?;
        for _ in 0..2 {
            let db = Journal::open(&root).await?;
            let version: i64 = sqlx::query_scalar("PRAGMA user_version")
                .fetch_one(&db.0)
                .await?;
            assert_eq!(version, 8);
            let active = db.active().await?;
            assert_eq!(active.iter().map(|r| r.slot).collect::<Vec<_>>(), [1, 2, 2]);
            assert!(
                active
                    .iter()
                    .any(|r| r.released && r.phase == "SETTLING" && r.slot == 2)
            );
            assert_eq!(
                active
                    .iter()
                    .filter(|r| !r.released && r.phase == "RUNNING")
                    .count(),
                2
            );
            let duplicate = sqlx::query(
                "INSERT INTO veriq_attempt_journal(slot,attempt,assignment,phase,started)
                VALUES(2,'overlap','{}','RUNNING','now')",
            )
            .execute(&db.0)
            .await
            .unwrap_err();
            assert!(duplicate.as_database_error().unwrap().is_unique_violation());
            db.0.close().await;
            db.1.close().await;
        }
        Ok(())
    }

    #[tokio::test]
    async fn v3_offline_receipts_migrate_once_and_keep_original_server_identity() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("profile");
        let _guard = profile::lock(&root)?;
        use sqlx::Connection;
        let mut db = sqlx::SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(root.join("database/runtime.db"))
                .create_if_missing(true),
        )
        .await?;
        for sql in [
            include_str!("../../../../database/sqlite/runtime/migrations/0001_initial/state.sql"),
            include_str!("../../../../database/sqlite/runtime/migrations/0002_uploads/state.sql"),
            include_str!(
                "../../../../database/sqlite/runtime/migrations/0003_slot_release/state.sql"
            ),
        ] {
            sqlx::raw_sql(sql).execute(&mut db).await?;
        }
        sqlx::raw_sql("INSERT INTO attempt_journal(slot,attempt,assignment,phase,started) VALUES(1,'a','{}',\
                'CLOSED','now'),(1,'b','{}','CLOSED','now');
           INSERT INTO offline_queue(package,attempt,digest,report,receipt) VALUES
           ('one','a','hash',json_object('manifest',json_object('artifacts',json_array(1))),'original'),
           ('two','b','hash',json_object('manifest',json_object('artifacts',json_array())),\
                'empty');").execute(&mut db).await?;
        db.close().await?;
        for _ in 0..2 {
            let reopened = Journal::open(&root).await?;
            let rows:Vec<(String,Option<String>,String)>=sqlx::query_as("SELECT o.attempt,o.receipt,r.receipt FROM \
                    veriq_offline_queue o JOIN veriq_offline_receipts r ON r.attempt=o.attempt ORDER BY \
                    o.id").fetch_all(&reopened.1).await?;
            assert_eq!(
                rows,
                vec![
                    ("a".into(), None, "original".into()),
                    ("b".into(), Some("empty".into()), "empty".into())
                ]
            );
            reopened.0.close().await;
            reopened.1.close().await;
        }
        Ok(())
    }

    #[tokio::test]
    async fn two_read_only_report_sessions_leave_the_journal_writer_available() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("profile");
        let _guard = profile::lock(&root)?;
        let db = Journal::open(&root).await?;
        let mut left = db.1.acquire().await?;
        let mut right = db.1.acquire().await?;
        assert!(db.1.try_acquire().is_none());
        for connection in [&mut left, &mut right] {
            assert!(
                sqlx::query("DELETE FROM veriq_desired_state")
                    .execute(&mut **connection)
                    .await
                    .is_err()
            );
        }
        db.policy(r#"["server","workspace","device","owner"]"#, 1)
            .await?;
        drop(right);
        drop(left);
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM veriq_desired_state")
            .fetch_one(&db.1)
            .await?;
        assert_eq!(count, 1);
        assert_eq!(db.1.size(), 2);
        Ok(())
    }
    #[tokio::test]
    async fn restart_replays_only_the_reserved_request_and_registration_is_atomic() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("profile");
        let guard = profile::lock(&root)?;
        assert!(profile::lock(&root).is_err());
        let db = Journal::open(&root).await?;
        let binding = r#"["server","workspace","device","actor"]"#;
        let (mut settings, _) = db.policy(binding, 2).await?;
        assert!(db.policy("other", 2).await.is_err());
        let id: i64 = sqlx::query_scalar("SELECT id FROM veriq_desired_state")
            .fetch_one(&db.0)
            .await?;
        assert_eq!(id, 10000);
        assert!(db.maintenance(&root).await.is_err());
        settings.revision += 1;
        db.update(binding, &settings, true).await?;
        let backup = db.maintenance(&root).await?;
        let restored = temp.path().join("restored");
        let _restore_guard = profile::lock(&restored)?;
        std::fs::copy(
            root.join(format!("database/maintenance-{backup}.db")),
            restored.join("database/runtime.db"),
        )?;
        let snapshot = Journal::open(&restored).await?;
        let (old, paused) = snapshot.policy(binding, 2).await?;
        assert!(paused && old.revision == settings.revision);
        assert!(snapshot.pending().await?.is_none());
        let request = r#"{"requestId":"original"}"#;
        db.reserve(1, request).await?;
        assert!(db.maintenance(&root).await.is_err());
        assert!(db.reserve(2, request).await.is_err());
        db.0.close().await;
        drop(guard);
        let _guard = profile::lock(&root)?;
        let db = Journal::open(&root).await?;
        assert_eq!(db.pending().await?, Some((1, request.to_string())));
        let a: Assignment = serde_json::from_value(
            json!({"jobId":Uuid::new_v4(),"attemptId":Uuid::new_v4(),"nonce":"fixture",
            "fencingToken": "1",
                   "title": "example",
                   "timeoutMs": 10000,
                   "leaseToken": "sensitive",
                   "script": "sensitive",
                   "data": {"sensitive":1},
                   "sha256": "dummy"
               }),
        )?;
        db.register(request, Some(&a)).await?;
        assert!(!db.active().await?[0].assignment.contains("sensitive"));
        assert!(db.pending().await?.is_none());
        db.reserve(2, request).await?;
        assert!(db.register(request, Some(&a)).await.is_err());
        assert!(db.pending().await?.is_some());
        db.register(request, None).await?;
        assert!(db.release_slot(a.attempt_id).await.is_err());
        db.quarantine(a.attempt_id).await?;
        assert!(db.maintenance(&root).await.is_err());
        assert!(db.close(a.attempt_id, Some("receipt")).await.is_err());
        assert!(db.reserve(1, request).await.is_err());
        db.stopped(a.attempt_id, &json!({"proof":"persisted"}))
            .await?;
        assert!(db.reserve(1, request).await.is_err());
        db.release_slot(a.attempt_id).await?;
        assert!(db.maintenance(&root).await.is_err());
        db.0.close().await;
        let db = Journal::open(&root).await?;
        let mut next = a.clone();
        next.attempt_id = Uuid::new_v4();
        db.reserve(1, request).await?;
        db.register(request, Some(&next)).await?;
        let records = db.active().await?;
        assert_eq!(records.len(), 2);
        assert_eq!(records.iter().filter(|r| !r.released).count(), 1);
        db.release_slot(a.attempt_id).await?;
        db.close(a.attempt_id, Some("late-upload-receipt")).await?;
        assert!(db.reserve(1, request).await.is_err());
        assert_eq!(
            db.active().await?[0].assignment()?.attempt_id,
            next.attempt_id
        );
        Ok(())
    }
}
