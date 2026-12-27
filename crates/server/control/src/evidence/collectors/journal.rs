//! A fresh storage key belongs to exactly one checkout. Its journal lock spans the SQL commit.
//! Lost acknowledgements leave the journal on disk until a locking read resolves ownership.

use super::*;
use std::{
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read, Write},
    sync::Mutex,
    time::Instant,
};

const PENDING: &str = ".veriq-pending";
const REMOVING: &str = ".veriq-removing";
const GRACE: Duration = Duration::from_secs(3600);
static LAST_SWEEP: Mutex<Option<Instant>> = Mutex::new(None);

/// Only canonical server keys can name a snapshot or participate in reconciliation.
pub(super) fn valid(key: &str) -> bool {
    Uuid::parse_str(key).is_ok_and(|value| !value.is_nil() && value.to_string() == key)
}

/// The mount is provisioned separately from Compose. Never bootstrap it from a local fallback.
pub(super) fn verify_volume(base: &Path) -> Result<()> {
    let expected = std::env::var("VERIQ_REPOSITORY_VOLUME_ID").map_err(|_| FAILED)?;
    let root = fs::symlink_metadata(base).map_err(|_| FAILED)?;
    checked(valid(&expected) && root.is_dir(), FAILED)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        checked(matches!(root.mode() & 0o7777, 0o700 | 0o2770), FAILED)?;
    }
    // Provisioners may end the canonical UUID with one newline. Reject a symlink or oversized marker
    // before reading, and compare the exact identifier rather than normalizing ambiguous file contents.
    let marker = base.join(".veriq-volume");
    let metadata = fs::symlink_metadata(&marker).map_err(|_| FAILED)?;
    checked(metadata.is_file() && metadata.len() <= 37, FAILED)?;
    let actual = fs::read_to_string(marker).map_err(|_| FAILED)?;
    checked(
        actual.strip_suffix('\n').unwrap_or(&actual) == expected,
        FAILED,
    )
}

/// The journal is private even when the service starts with a permissive umask.
fn journal_dir(base: &Path, kind: &str) -> Result<PathBuf> {
    let dir = base.join(kind);
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(&dir) {
        Ok(()) => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::{MetadataExt, PermissionsExt};
                if fs::metadata(base).map_err(|_| FAILED)?.mode() & 0o2000 != 0 {
                    fs::set_permissions(&dir, fs::Permissions::from_mode(0o2770))
                        .map_err(|_| FAILED)?;
                }
            }
            sync_directory(base)?;
        }
        Err(err) if err.kind() == ErrorKind::AlreadyExists => (),
        Err(_) => return Err(FAILED),
    }
    checked(fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()), FAILED)?;
    Ok(dir)
}

/// Persist directory entries before allowing a transaction to refer to the new evidence.
pub(super) fn sync_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(path)
        .and_then(|dir| dir.sync_all())
        .map_err(|_| FAILED)?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// No Drop cleanup. An interrupted writer and a committed writer may look identical locally.
pub(crate) struct Intent {
    path: PathBuf,
    key: String,
    _lock: File,
}

impl Intent {
    /// Begin before copying any objects so even a partial copy can be reclaimed after a crash.
    pub(super) fn begin(base: &Path, key: &str) -> Result<Self> {
        let path = journal_dir(base, PENDING)?.join(key);
        Self::open(path, key, true)
    }

    /// An exclusive file lock fences live writers and prevents concurrent recovery on another node.
    fn open(path: PathBuf, key: &str, create: bool) -> Result<Self> {
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(create);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .mode(0o600);
        }
        let mut file = options.open(&path).map_err(|_| FAILED)?;
        checked(file.metadata().is_ok_and(|m| m.is_file()), FAILED)?;
        file.try_lock().map_err(|_| BUSY)?;
        // Exclusive creation reserves a new key. Reopening an existing marker is permitted only
        // for recovery, where its contents must still identify the directory selected by the caller.
        if create {
            let parent = path.parent().ok_or(FAILED)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::{MetadataExt, PermissionsExt};
                if fs::metadata(parent).map_err(|_| FAILED)?.mode() & 0o2000 != 0 {
                    file.set_permissions(fs::Permissions::from_mode(0o660))
                        .map_err(|_| FAILED)?;
                }
            }
            file.write_all(key.as_bytes()).map_err(|_| FAILED)?;
            file.sync_all().map_err(|_| FAILED)?;
            sync_directory(parent)?;
        } else {
            // Reading one byte beyond a UUID rejects an appended suffix without loading an arbitrary file.
            let mut content = String::new();
            (&file)
                .take(37)
                .read_to_string(&mut content)
                .map_err(|_| FAILED)?;
            checked(content == key, FAILED)?;
        }
        Ok(Self {
            path,
            key: key.to_owned(),
            _lock: file,
        })
    }

    /// Losing this housekeeping operation is safe. Reconciliation never removes a referenced tree.
    pub(crate) fn finish(self) {
        if fs::remove_file(&self.path).is_err() {
            tracing::warn!(target:"veriq", event="repository.journal_cleanup_failed");
        }
    }
}

/// A missing tree alone cannot prove that another node actually removed the intended evidence.
pub(crate) fn remove_snapshot(key: &str) -> Result<Intent> {
    let path = snapshot_path(key)?;
    let base = path.parent().ok_or(FAILED)?;
    let journal = journal_dir(base, REMOVING)?.join(key);
    // Only a matching removal intent explains a missing tree on retry. A pending checkout
    // is evidence of preparation and cannot authorize a cleanup acknowledgement.
    let retry = journal.try_exists().map_err(|_| FAILED)?;
    if !retry {
        checked(
            fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()),
            FAILED,
        )?;
    }
    // Keep this marker locked through the caller's fenced SQL update. A stale owner can
    // abandon its marker so a later worker may resume after a successful physical removal.
    let marker = Intent::open(journal, key, !retry)?;
    remove_tree(&path)?;
    // Recheck the mount after deletion, before granting the worker a cleanup acknowledgement.
    checked(
        path == snapshot_path(key)? && !path.try_exists().map_err(|_| FAILED)?,
        FAILED,
    )?;
    Ok(marker)
}

/// A replay after a confirmed removal may observe a missing tree, but never follow a replacement link.
fn remove_tree(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path).map_err(|_| FAILED)?,
        Err(err) if err.kind() == ErrorKind::NotFound => (),
        _ => return Err(FAILED),
    }
    sync_directory(path.parent().ok_or(FAILED)?)
}

/// Unknown files and legacy snapshots without a journal are outside this worker's authority.
fn abandoned(grace: Duration) -> Result<Vec<Intent>> {
    let directory = repository_root()?.join(PENDING);
    match fs::symlink_metadata(&directory) {
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(vec![]),
        Ok(meta) if meta.is_dir() => (),
        _ => return Err(FAILED),
    }
    let mut result = Vec::new();
    // Bound both directory traversal and the number of simultaneous file locks. A clock skew
    // yielding a future modification time delays recovery until the age can be established.
    for entry in fs::read_dir(directory).map_err(|_| FAILED)?.take(256) {
        let entry = entry.map_err(|_| FAILED)?;
        let Ok(key) = entry.file_name().into_string() else {
            continue;
        };
        if valid(&key)
            && let Ok(meta) = entry.metadata()
            && meta.is_file()
            && let Ok(modified) = meta.modified()
            && modified.elapsed().is_ok_and(|age| age >= grace)
            && let Ok(marker) = Intent::open(entry.path(), &key, false)
        {
            result.push(marker);
            if result.len() == 32 {
                break;
            }
        }
    }
    Ok(result)
}

/// The single writer's locking read waits for in-flight inserts. Any SQL error preserves all evidence.
pub(super) async fn reconcile(pool: &MySqlPool, grace: Duration) -> Result<()> {
    let pending = tokio::task::spawn_blocking(move || abandoned(grace))
        .await
        .map_err(|_| BUSY)??;
    if pending.is_empty() {
        return Ok(());
    }
    let mut sql = sqlx::QueryBuilder::new(
        "SELECT storage_key FROM veriq_repository_snapshots WHERE storage_key IN (",
    );
    let mut keys = sql.separated(",");
    for marker in &pending {
        keys.push_bind(&marker.key);
    }
    // Only the writer database can resolve a lost commit reply. A lagging replica might
    // omit a live reference, so the locking read and commit must finish before any removal.
    sql.push(") FOR SHARE");
    let mut tx = pool.begin().await?;
    let live: Vec<String> = sql.build_query_scalar().fetch_all(&mut *tx).await?;
    tx.commit().await?;
    // Each key was created once. The file locks stay held after SQL commit, preventing another
    // recovery pass from racing directory deletion or consuming the same intent.
    tokio::task::spawn_blocking(move || {
        for marker in pending {
            if !live.contains(&marker.key) {
                remove_tree(&snapshot_path(&marker.key)?)?;
            }
            marker.finish();
        }
        Ok(())
    })
    .await
    .map_err(|_| BUSY)?
}

/// Poll at most once per minute even when other work keeps the worker loop busy.
pub(crate) async fn sweep(pool: &MySqlPool) -> Result<()> {
    {
        let mut last = LAST_SWEEP.lock().map_err(|_| BUSY)?;
        if last.is_some_and(|t| t.elapsed() < Duration::from_secs(60)) {
            return Ok(());
        }
        *last = Some(Instant::now());
    }
    reconcile(pool, GRACE).await
}
