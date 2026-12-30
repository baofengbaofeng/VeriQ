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

/// The accepted base is part of the host policy. A record cannot authorize a different base simply by
/// supplying a syntactically valid digest.
const BASE: &str = "sha256:a1801b843b1bfaf77c501e7a6d3f709401a1e0c83863037fa3aab063a7fdb9dc";
/// Match the package identity through the tab separating it from the signature metadata. A longer
/// release identifier sharing this prefix must not satisfy the required release check.
const RELEASE: &str = "centos-linux-release-0:8.4-1.2105.el8.noarch\t";
/// Bound each policy input separately, including signatures and public keys, before parsing or verifying
/// it. The much smaller raw key and signature lengths are checked again during verification.
const LIMIT: u64 = 1024 * 1024;

/// Versioned host attestation covering the execution role, release provenance, approved lifetime and
/// rollback target. Unknown fields must be rejected so a newer policy requirement cannot be silently
/// ignored by an older reader.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Record {
    version: u8,
    role: String,
    image: String,
    /// The local image ID is also the executor pin. A skill instead uses a repository reference with a
    /// manifest digest, which can differ from its local image ID.
    image_id: String,
    base_digest: String,
    owner: String,
    patch_source: String,
    rollback_image: String,
    issued_at: u64,
    expires_at: u64,
    /// Signed inventory lines from the release process. Admission checks their declared format without
    /// executing a package manager or consulting a live repository.
    rpms: Vec<String>,
}

/// Read host policy only. The container reference and submitted job cannot choose a trust store.
fn read(name: &str) -> Option<Vec<u8>> {
    let path = Path::new("/etc/veriq/centos").join(name);
    // Inspect the directory entry itself to reject a symbolic link as the final component. Deployment
    // must also protect the parent directory because opening the path is a separate operation.
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > LIMIT {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // On Unix the operator owns policy installation. Even a root-owned file is unsuitable if group
        // members or other users can change its contents.
        if metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
            return None;
        }
    }
    // Check the actual read as well as the metadata length. One extra byte distinguishes a file exactly
    // at the limit from a file that grew after inspection.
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
    // Position binds each signature to its installed role. Both checks consume the original record
    // bytes so parsing or formatting cannot reconcile two different approvals.
    keys[0] != keys[1]
        && keys.iter().zip(signatures).all(|(key, signature)| {
            key.len() == 32
                && signature.len() == 64
                && UnparsedPublicKey::new(&ED25519, *key)
                    .verify(record, signature)
                    .is_ok()
        })
}

/// Require the canonical algorithm prefix and lowercase hexadecimal spelling. Pin equality and rollback
/// comparisons below use the supplied strings directly.
fn digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    })
}

/// Recognize the two reference formats accepted by the launchers. Only these exact role names may
/// subsequently be interpolated into policy filenames.
fn pin(role: &str, image: &str) -> bool {
    match role {
        "executor" => digest(image),
        // The skill launcher passes the reference to the container CLI. Require a repository component
        // and an immutable digest, and exclude an initial option marker or whitespace.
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

/// Check that the maintenance declaration names an owner and a specific HTTPS location. This is an
/// offline provenance check. It does not contact the host or establish availability of future patches.
fn source(owner: &str, location: &str) -> bool {
    let Ok(url) = url::Url::parse(location) else {
        return false;
    };
    let Some(domain) = url.domain() else {
        return false;
    };
    // Strip the absolute DNS suffix before matching both reserved domains and their subdomains. Use a
    // label boundary so a similar suffix inside an unrelated domain is not treated as a match.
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
    // Reject an unresolved owner marker even when extra text follows it. Only the initial
    // whitespace-delimited token is compared, leaving normal multiword owner names intact.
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
        // Require the stored spelling to survive URL parsing exactly. The location must stand on its
        // own without embedded credentials, query parameters or a fragment.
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
    // The exception applies only to the package manager’s key record layout. Both hexadecimal fields
    // and the absent architecture and signature markers must match before bypassing the normal package
    // check.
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

/// Evaluate the signed declaration for this admission attempt. Pass the current Unix second explicitly
/// so both time boundaries are checked against one observation. The caller must independently verify
/// both signatures over the same record.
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
        // The issue second is inclusive and expiry is exclusive. A zero issue time cannot represent a
        // valid approval even if the expiry lies in the future.
        && r.issued_at > 0
        && r.issued_at <= now
        && now < r.expires_at
        && source(&r.owner, &r.patch_source)
        && pin(role, &r.rollback_image)
        // Require a different digest even if the rollback repository has a different name. A second
        // reference to the same artifact would leave the operator without a distinct fallback.
        && r.rollback_image.rsplit('@').next() != image.rsplit('@').next()
        && r.rpms.iter().any(|line| line.starts_with(RELEASE))
        // The signed inventory must include the required release package and account for every line.
        // Recognizing a key ID in the declaration does not itself verify the corresponding package
        // file.
        && r.rpms.iter().all(|line| {
            signing_key(line)
                || line.contains('\t')
                    && line.rsplit_once("Key ID ").is_some_and(|(_, key)| {
                        key.len() == 16 && key.bytes().all(|v| v.is_ascii_hexdigit())
                    })
        })
}

/// Verify a pinned managed image immediately before a new execution. Missing policy denies the launch.
/// Use the executor role with a local image digest or the skill role with a repository pinned by digest.
/// Read policy on every new admission so revocation and expiry apply to long-lived processes. A
/// successful check covers the host declaration only. The launcher still owns runtime and isolation
/// checks.
/// Reject mutable references before trying to read any operator files.
/// ```
/// use veriq_crypto::approved_image;
/// assert!(!approved_image("skill", "registry.example.org/tools/runner:latest"));
/// assert!(!approved_image("executor", "sha256:1234"));
/// ```
pub fn approved_image(role: &str, image: &str) -> bool {
    // Validate role and reference before constructing any host path. Missing files, unreadable keys and
    // a clock before the Unix epoch all produce the same denial at the public boundary.
    fn verify(role: &str, image: &str) -> Option<bool> {
        if !pin(role, image) {
            return None;
        }
        let record = read(&format!("{role}.json"))?;
        let a = read("maintainer.pub")?;
        let b = read("release.pub")?;
        let first = read(&format!("{role}.maintainer.sig"))?;
        let second = read(&format!("{role}.release.sig"))?;
        // Sample time after reading the policy files. An approval that expires during those reads must
        // not be accepted using a timestamp from the start of the operation.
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
        // Use independent ephemeral signers to exercise real verification without reading operator keys
        // or installing a host policy in the test environment.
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
        // Keep record scope tests separate from signature checks. This isolates the acceptance bounds
        // for time, role and image from the byte-level verification above.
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
