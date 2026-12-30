//! The authenticated host owns all paths. Keep a durable intent until the complete file and
//! its matching digest are confirmed. A replay after a lost IPC response only checks the receipt.
use super::*;
use sha2::{Digest, Sha256};
use sqlx::Connection;

/// The session UUID comes from the native recorder. Never replace a different intent on a retry.
pub(super) async fn stage(root: &Path, owner: &str, id: Uuid, source: &str) -> Result<()> {
    if source.is_empty() || source.len() > 4 * 1024 * 1024 {
        return Err(FAILED);
    }
    let mut db = store::exports(root).await?;
    let digest = Sha256::digest(source.as_bytes()).to_vec();
    let result = sqlx::query(
        "INSERT INTO veriq_recording_exports(session_id,owner_key,digest,script_text)
        VALUES(?,?,?,?) ON CONFLICT(session_id) DO NOTHING",
    )
    .bind(id.to_string())
    .bind(owner)
    .bind(&digest)
    .bind(source)
    .execute(&mut *db)
    .await
    .map_err(|_| FAILED)?;
    if result.rows_affected() == 0 {
        sqlx::query(
            "SELECT 1 FROM veriq_recording_exports WHERE session_id=? AND owner_key=? AND digest=?",
        )
        .bind(id.to_string())
        .bind(owner)
        .bind(digest)
        .fetch_one(&mut *db)
        .await
        .map_err(|_| DENIED)?;
    }
    Ok(())
}

/// List only the next recoverable handle. Source, file names and other owners never cross IPC.
pub(super) async fn pending(root: &Path, owner: &str) -> Result<Option<String>> {
    let mut db = store::exports(root).await?;
    sqlx::query_scalar(
        "SELECT session_id FROM veriq_recording_exports
        WHERE owner_key=? AND confirmed_at IS NULL ORDER BY created_at,session_id LIMIT 1",
    )
    .bind(owner)
    .fetch_optional(&mut *db)
    .await
    .map_err(|_| FAILED)
}

/// Serialize publication with competing desktop processes. If the file survived but the SQLite
/// commit did not, verifying its bytes makes replay safe without writing the script a second time.
pub(super) async fn publish(root: &Path, owner: &str, id: Uuid) -> Result<()> {
    let mut db = store::exports(root).await?;
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await.map_err(|_| FAILED)?;
    let (source, digest): (Option<String>, Vec<u8>) = sqlx::query_as(
        "SELECT script_text,digest FROM veriq_recording_exports WHERE session_id=? AND owner_key=?",
    )
    .bind(id.to_string())
    .bind(owner)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| DENIED)?;
    let dir = drafts(root)?;
    tokio::task::spawn_blocking(move || commit(&dir, id, source.as_deref(), &digest))
        .await
        .map_err(|_| FAILED)??;
    sqlx::query(
        "UPDATE veriq_recording_exports SET script_text=NULL,confirmed_at=unixepoch()
                 WHERE session_id=? AND owner_key=? AND confirmed_at IS NULL",
    )
    .bind(id.to_string())
    .bind(owner)
    .execute(&mut *tx)
    .await
    .map_err(|_| FAILED)?;
    tx.commit().await.map_err(|_| FAILED)
}

fn commit(dir: &Path, id: Uuid, source: Option<&str>, digest: &[u8]) -> Result<()> {
    let path = dir.join(format!("{id}.mjs"));
    if let Err(e) = path.symlink_metadata() {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(FAILED);
        }
        let data = source.ok_or(FAILED)?.as_bytes();
        if &Sha256::digest(data)[..] != digest {
            return Err(FAILED);
        }
        write_new(dir, &path, |file| file.write_all(data))?;
    }
    store::check_file(&path)?;
    let mut file = fs::File::open(&path).map_err(|_| FAILED)?;
    if file.metadata().map_err(|_| FAILED)?.len() > 4 * 1024 * 1024 {
        return Err(FAILED);
    }
    let mut hash = Sha256::new();
    let mut chunk = [0_u8; 16384];
    loop {
        let n = file.read(&mut chunk).map_err(|_| FAILED)?;
        if n == 0 {
            break;
        }
        hash.update(&chunk[..n]);
    }
    if &hash.finalize()[..] != digest {
        return Err(FAILED);
    }
    #[cfg(unix)]
    fs::File::open(dir)
        .and_then(|d| d.sync_all())
        .map_err(|_| FAILED)?;
    Ok(())
}

/// Never expose a partially written module as the final draft. Dropping the path guard after a write
/// or sync error unlinks the private file after its handle has closed, including on Windows.
fn write_new(
    dir: &Path,
    path: &Path,
    write: impl FnOnce(&mut fs::File) -> std::io::Result<()>,
) -> Result<()> {
    let tmp = dir.join(format!(".{}.part", Uuid::new_v4()));
    let mut file = private_file(&tmp).map_err(|_| FAILED)?;
    let result = write(&mut file).and_then(|_| file.sync_all());
    drop(file);
    let staged = tempfile::TempPath::try_from_path(tmp).map_err(|_| FAILED)?;
    result.map_err(|_| FAILED)?;
    staged.persist_noclobber(path).map_err(|_| FAILED)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_write_leaves_no_partial_file_and_retry_cannot_clobber() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("output.mjs");
        let failure = write_new(dir.path(), &path, |file| {
            file.write_all(b"partial")?;
            Err(std::io::Error::other("interrupted export"))
        });
        assert!(failure.is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        write_new(dir.path(), &path, |f| f.write_all(b"complete")).unwrap();
        assert!(write_new(dir.path(), &path, |f| f.write_all(b"other")).is_err());
        assert_eq!(fs::read(path).unwrap(), b"complete");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn reopens_pending_export_without_overwriting_or_crossing_owners() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(root, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let id = Uuid::new_v4();
        let bytes = "export default async function play() {}";
        stage(root, "first", id, bytes).await.unwrap();
        assert!(stage(root, "first", id, "other").await.is_err());
        assert!(stage(root, "second", id, bytes).await.is_err());
        assert_eq!(pending(root, "second").await.unwrap(), None);
        assert!(publish(root, "second", id).await.is_err());
        let path = drafts(root).unwrap().join(format!("{id}.mjs"));
        assert!(!path.exists());
        private_file(&path).unwrap().write_all(b"other").unwrap();
        assert!(publish(root, "first", id).await.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"other");
        fs::remove_file(&path).unwrap();
        assert_eq!(pending(root, "first").await.unwrap(), Some(id.to_string()));
        // Reproduce a crash after the file is durable but before the receipt transaction commits.
        // Both retries must accept the original bytes without replacing even an identical file.
        let original = private_file(&path).unwrap();
        (&original).write_all(bytes.as_bytes()).unwrap();
        original.sync_all().unwrap();
        let (a, b) = tokio::join!(publish(root, "first", id), publish(root, "first", id));
        a.unwrap();
        b.unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(
                original.metadata().unwrap().ino(),
                path.metadata().unwrap().ino()
            );
        }
        drop(original);
        assert_eq!(pending(root, "first").await.unwrap(), None);
        assert_eq!(fs::read_to_string(&path).unwrap(), bytes);
        assert!(publish(root, "second", id).await.is_err());
        fs::write(&path, "modified").unwrap();
        assert!(publish(root, "first", id).await.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"modified");

        // With no previous file, competing processes must agree on one publication and one receipt.
        let fresh = Uuid::new_v4();
        stage(root, "first", fresh, bytes).await.unwrap();
        let (a, b) = tokio::join!(publish(root, "first", fresh), publish(root, "first", fresh));
        a.unwrap();
        b.unwrap();
        assert_eq!(pending(root, "first").await.unwrap(), None);
        let fresh_path = drafts(root).unwrap().join(format!("{fresh}.mjs"));
        assert_eq!(fs::read_to_string(fresh_path).unwrap(), bytes);
    }
}
