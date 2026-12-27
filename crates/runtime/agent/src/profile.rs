use anyhow::{Context, Result, ensure};
#[cfg(unix)]
use rustix::process::geteuid;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub fn token() -> Result<String> {
    #[cfg(any(windows, target_os = "macos"))]
    if let Ok(target) = std::env::var("VERIQ_CREDENTIAL_TARGET") {
        return Ok(veriq_platform_native::credential(&target)?);
    }
    secret(Path::new(&std::env::var("VERIQ_TOKEN_FILE")?))
}

#[cfg(windows)]
pub fn secret(path: &Path) -> Result<String> {
    veriq_platform_native::private_path(path, false)
        .context("credential file requires ownership and a private DACL")?;
    ensure!(path.metadata()?.len() <= 4096, "credential too long");
    let value = fs::read_to_string(path)?.trim().to_owned();
    ensure!(
        !value.is_empty() && value.bytes().all(|b| b.is_ascii_graphic()),
        "invalid credential"
    );
    Ok(value)
}

#[cfg(unix)]
pub fn secret(path: &Path) -> Result<String> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32)
        .open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file()
            && meta.uid() == geteuid().as_raw()
            && meta.mode() & 0o077 == 0
            && meta.len() <= 4096,
        "invalid secret file permissions or length"
    );
    let mut contents = String::new();
    std::io::Read::read_to_string(&mut file, &mut contents)?;
    let value = contents.trim();
    ensure!(
        !value.is_empty() && value.bytes().all(|b| b.is_ascii_graphic()),
        "invalid credential"
    );
    Ok(value.to_owned())
}

pub fn persist(path: &Path, content: &str) -> Result<()> {
    persist_with(path, content, true, |_| Ok(()))
}

/// Publish an immutable report without replacing a file restored during recovery.
pub(super) fn persist_new(path: &Path, content: &str) -> Result<()> {
    persist_with(path, content, false, |_| Ok(()))
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Stage {
    Create,
    Write,
    Sync,
    Rename,
    Directory,
}

fn persist_with(
    path: &Path,
    content: &str,
    replace: bool,
    mut before: impl FnMut(Stage) -> std::io::Result<()>,
) -> Result<()> {
    let parent = path.parent().context("missing parent")?;
    let temp = parent.join(Uuid::new_v4().to_string());
    before(Stage::Create)?;
    #[cfg(unix)]
    let mut opts = OpenOptions::new();
    #[cfg(unix)]
    opts.mode(0o600);
    #[cfg(windows)]
    let mut file = veriq_platform_native::create_private_file(&temp)?;
    #[cfg(unix)]
    let mut file = opts.write(true).create_new(true).open(&temp)?;
    let publish = || -> std::io::Result<()> {
        before(Stage::Write)?;
        file.write_all(content.as_bytes())?;
        before(Stage::Sync)?;
        file.sync_all()?;
        drop(file);
        before(Stage::Rename)?;
        if replace {
            fs::rename(&temp, path)
        } else {
            // A same-directory link publishes the entire synced file atomically.
            // Unsupported filesystems must never fall back to overwriting evidence.
            fs::hard_link(&temp, path)?;
            fs::remove_file(&temp)
        }
    };
    // The handle is closed on every return, including early write errors.
    if let Err(error) = publish() {
        let _ = fs::remove_file(&temp);
        return Err(error.into());
    }
    before(Stage::Directory)?;
    veriq_platform_native::sync_dir(parent)?;
    Ok(())
}

pub fn lock(root: &Path) -> Result<File> {
    ensure!(root.is_absolute(), "VERIQ_PROFILE must be absolute");
    for dir in [
        "",
        "database",
        "identity",
        "execution",
        "execution/attempts",
    ] {
        let path = if dir.is_empty() {
            root.to_owned()
        } else {
            root.join(dir)
        };
        #[cfg(windows)]
        veriq_platform_native::private_directory(&path)?;
        #[cfg(unix)]
        {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&path)?;
            let meta = fs::symlink_metadata(&path)?;
            ensure!(
                meta.is_dir() && meta.uid() == geteuid().as_raw() && meta.mode() & 0o077 == 0,
                "profile must be private"
            );
        }
    }
    #[cfg(unix)]
    let lock = File::open(root)?;
    #[cfg(windows)]
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join("owner.lock"))?;
    lock.try_lock().context("agent profile already locked")?;
    Ok(lock)
}
pub fn key(root: &Path, id: Uuid) -> PathBuf {
    root.join("identity").join(id.to_string())
}
pub fn dir(root: &Path, id: Uuid) -> PathBuf {
    root.join("execution/attempts").join(id.to_string())
}

pub fn replace_token(expected: &str, next: &str) -> Result<()> {
    ensure!(
        next.len() == 64
            && next
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "invalid replacement"
    );
    #[cfg(any(windows, target_os = "macos"))]
    if let Ok(target) = std::env::var("VERIQ_CREDENTIAL_TARGET") {
        veriq_platform_native::replace_credential(&target, expected, next)?;
        ensure!(token()? == next, "credential store did not confirm update");
        return Ok(());
    }
    let path = PathBuf::from(std::env::var("VERIQ_TOKEN_FILE")?);
    ensure!(path.is_absolute(), "absolute credential path required");
    let parent = path.parent().context("missing credential directory")?;
    #[cfg(unix)]
    {
        let meta = fs::symlink_metadata(parent)?;
        ensure!(
            meta.is_dir() && meta.uid() == geteuid().as_raw() && meta.mode() & 0o022 == 0,
            "credential directory writable by others"
        );
    }
    #[cfg(windows)]
    veriq_platform_native::private_path(parent, true)?;
    ensure!(
        secret(&path)? == expected,
        "credential changed outside the coordinator"
    );
    persist(&path, next)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn storage_failure_never_unlinks_a_published_report() -> Result<()> {
        use std::io::ErrorKind::{PermissionDenied, QuotaExceeded, StorageFull};
        for stage in [
            Stage::Create,
            Stage::Write,
            Stage::Sync,
            Stage::Rename,
            Stage::Directory,
        ] {
            for kind in [StorageFull, QuotaExceeded, PermissionDenied] {
                let root = tempfile::tempdir()?;
                let path = root.path().join("report.json");
                fs::write(&path, "old")?;
                let error = persist_with(&path, "new", true, |at| {
                    if at == stage {
                        Err(kind.into())
                    } else {
                        Ok(())
                    }
                })
                .unwrap_err();
                assert_eq!(crate::journal::is_full(&error), kind != PermissionDenied);
                assert_eq!(
                    fs::read_to_string(&path)?,
                    if stage == Stage::Directory {
                        "new"
                    } else {
                        "old"
                    }
                );
                assert_eq!(fs::read_dir(root.path())?.count(), 1);
            }
        }
        Ok(())
    }

    #[test]
    fn report_publication_preserves_a_file_created_after_the_initial_check() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("report.json");
        assert!(!path.try_exists()?);
        fs::write(&path, "another report")?;
        assert!(persist_new(&path, "new report").is_err());
        assert_eq!(fs::read_to_string(&path)?, "another report");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }

    #[test]
    fn failed_rename_cleans_only_its_temporary_file() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("destination");
        fs::create_dir(&path)?;
        let other = root.path().join(Uuid::new_v4().to_string());
        fs::write(&other, "untouched")?;
        assert!(persist(&path, "data").is_err());
        assert_eq!(fs::read_to_string(&other)?, "untouched");
        assert_eq!(fs::read_dir(root.path())?.count(), 2);
        Ok(())
    }
}
