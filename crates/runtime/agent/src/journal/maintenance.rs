//! Maintenance runs synchronously in the stopped-admission coordinator. SQLite
//! includes committed WAL pages in VACUUM INTO. Never copy a live database file.
use super::*;
use sqlx::{Connection, SqliteConnection};

impl Journal {
    pub async fn maintenance(&self, root: &Path) -> Result<Uuid> {
        let clean: bool = sqlx::query_scalar(
            "SELECT NOT EXISTS(SELECT 1 FROM veriq_pending_claim)
            AND NOT EXISTS(SELECT 1 FROM veriq_attempt_journal WHERE phase!='CLOSED')
            AND NOT EXISTS(SELECT 1 FROM veriq_offline_queue WHERE receipt IS NULL AND deleted=0)
            AND COALESCE((SELECT paused FROM veriq_desired_state ORDER BY id DESC LIMIT 1),0)=1",
        )
        .fetch_one(&self.0)
        .await?;
        ensure!(clean, "unfinished work");
        let id = Uuid::new_v4();
        let folder = root.join("database");
        let dest = folder.join(format!("maintenance-{id}.db"));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&dest)?;
        let result = async {
            sqlx::query("VACUUM INTO ?")
                .bind(dest.to_str().context("invalid backup path")?)
                .execute(&self.0)
                .await?;
            file.sync_all()?;
            veriq_platform_native::sync_dir(&folder)?;
            // A private immutable snapshot gets one verification connection.
            let options = SqliteConnectOptions::new()
                .filename(&dest)
                .read_only(true)
                .immutable(true);
            let mut verify = SqliteConnection::connect_with(&options).await?;
            let check: Vec<String> = sqlx::query_scalar("PRAGMA integrity_check")
                .fetch_all(&mut verify)
                .await?;
            let version: i32 = sqlx::query_scalar("PRAGMA user_version")
                .fetch_one(&mut verify)
                .await?;
            let original: i32 = sqlx::query_scalar("PRAGMA user_version")
                .fetch_one(&self.0)
                .await?;
            let invalid = sqlx::query("PRAGMA foreign_key_check")
                .fetch_optional(&mut verify)
                .await?
                .is_some();
            verify.close().await?;
            ensure!(
                check == ["ok"] && !invalid && version == original,
                "invalid maintenance backup"
            );
            Ok(id)
        }
        .await;
        drop(file);
        if result.is_err() {
            let _ = std::fs::remove_file(dest);
        }
        result
    }
}
