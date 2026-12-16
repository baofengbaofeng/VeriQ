//! Bind exactly one administrator-confirmed Ed25519 fingerprint per device.
//! A second key in an issuer document cannot grant itself execution authority.
use crate::{Result, Session, check, connection, ipc, lifecycle, recording};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, fs, io::Write, path::Path};
use tauri::WebviewWindow;
use uuid::Uuid;
use veriq_desktop_contract::OfflineTrust;
const BAD: &str = "INVALID_ISSUER";
const DENIED: &str = "ISSUER_NOT_TRUSTED";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Issuer {
    issuer_id: String,
    revision: u64,
    keys: Vec<Key>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Key {
    key_id: String,
    algorithm: String,
    public_key: String,
    fingerprint: String,
    revoked: bool,
}
fn name(id: &str) -> bool {
    id.len() <= 160
        && id
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

fn select(
    issuer: &Issuer,
    fingerprint: &str,
    old: Option<OfflineTrust>,
    server: &str,
    scope: &ipc::Scope,
) -> Result<OfflineTrust> {
    if !name(&issuer.issuer_id)
        || !(1..=9_007_199_254_740_991).contains(&issuer.revision)
        || !(1..=100).contains(&issuer.keys.len())
    {
        return Err(BAD);
    }
    let mut revoked = BTreeSet::new();
    if let Some(previous) = old {
        if previous.issuer != issuer.issuer_id
            || issuer.revision <= previous.revision
            || !previous.matches(server, &scope.workspace, &scope.device, &scope.user)
        {
            return Err(DENIED);
        }
        revoked = previous.revoked;
    }
    let mut ids = BTreeSet::new();
    let mut seen = BTreeSet::new();
    let mut selected = None;
    for key in &issuer.keys {
        if !name(&key.key_id)
            || key.algorithm != "Ed25519"
            || !ids.insert(&key.key_id)
            || key.public_key.len() != 44
        {
            return Err(BAD);
        }
        let bytes = STANDARD.decode(&key.public_key).map_err(|_| BAD)?;
        let digest = hex::encode(Sha256::digest(&bytes));
        if bytes.len() != 32
            || STANDARD.encode(&bytes) != key.public_key
            || digest != key.fingerprint
            || !seen.insert(digest.clone())
        {
            return Err(BAD);
        }
        if key.revoked {
            revoked.insert(digest.clone());
        }
        if digest == fingerprint {
            if !key.revoked && revoked.contains(fingerprint) {
                return Err(DENIED);
            }
            selected = Some(if key.revoked {
                None
            } else {
                Some(hex::encode(bytes))
            });
        }
    }
    let key = selected.ok_or(DENIED)?;
    if revoked.len() > 1024 {
        return Err(BAD);
    }
    Ok(OfflineTrust {
        server: server.into(),
        workspace: scope.workspace.clone(),
        user: scope.user.clone(),
        device: scope.device.clone(),
        issuer: issuer.issuer_id.clone(),
        revision: issuer.revision,
        fingerprint: fingerprint.into(),
        key,
        revoked,
    })
}

fn store(
    root: &Path,
    issuer: &Issuer,
    fingerprint: &str,
    server: &str,
    scope: &ipc::Scope,
) -> Result<()> {
    connection::verify_profile(root)?;
    let lock = ipc::owner_file(root)?;
    lock.try_lock().map_err(|_| "AGENT_BUSY")?;
    let file = root.join(OfflineTrust::FILE);
    let old = match file.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Ok(meta) if meta.is_file() && meta.len() <= OfflineTrust::MAX => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if meta.nlink() != 1
                    || meta.uid() != rustix::process::geteuid().as_raw()
                    || meta.mode() & 0o077 != 0
                {
                    return Err(DENIED);
                }
            }
            #[cfg(windows)]
            veriq_platform_native::private_path(&file, false).map_err(|_| DENIED)?;
            Some(
                serde_json::from_slice(&fs::read(&file).map_err(|_| DENIED)?)
                    .map_err(|_| DENIED)?,
            )
        }
        _ => return Err(DENIED),
    };
    let value = select(issuer, fingerprint, old, server, scope)?;
    let bytes = serde_json::to_vec(&value).map_err(|_| BAD)?;
    if bytes.len() as u64 > OfflineTrust::MAX {
        return Err(BAD);
    }
    let tmp = root.join(format!(".issuer-{}.tmp", Uuid::new_v4()));
    let mut handle = recording::private_file(&tmp).map_err(|_| DENIED)?;
    let result = (|| -> std::io::Result<()> {
        handle.write_all(&bytes)?;
        handle.sync_all()?;
        drop(handle);
        fs::rename(&tmp, file)?;
        veriq_platform_native::sync_dir(root)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
        return Err(DENIED);
    }
    Ok(())
}

#[tauri::command]
pub async fn trust_issuer(
    window: WebviewWindow,
    session: Session<'_>,
    issuer: Issuer,
    fingerprint: String,
) -> Result<()> {
    check(&window)?;
    let _guard = lifecycle::STOP.try_acquire().map_err(|_| "HOST_BUSY")?;
    let (epoch, scope, server) = {
        let host = session.lock().await;
        lifecycle::authorize(&host).await?;
        (
            host.streams.epoch,
            host.binding.clone(),
            host.origin.clone(),
        )
    };
    let selected = select(&issuer, &fingerprint, None, &server, &scope)?;
    let action = if selected.key.is_some() {
        "信任离线签名密钥 / Trust offline signing key"
    } else {
        "吊销离线签名密钥 / Revoke offline signing key"
    };
    let prompt = format!(
        "{action}\n{server}\n{} · {}\nSHA-256 {fingerprint}\n{} · {}",
        selected.issuer, selected.revision, scope.workspace, scope.device
    );
    if !lifecycle::confirm(&window, &prompt).await {
        return Err("USER_CANCELLED");
    }
    check(&window)?;
    let host = session.lock().await;
    if host.streams.epoch != epoch || host.binding != scope || host.origin != server {
        return Err(DENIED);
    }
    lifecycle::authorize(&host).await?;
    store(host.runtime(), &issuer, &fingerprint, &server, &scope)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (Issuer, String, ipc::Scope) {
        let key = [1u8; 32];
        let digest = hex::encode(Sha256::digest(key));
        let issuer = Issuer {
            issuer_id: "demo".into(),
            revision: 1,
            keys: vec![Key {
                key_id: "first".into(),
                public_key: STANDARD.encode(key),
                algorithm: "Ed25519".into(),
                revoked: false,
                fingerprint: digest.clone(),
            }],
        };
        (
            issuer,
            digest,
            ipc::Scope {
                user: "employee".into(),
                workspace: Uuid::new_v4().to_string(),
                device: Uuid::new_v4().to_string(),
            },
        )
    }
    #[test]
    fn selection_never_authorizes_extra_keys_or_rollback() {
        let (mut issuer, fp, mut scope) = fixture();
        assert!(select(&issuer, "mismatch", None, "s", &scope).is_err());
        let old = select(&issuer, &fp, None, "s", &scope).unwrap();
        assert!(select(&issuer, &fp, Some(old), "s", &scope).is_err());
        let old = select(&issuer, &fp, None, "s", &scope).unwrap();
        issuer.revision = 2;
        scope.user = "other".into();
        assert!(select(&issuer, &fp, Some(old), "s", &scope).is_err());
        issuer.keys.push(fixture().0.keys.remove(0));
        assert!(select(&issuer, &fp, None, "s", &scope).is_err());
        issuer.keys.pop();
        issuer.keys[0].public_key = STANDARD.encode([2; 32]);
        assert!(select(&issuer, &fp, None, "s", &scope).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn offline_use_and_revocation_are_exclusive_and_revocation_survives_restart() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::set_permissions(root, fs::Permissions::from_mode(0o700)).unwrap();
        let (mut issuer, fp, scope) = fixture();
        let lock = ipc::owner_file(root).unwrap();
        lock.try_lock().unwrap();
        assert_eq!(store(root, &issuer, &fp, "s", &scope), Err("AGENT_BUSY"));
        drop(lock);
        store(root, &issuer, &fp, "s", &scope).unwrap();
        issuer.revision = 2;
        issuer.keys[0].revoked = true;
        store(root, &issuer, &fp, "s", &scope).unwrap();
        issuer.revision = 3;
        issuer.keys[0].revoked = false;
        assert_eq!(store(root, &issuer, &fp, "s", &scope), Err(DENIED));
        let record: OfflineTrust =
            serde_json::from_slice(&fs::read(root.join(OfflineTrust::FILE)).unwrap()).unwrap();
        assert!(record.key.is_none() && record.revoked.contains(&fp));
    }
}
