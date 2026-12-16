//! A single authenticated table keeps a mutation atomic across all versions.
//! A pending header can only represent an empty profile. Once active, a missing
//! system key is terminal and no operation can silently replace it.
use super::{FAILED, INVALID, MIGRATE, MISSING, PENDING, UNCERTAIN, name, slot, uuid, valid};
use crate::{Result, connection, ipc::Scope, recording};
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Deserializer, Serialize, de};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Read, Write},
    path::Path,
};
use uuid::Uuid;
use zeroize::Zeroizing;

const FILE: &str = "credential-vault.json";
const LEGACY: &str = "local-secrets.json";
const LIMIT: usize = 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(tag = "state", deny_unknown_fields)]
enum Record {
    Initializing {
        owner: String,
        id: String,
    },
    Active {
        owner: String,
        id: String,
        sealed: String,
    },
}

#[derive(Default, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Table {
    entries: BTreeMap<String, Value>,
    source: Option<String>,
}

// Legacy JSON maps came from JSON.stringify. A duplicate slot would silently
// discard one credential during migration if deserialized into a map directly.
struct Legacy;
impl<'de> de::Visitor<'de> for Legacy {
    type Value = BTreeMap<String, Value>;

    fn expecting(&self, fmt: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        fmt.write_str("a unique map of credential slots")
    }

    fn visit_map<A: de::MapAccess<'de>>(
        self,
        mut map: A,
    ) -> std::result::Result<Self::Value, A::Error> {
        let mut entries = BTreeMap::new();
        while let Some((key, value)) = map.next_entry()? {
            if entries.insert(key, value).is_some() {
                return Err(de::Error::custom("duplicate slot"));
            }
        }
        Ok(entries)
    }
}

/// The system backend may create only for a fresh, empty initialization.
/// Native create functions refuse to overwrite an existing key.
pub(super) trait Keys {
    fn key(&self, target: &str, create: Option<&str>) -> Result<Zeroizing<String>>;
}

// Keep the same authenticated key for the full read-modify-write transaction.
// A system key change during a write must never select a replacement silently.
struct Session {
    id: String,
    cipher: aead::LessSafeKey,
    table: Table,
}

pub(super) struct System;
impl Keys for System {
    fn key(&self, target: &str, create: Option<&str>) -> Result<Zeroizing<String>> {
        #[cfg(target_os = "linux")]
        {
            super::linux::key(target, create)
        }
        #[cfg(any(target_os = "macos", windows))]
        {
            use veriq_platform_native::{create_credential, credential};
            if let Some(fresh) = create {
                create_credential(target, fresh).map_err(|_| UNCERTAIN)?;
            }
            credential(target).map(Zeroizing::new).map_err(|_| MISSING)
        }
    }
}

pub(super) struct Store<'a> {
    root: &'a Path,
    owner: String,
    keys: &'a dyn Keys,
}

fn random<const N: usize>() -> Result<Zeroizing<[u8; N]>> {
    let mut bytes = Zeroizing::new([0; N]);
    SystemRandom::new()
        .fill(bytes.as_mut())
        .map_err(|_| FAILED)?;
    Ok(bytes)
}

fn read(path: &Path, limit: usize) -> Result<Option<Zeroizing<Vec<u8>>>> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.is_file() && m.len() <= limit as u64 => {}
        _ => return Err(FAILED),
    }
    #[cfg(windows)]
    veriq_platform_native::private_path(path, false).map_err(|_| FAILED)?;
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use rustix::fs::OFlags;
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32);
    }
    let file = options.read(true).open(path).map_err(|_| FAILED)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let m = file.metadata().map_err(|_| FAILED)?;
        if !m.is_file()
            || m.nlink() != 1
            || m.uid() != rustix::process::geteuid().as_raw()
            || m.mode() & 0o077 != 0
        {
            return Err(FAILED);
        }
    }
    let mut bytes = Zeroizing::new(Vec::new());
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| FAILED)?;
    if bytes.len() > limit {
        return Err(FAILED);
    }
    Ok(Some(bytes))
}

impl<'a> Store<'a> {
    pub(super) fn new(root: &'a Path, scope: &Scope, keys: &'a dyn Keys) -> Result<Self> {
        connection::verify_profile(root).map_err(|_| FAILED)?;
        if !uuid(&scope.user) || !uuid(&scope.workspace) || !uuid(&scope.device) {
            return Err("CREDENTIAL_ACCESS_FAILED");
        }
        let owner = hex::encode(Sha256::digest(
            serde_json::to_vec(scope).map_err(|_| FAILED)?,
        ));
        Ok(Self { root, owner, keys })
    }

    // Device grants from the retired runtime have different authority and
    // generation semantics. Never consume or delete them as login JSON.
    fn record(&self) -> Result<Option<Record>> {
        for other in ["device.json", "rotation.json", "vault"] {
            match self.root.join(other).symlink_metadata() {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                _ => return Err("CREDENTIAL_ACCESS_FAILED"),
            }
        }
        let Some(bytes) = read(&self.root.join(FILE), 2 * LIMIT)? else {
            return Ok(None);
        };
        let record = serde_json::from_slice(&bytes).map_err(|_| FAILED)?;
        let (owner, id) = match &record {
            Record::Initializing { owner, id } | Record::Active { owner, id, .. } => (owner, id),
        };
        if owner != &self.owner || !uuid(id) {
            return Err(FAILED);
        }
        Ok(Some(record))
    }

    fn ready(&self) -> Result<Option<Record>> {
        let record = self.record()?;
        if matches!(record, Some(Record::Initializing { .. })) {
            return Err(PENDING);
        }
        match self.root.join(LEGACY).symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(record),
            _ => Err(MIGRATE),
        }
    }

    pub(super) fn inspect(&self) -> Result<()> {
        self.ready().map(drop)
    }

    // Sync before publishing and verify the final name before acknowledging.
    // A failed readback after rename cannot establish that nothing changed.
    fn publish(&self, record: &Record) -> Result<()> {
        let bytes = serde_json::to_vec(record).map_err(|_| FAILED)?;
        let tmp = self.root.join(format!(".vault-{}.tmp", Uuid::new_v4()));
        let mut file = recording::private_file(&tmp).map_err(|_| FAILED)?;
        let path = self.root.join(FILE);
        let result = (|| -> std::io::Result<()> {
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, &path)?;
            veriq_platform_native::sync_dir(self.root)
        })();
        if result.is_err() {
            let _ = fs::remove_file(tmp);
            return Err(UNCERTAIN);
        }
        if read(&path, 2 * LIMIT).map_err(|_| UNCERTAIN)?.as_deref() != Some(&bytes) {
            return Err(UNCERTAIN);
        }
        Ok(())
    }

    fn target(&self, id: &str) -> String {
        format!("VeriQ/Business/v1/{}/{id}", self.owner)
    }

    fn cipher(text: &str) -> Result<aead::LessSafeKey> {
        let raw = Zeroizing::new(hex::decode(text.as_bytes()).map_err(|_| FAILED)?);
        let key = aead::UnboundKey::new(&aead::AES_256_GCM, &raw).map_err(|_| FAILED)?;
        Ok(aead::LessSafeKey::new(key))
    }

    fn open(&self, record: Record) -> Result<Session> {
        let Record::Active { id, sealed, .. } = record else {
            return Err(PENDING);
        };
        let mut bytes = Zeroizing::new(STANDARD.decode(sealed).map_err(|_| FAILED)?);
        let (nonce, body) = bytes.split_at_mut_checked(aead::NONCE_LEN).ok_or(FAILED)?;
        let cipher = Self::cipher(&self.keys.key(&self.target(&id), None)?)?;
        let clear = cipher
            .open_in_place(
                aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| FAILED)?,
                aead::Aad::from(self.target(&id).as_bytes()),
                body,
            )
            .map_err(|_| FAILED)?;
        Ok(Session {
            id,
            cipher,
            table: serde_json::from_slice(clear).map_err(|_| FAILED)?,
        })
    }

    fn save(&self, session: &Session) -> Result<()> {
        let Session { id, cipher, table } = session;
        let nonce = random::<{ aead::NONCE_LEN }>()?;
        let mut bytes = Zeroizing::new(serde_json::to_vec(table).map_err(|_| FAILED)?);
        if bytes.len() > LIMIT + 128 {
            return Err(INVALID);
        }
        cipher
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(*nonce),
                aead::Aad::from(self.target(id).as_bytes()),
                &mut *bytes,
            )
            .map_err(|_| FAILED)?;
        let mut sealed = nonce.to_vec();
        sealed.extend_from_slice(&bytes);
        self.publish(&Record::Active {
            owner: self.owner.clone(),
            id: id.to_owned(),
            sealed: STANDARD.encode(sealed),
        })
    }

    fn activate(&self, id: &str) -> Result<Session> {
        let target = self.target(id);
        let key = match self.keys.key(&target, None) {
            Ok(key) => key,
            Err(MISSING) => {
                let fresh = Zeroizing::new(hex::encode(random::<32>()?.as_ref()));
                if self.keys.key(&target, Some(&fresh))? != fresh {
                    return Err(UNCERTAIN);
                }
                fresh
            }
            Err(e) => return Err(e),
        };
        Ok(Session {
            id: id.to_owned(),
            cipher: Self::cipher(&key)?,
            table: Table::default(),
        })
    }

    fn initialize(&self) -> Result<Session> {
        let id = Uuid::new_v4().to_string();
        self.publish(&Record::Initializing {
            owner: self.owner.clone(),
            id: id.clone(),
        })?;
        self.activate(&id)
    }

    pub(super) fn recover(&self) -> Result<()> {
        let Some(Record::Initializing { id, .. }) = self.record()? else {
            return Err("VAULT_RECOVERY_DENIED");
        };
        self.save(&self.activate(&id)?)
    }

    pub(super) fn present(&self) -> Result<BTreeSet<String>> {
        match self.ready()? {
            Some(record) => Ok(self.open(record)?.table.entries.into_keys().collect()),
            None => Ok(BTreeSet::new()),
        }
    }

    pub(super) fn update(&self, key: String, value: Option<Value>) -> Result<()> {
        let mut session = match self.ready()? {
            Some(record) => self.open(record)?,
            None if value.is_none() => return Ok(()),
            None => self.initialize()?,
        };
        if let Some(value) = value {
            session.table.entries.insert(key, value);
        } else {
            session.table.entries.remove(&key);
        }
        self.save(&session)
    }

    // Import a single private legacy table. The encrypted source digest makes
    // a crash between publication and unlink retryable without merging changes.
    pub(super) fn migrate(&self, workspace: &str) -> Result<()> {
        let path = self.root.join(LEGACY);
        let bytes = read(&path, LIMIT)?.ok_or("VAULT_NO_LEGACY_CREDENTIALS")?;
        let mut parser = serde_json::Deserializer::from_slice(&bytes);
        let entries = parser.deserialize_map(Legacy).map_err(|_| INVALID)?;
        parser.end().map_err(|_| INVALID)?;
        for (key, value) in &entries {
            let [issuer, ws, secret, version]: [String; 4] =
                serde_json::from_str(key).map_err(|_| INVALID)?;
            if !name(&issuer)
                || ws != workspace
                || !name(&secret)
                || !uuid(&version)
                || slot(&issuer, &ws, &secret, &version) != *key
                || !valid(value)
            {
                return Err(INVALID);
            }
        }
        let imported = Table {
            entries,
            source: Some(hex::encode(Sha256::digest(&*bytes))),
        };
        let mut session = match self.record()? {
            Some(record) => self.open(record)?,
            None => self.initialize()?,
        };
        if session.table == Table::default() {
            session.table = imported;
            self.save(&session)?;
        } else if session.table != imported {
            return Err("VAULT_MIGRATION_CONFLICT");
        }
        let record = self.record()?.ok_or(UNCERTAIN)?;
        if self.open(record)?.table != session.table || read(&path, LIMIT)?.as_ref() != Some(&bytes)
        {
            return Err(UNCERTAIN);
        }
        fs::remove_file(path)
            .and_then(|_| veriq_platform_native::sync_dir(self.root))
            .map_err(|_| UNCERTAIN)
    }
}
