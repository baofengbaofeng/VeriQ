use anyhow::{Context, Result, ensure};
use rustix::process::geteuid;
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};
use uuid::Uuid;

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
    let parent = path.parent().context("missing parent")?;
    let temp = parent.join(Uuid::new_v4().to_string());
    let mut file = OpenOptions::new()
        .write(true)
        .mode(0o600)
        .create_new(true)
        .open(&temp)?;
    file.write_all(content.as_bytes())?;
    file.sync_all()?;
    fs::rename(temp, path)?;
    File::open(parent)?.sync_all()?;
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
    let lock = File::open(root)?;
    lock.try_lock().context("agent profile already locked")?;
    Ok(lock)
}
pub fn key(root: &Path, id: Uuid) -> PathBuf {
    root.join("identity").join(id.to_string())
}
pub fn dir(root: &Path, id: Uuid) -> PathBuf {
    root.join("execution/attempts").join(id.to_string())
}
