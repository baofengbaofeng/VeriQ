//! Prepare a signed offline distribution. Only a native picker can nominate
//! the archive. The separate installer must authenticate it again at activation.
use crate::{Result, Session, check, connection, ipc, lifecycle};
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::signature::{ED25519, UnparsedPublicKey};
use semver::Version;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tauri::{Manager, WebviewWindow};

const INVALID: &str = "UPDATE_VERIFICATION_FAILED";
const DISABLED: &str = "DESKTOP_PACKAGED_UPDATE_REQUIRED";
const LIMIT: u64 = 4 * 1024 * 1024 * 1024;
const SPKI: &[u8] = &[
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0,
];

fn regular(path: &Path, limit: u64) -> Result<File> {
    if !path.is_absolute()
        || !path
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && (1..=limit).contains(&m.len()))
    {
        return Err(INVALID);
    }
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(
            (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32,
        );
    }
    let file = opts.open(path).map_err(|_| INVALID)?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err(INVALID);
    }
    Ok(file)
}
fn small(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    regular(path, limit)?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| INVALID)?;
    if bytes.len() as u64 > limit {
        return Err(INVALID);
    }
    Ok(bytes)
}
fn key(path: &Path) -> Result<Vec<u8>> {
    let pem = String::from_utf8(small(path, 512)?).map_err(|_| INVALID)?;
    let pem = pem
        .trim()
        .strip_prefix("-----BEGIN PUBLIC KEY-----")
        .and_then(|s| s.strip_suffix("-----END PUBLIC KEY-----"))
        .ok_or(INVALID)?;
    let der = STANDARD
        .decode(pem.split_whitespace().collect::<String>())
        .map_err(|_| INVALID)?;
    let raw = der
        .strip_prefix(SPKI)
        .filter(|v| v.len() == 32)
        .ok_or(INVALID)?;
    Ok(raw.to_vec())
}
fn version(name: &str) -> Result<Version> {
    let host = veriq_worker_contract::engine::lookup(std::env::consts::OS, std::env::consts::ARCH)
        .ok_or(DISABLED)?;
    let suffix = format!("-{}.tar.gz", host.label);
    let v = name
        .strip_prefix("veriq-desktop-")
        .and_then(|s| s.strip_suffix(&suffix))
        .ok_or(INVALID)?;
    let next = Version::parse(v).map_err(|_| INVALID)?;
    if !next.build.is_empty() || !next.pre.is_empty() || next.to_string() != v {
        return Err(INVALID);
    }
    Ok(next)
}
struct Staged {
    folder: tempfile::TempDir,
    version: Version,
}

fn stage(root: &Path, path: &Path, public: &Path) -> Result<Staged> {
    connection::verify_profile(root)?;
    let name = path.file_name().and_then(|n| n.to_str()).ok_or(INVALID)?;
    let version = version(name)?;
    let checksum = format!("{name}.sha256");
    let signature = format!("{name}.sig");
    let signed = small(&path.with_file_name(&checksum), 256)?;
    let sig = small(&path.with_file_name(&signature), 64)?;
    UnparsedPublicKey::new(&ED25519, key(public)?)
        .verify(&signed, &sig)
        .map_err(|_| INVALID)?;
    let mut source = regular(path, LIMIT)?.take(LIMIT + 1);
    let folder = tempfile::Builder::new()
        .prefix("verified-update-")
        .tempdir_in(root)
        .map_err(|_| INVALID)?;
    let mut output = File::create_new(folder.path().join(name)).map_err(|_| INVALID)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 256 * 1024];
    let mut length = 0;
    loop {
        let n = source.read(&mut buffer).map_err(|_| INVALID)?;
        if n == 0 {
            break;
        }
        length += n as u64;
        if length > LIMIT {
            return Err(INVALID);
        }
        hash.update(&buffer[..n]);
        output.write_all(&buffer[..n]).map_err(|_| INVALID)?;
    }
    if length == 0 || signed != format!("{}  {name}\n", hex::encode(hash.finalize())).as_bytes() {
        return Err(INVALID);
    }
    output.sync_all().map_err(|_| INVALID)?;
    for (leaf, bytes) in [(checksum, signed), (signature, sig)] {
        let mut sidecar = File::create_new(folder.path().join(leaf)).map_err(|_| INVALID)?;
        sidecar
            .write_all(&bytes)
            .and_then(|_| sidecar.sync_all())
            .map_err(|_| INVALID)?;
    }
    Ok(Staged { folder, version })
}

#[tauri::command]
pub async fn prepare_update(window: WebviewWindow, session: Session<'_>) -> Result<()> {
    check(&window)?;
    let _permit = lifecycle::STOP.try_acquire().map_err(|_| "HOST_BUSY")?;
    let public = std::env::var_os("VERIQ_DESKTOP_UPDATE_KEY_FILE")
        .map(PathBuf::from)
        .ok_or(DISABLED)?;
    let (profile, epoch, nonce) = {
        let host = session.lock().await;
        lifecycle::authorize(&host).await?;
        (
            host.runtime().to_path_buf(),
            host.streams.epoch,
            ipc::read_nonce(host.runtime())?,
        )
    };
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("VeriQ · 选择已签名桌面包 / Select a signed desktop archive")
        .add_filter("VeriQ", &["gz"])
        .pick_file()
        .await
    else {
        return Ok(());
    };
    let root = profile.clone();
    let verified = tokio::task::spawn_blocking(move || stage(&root, file.path(), &public))
        .await
        .map_err(|_| INVALID)??;
    let current = Version::parse(env!("CARGO_PKG_VERSION")).map_err(|_| INVALID)?;
    let direction = match verified.version.cmp(&current) {
        std::cmp::Ordering::Less => "回滚 / Rollback",
        std::cmp::Ordering::Greater => "升级 / Upgrade",
        std::cmp::Ordering::Equal => return Err("UPDATE_SAME_VERSION"),
    };
    let message = format!(
        "{direction} · {current} → {}\n请先暂停接单并排空任务。将备份控制库、停止 Agent \
                并退出界面。请在退出后用受信任的安装器完成操作。\nPause and drain the Agent first. This backs \
                up the control database, stops the Agent and quits the desktop. Use the trusted installer after \
                exit.",
        verified.version
    );
    if !lifecycle::confirm(&window, &message).await {
        return Ok(());
    }
    check(&window)?;
    let scope = {
        let host = session.lock().await;
        if epoch != host.streams.epoch || profile != host.runtime() {
            return Err("HOST_SESSION_CHANGED");
        }
        lifecycle::authorize(&host).await?;
        host.agent_pool.clear();
        host.binding.clone()
    };
    let (_lock, backup) = ipc::drained_maintenance(&profile, &scope, &nonce).await?;
    let host = session.lock().await;
    check(&window)?;
    if epoch != host.streams.epoch {
        return Err("HOST_SESSION_CHANGED");
    }
    lifecycle::authorize(&host).await?;
    let snapshot = profile
        .join("database")
        .join(format!("maintenance-{backup}.db"));
    if !snapshot
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() > 0)
    {
        return Err(INVALID);
    }
    fs::write(
        verified.folder.path().join("control-backup.txt"),
        format!("maintenance-{backup}.db\n"),
    )
    .map_err(|_| INVALID)?;
    let folder = verified.folder.keep();
    drop(host);
    open::that_detached(folder).map_err(|_| "HOST_UNAVAILABLE")?;
    window.app_handle().exit(0);
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn signed_upgrade_is_a_private_snapshot_of_the_named_product() {
        let profile = tempfile::tempdir().unwrap();
        fs::set_permissions(profile.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let source = tempfile::tempdir().unwrap();
        let public = source.path().join("public.pem");
        let pair = Ed25519KeyPair::from_seed_unchecked(&[37; 32]).unwrap();
        let der = [SPKI, pair.public_key().as_ref()].concat();
        fs::write(
            &public,
            format!(
                "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
                STANDARD.encode(der)
            ),
        )
        .unwrap();
        let platform = veriq_worker_contract::engine::NATIVE.label;
        let name = format!("veriq-desktop-0.2.0-{platform}.tar.gz");
        let path = source.path().join(&name);
        let archive = b"fixture bytes";
        let expected = format!("{}  {name}\n", hex::encode(Sha256::digest(archive)));
        fs::write(&path, archive).unwrap();
        fs::write(source.path().join(format!("{name}.sha256")), &expected).unwrap();
        let signature = source.path().join(format!("{name}.sig"));
        fs::write(&signature, [0; 64]).unwrap();
        assert!(stage(profile.path(), &path, &public).is_err());
        fs::write(&signature, pair.sign(expected.as_bytes()).as_ref()).unwrap();
        let snapshot = stage(profile.path(), &path, &public).unwrap();
        assert_eq!(snapshot.version, Version::new(0, 2, 0));
        fs::write(&path, b"modified").unwrap();
        assert!(stage(profile.path(), &path, &public).is_err());
        assert_eq!(
            fs::read(snapshot.folder.path().join(&name)).unwrap(),
            archive
        );
        drop(snapshot);
        assert_eq!(profile.path().read_dir().unwrap().count(), 0);
        for invalid in [
            format!("veriq-runtime-0.2.0-{platform}.tar.gz"),
            format!(
                "veriq-desktop-0.2.0-{}.tar.gz",
                if platform == "linux-x64" {
                    "macos-x64"
                } else {
                    "linux-x64"
                }
            ),
            format!("veriq-desktop-0.2.0-dev-{platform}.tar.gz"),
        ] {
            assert!(version(&invalid).is_err());
        }
    }
}
