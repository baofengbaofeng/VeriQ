//! Managed Linux executors and skills require independent maintenance and release approvals.
//! Only new admission depends on approval. Cleanup, cancellation and recovery never use this module.
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::Deserialize;
use std::{
    fs,
    io::Read,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

const BASE: &str = "sha256:a1801b843b1bfaf77c501e7a6d3f709401a1e0c83863037fa3aab063a7fdb9dc";
const RELEASE: &str = "centos-linux-release-0:8.4-1.2105.el8.noarch\t";
const LIMIT: u64 = 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Record {
    version: u8,
    role: String,
    image: String,
    image_id: String,
    base_digest: String,
    owner: String,
    patch_source: String,
    rollback_image: String,
    issued_at: u64,
    expires_at: u64,
    rpms: Vec<String>,
}

/// Read host policy only. The container reference and submitted job cannot choose a trust store.
fn read(name: &str) -> Option<Vec<u8>> {
    let path = Path::new("/etc/veriq/centos").join(name);
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > LIMIT {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
            return None;
        }
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= LIMIT).then_some(bytes)
}

/// Accept only raw, distinct, operator-installed Ed25519 keys and signatures over identical bytes.
fn signed(record: &[u8], keys: [&[u8]; 2], signatures: [&[u8]; 2]) -> bool {
    keys[0] != keys[1]
        && keys.iter().zip(signatures).all(|(key, signature)| {
            key.len() == 32
                && signature.len() == 64
                && UnparsedPublicKey::new(&ED25519, *key)
                    .verify(record, signature)
                    .is_ok()
        })
}

fn digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    })
}

fn pin(role: &str, image: &str) -> bool {
    match role {
        "executor" => digest(image),
        "skill" => image.split_once('@').is_some_and(|(name, hash)| {
            name.contains('/')
                && name.starts_with(|c: char| c.is_ascii_alphanumeric())
                && name
                    .bytes()
                    .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || b"./:_-".contains(&v))
                && digest(hash)
        }),
        _ => false,
    }
}

fn source(owner: &str, location: &str) -> bool {
    let Ok(url) = url::Url::parse(location) else {
        return false;
    };
    let Some(domain) = url.domain() else {
        return false;
    };
    let domain = domain.trim_end_matches('.');
    let denied = [
        "vault.centos.org",
        "example.org",
        "example.com",
        "example.net",
        "example",
        "localhost",
        "invalid",
        "test",
    ];
    let placeholder = [
        "unknown",
        "tbd",
        "none",
        "test",
        "owner",
        "todo",
        "example",
        "placeholder",
        "待定",
        "示例",
        "占位",
    ];
    !owner.is_empty()
        && owner.trim() == owner
        && owner.chars().count() <= 160
        && !owner
            .chars()
            .any(|v| v.is_control() || matches!(v, '<' | '>'))
        && !placeholder.contains(
            &owner
                .split_whitespace()
                .next()
                .unwrap_or("")
                .to_lowercase()
                .as_str(),
        )
        && url.scheme() == "https"
        && url.as_str() == location
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path() != "/"
        && domain.contains('.')
        && !denied
            .iter()
            .any(|v| domain == *v || domain.ends_with(&format!(".{v}")))
}

/// DNF may register an imported signing key as an RPM metadata record with no package payload.
fn signing_key(line: &str) -> bool {
    let Some((key, time)) = line
        .strip_prefix("gpg-pubkey-0:")
        .and_then(|v| v.strip_suffix(".(none)\t(none)"))
        .and_then(|v| v.split_once('-'))
    else {
        return false;
    };
    [key, time]
        .iter()
        .all(|v| v.len() == 8 && v.bytes().all(|c| c.is_ascii_hexdigit()))
}

fn current(record: &[u8], role: &str, image: &str, now: u64) -> bool {
    let Ok(r) = serde_json::from_slice::<Record>(record) else {
        return false;
    };
    r.version == 1
        && r.role == role
        && r.image == image
        && pin(role, image)
        && digest(&r.image_id)
        && (role != "executor" || image == r.image_id)
        && r.base_digest == BASE
        && r.issued_at > 0
        && r.issued_at <= now
        && now < r.expires_at
        && source(&r.owner, &r.patch_source)
        && pin(role, &r.rollback_image)
        && r.rollback_image.rsplit('@').next() != image.rsplit('@').next()
        && r.rpms.iter().any(|line| line.starts_with(RELEASE))
        && r.rpms.iter().all(|line| {
            signing_key(line)
                || line.contains('\t')
                    && line.rsplit_once("Key ID ").is_some_and(|(_, key)| {
                        key.len() == 16 && key.bytes().all(|v| v.is_ascii_hexdigit())
                    })
        })
}

/// Verify a pinned managed image immediately before a new execution. Missing policy denies the launch.
pub fn approved_image(role: &str, image: &str) -> bool {
    fn verify(role: &str, image: &str) -> Option<bool> {
        if !pin(role, image) {
            return None;
        }
        let record = read(&format!("{role}.json"))?;
        let a = read("maintainer.pub")?;
        let b = read("release.pub")?;
        let first = read(&format!("{role}.maintainer.sig"))?;
        let second = read(&format!("{role}.release.sig"))?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
        Some(signed(&record, [&a, &b], [&first, &second]) && current(&record, role, image, now))
    }
    verify(role, image).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use serde_json::json;

    #[test]
    fn independent_signed_scope_expires_and_never_authorizes_a_different_image() {
        let key = || {
            let random = ring::rand::SystemRandom::new();
            let bytes = Ed25519KeyPair::generate_pkcs8(&random).unwrap();
            Ed25519KeyPair::from_pkcs8(bytes.as_ref()).unwrap()
        };
        let (first, second) = (key(), key());
        let executor = format!("sha256:{}", "1".repeat(64));
        let rollback = format!("sha256:{}", "2".repeat(64));
        let mut record = json!({"version":1,"role":"executor","image":executor,"imageId":executor,
            "baseDigest":BASE,"owner":"Fixture maintainer","patchSource":"https://packages.fixture.local/snapshot",
            "rollbackImage":rollback,"issuedAt":5,"expiresAt":10,
            "rpms":[format!("{RELEASE}RSA/SHA256, Key ID 05b555b38483c65d")]});
        let input = record.to_string();
        let bytes = input.as_bytes();
        let a = first.sign(bytes);
        let b = second.sign(bytes);
        let keys = [first.public_key().as_ref(), second.public_key().as_ref()];
        let signatures = [a.as_ref(), b.as_ref()];
        assert!(signed(bytes, keys, signatures));
        assert!(!signed(b"tampered", keys, signatures));
        assert!(!signed(bytes, [keys[0]; 2], [signatures[0]; 2]));
        assert!(!signed(bytes, keys, [signatures[0]; 2]));
        assert!(current(bytes, "executor", &executor, 5));
        assert!(!current(bytes, "executor", &executor, 4));
        assert!(!current(bytes, "executor", &executor, 10));
        assert!(!current(bytes, "executor", &rollback, 6));
        assert!(!current(bytes, "skill", &executor, 6));
        assert!(!approved_image("../outside", &executor));
        for (field, value) in [
            ("owner", "TODO"),
            ("patchSource", "https://vault.centos.org/8.4.2105/"),
            ("patchSource", "https://example.com/placeholder"),
            ("rollbackImage", &executor),
        ] {
            let original = record[field].take();
            record[field] = json!(value);
            assert!(!current(
                record.to_string().as_bytes(),
                "executor",
                &executor,
                6
            ));
            record[field] = original;
        }
    }
}
