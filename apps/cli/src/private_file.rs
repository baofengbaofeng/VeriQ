//! Check the opened object and bound the read even if a file is growing.
use anyhow::{Context, Result, ensure};
use std::{fs::File, io::Read, path::Path};

pub struct Credential {
    file: File,
    pub token: String,
}

pub fn read(path: &Path, limit: u64) -> Result<Credential> {
    open(path, limit, false)
        .context("Use a private credential file owned by this account. Check permissions and size")
}

fn open(path: &Path, limit: u64, deleting: bool) -> Result<Credential> {
    #[cfg(unix)]
    let file = {
        use rustix::fs::OFlags;
        use std::os::unix::fs::OpenOptionsExt;
        let _ = deleting;
        File::options()
            .read(true)
            .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
            .open(path)?
    };
    #[cfg(windows)]
    let file = veriq_platform_native::open_private_credential(path, deleting)?;
    checked(file, limit)
}

fn checked(file: File, limit: u64) -> Result<Credential> {
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.len() <= limit,
        "Invalid credential file"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            meta.uid() == rustix::process::geteuid().as_raw()
                && meta.mode() & 0o077 == 0
                && meta.nlink() == 1,
            "Credential must be private"
        );
    }
    let mut token = String::new();
    (&file).take(limit + 1).read_to_string(&mut token)?;
    ensure!(
        token.len() as u64 <= limit && !token.trim().is_empty(),
        "Invalid credential"
    );
    Ok(Credential { file, token })
}

impl Credential {
    #[cfg(windows)]
    pub fn remove(self, path: &Path) -> Result<()> {
        let current = open(path, 64, true)?;
        ensure!(
            current.token == self.token,
            "Credential changed during logout"
        );
        veriq_platform_native::remove_private_credential(&self.file, &current.file)?;
        Ok(())
    }

    #[cfg(unix)]
    pub fn remove(self, path: &Path) -> Result<()> {
        use rustix::fs::{AtFlags, Mode, OFlags, RenameFlags, openat, renameat_with, unlinkat};
        use std::os::unix::fs::MetadataExt;
        let original = self.file.metadata()?;
        let parent = path.parent().context("Missing credential directory")?;
        let name = Path::new(path.file_name().context("Missing credential name")?);
        let dir = File::from(rustix::fs::open(
            parent,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        )?);
        let meta = dir.metadata()?;
        ensure!(
            meta.uid() == rustix::process::geteuid().as_raw() && meta.mode() & 0o022 == 0,
            "Use a private credential directory"
        );
        let unchanged = |candidate: &Path| -> Result<()> {
            let file = File::from(openat(
                &dir,
                candidate,
                OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )?);
            let current = checked(file, 64)?;
            let meta = current.file.metadata()?;
            ensure!(
                meta.dev() == original.dev()
                    && meta.ino() == original.ino()
                    && current.token == self.token,
                "Credential changed during logout"
            );
            Ok(())
        };
        unchanged(name)?;
        // POSIX unlink cannot compare the inode atomically. Stage in the pinned
        // parent and recheck. A replacement at the original name is never unlinked.
        let staged = format!(".veriq-logout-{}", uuid::Uuid::new_v4());
        let staged = Path::new(&staged);
        let rename =
            |from: &Path, to: &Path| renameat_with(&dir, from, &dir, to, RenameFlags::NOREPLACE);
        rename(name, staged)?;
        if let Err(error) =
            unchanged(staged).and_then(|()| Ok(unlinkat(&dir, staged, AtFlags::empty())?))
        {
            rename(staged, name)
                .context("Inspect the retained .veriq-logout file in the credential directory")?;
            return Err(error);
        }
        dir.sync_all()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_private_read_and_replaced_logout_target() -> Result<()> {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir)?;
        let path = dir.join("device");
        let token = "a".repeat(64);
        super::super::write_private(&path, token.as_bytes())?;
        assert!(read(&path, 63).is_err());
        let initial = read(&path, 64)?;
        std::fs::rename(&path, dir.join("previous"))?;
        super::super::write_private(&path, token.as_bytes())?;
        assert!(initial.remove(&path).is_err());
        assert!(std::fs::read_to_string(&path)? == token);
        read(&path, 64)?.remove(&path)?;
        assert!(!path.exists());
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn rejects_links_and_shared_access() -> Result<()> {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir)?;
        let path = dir.join("employee");
        let link = dir.join("link");
        super::super::write_private(&path, b" sample \n")?;
        assert_eq!(read(&path, 64)?.token.trim(), "sample");
        symlink(&path, &link)?;
        assert!(read(&link, 64).is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644))?;
        assert!(read(&path, 64).is_err());
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }
}
