//! Only the native catalog supplies signed pins. IPC can change one exact pin or
//! inspect its presence. Secret values and the system key never enter a reply.
#[cfg(target_os = "linux")]
mod linux;
mod storage;
#[cfg(test)]
mod tests;

use crate::{Result, ipc::Scope};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeSet, path::Path};
use storage::{Keys, Store, System};
use uuid::Uuid;

const DENIED: &str = "CREDENTIAL_SCOPE_MISMATCH";
const INVALID: &str = "INVALID_SECRET_VALUE";
const FAILED: &str = "VAULT_FAILED";
const PENDING: &str = "VAULT_INITIALIZATION_RECOVERY_REQUIRED";
const MIGRATE: &str = "VAULT_MIGRATION_REQUIRED";
const MISSING: &str = "VAULT_KEY_MISSING";
const UNCERTAIN: &str = "VAULT_MUTATION_UNCONFIRMED";

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Credentials {
        bundle_id: String,
    },
    SetCredential {
        bundle_id: String,
        reference: Reference,
        value: Value,
    },
    RemoveCredential {
        bundle_id: String,
        reference: Reference,
    },
    MigrateCredentials {},
    RecoverCredentialInitialization {},
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reference {
    issuer_id: String,
    workspace_id: String,
    secret_ref: String,
    version_id: String,
}

#[derive(Deserialize, Serialize, Ord, PartialOrd, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pin {
    secret_ref: String,
    version_id: String,
}

fn uuid(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|u| !u.is_nil() && u.to_string() == id)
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

// Preserve nested JSON for custom login methods while applying the same bounds
// and required string fields as the server's credential writer.
fn valid(value: &Value) -> bool {
    fn readable(text: &str, max: usize) -> bool {
        !text.trim().is_empty() && !text.contains('\0') && text.chars().count() <= max
    }
    value.as_object().is_some_and(|fields| {
        !fields.is_empty()
            && fields.iter().all(|(key, field)| {
                readable(key, 100)
                    && match field.as_str() {
                        Some(text) => readable(text, 32768),
                        None => {
                            !matches!(key.as_str(), "username" | "password" | "token" | "apiKey")
                        }
                    }
            })
    }) && zeroize::Zeroizing::new(value.to_string()).len() <= 32768
}

// Keep the historical four-part key unambiguous and version-specific.
fn slot(issuer: &str, workspace: &str, secret: &str, version: &str) -> String {
    json!([issuer, workspace, secret, version]).to_string()
}

/// Called under the host's identity and idle checks. The catalog has already
/// verified the signature, expiry and issuer against the enrolled profile.
pub(crate) fn command(
    root: &Path,
    scope: &Scope,
    request: &Value,
    bundle: Option<&Value>,
) -> Result<Value> {
    dispatch(root, scope, request, bundle, &System)
}

/// Inspect local state without initializing a profile or prompting for a key
/// on every Agent status poll. Key errors surface during explicit operations.
pub(crate) fn issue(root: &Path, scope: &Scope) -> Option<Value> {
    Store::new(root, scope, &System)
        .and_then(|store| store.inspect())
        .err()
        .map(Value::from)
}

fn dispatch(
    root: &Path,
    scope: &Scope,
    request: &Value,
    bundle: Option<&Value>,
    keys: &dyn Keys,
) -> Result<Value> {
    let command = Request::deserialize(request).map_err(|_| "INVALID_CREDENTIAL_REQUEST")?;
    let store = Store::new(root, scope, keys)?;
    let (bundle_id, mutation) = match command {
        Request::RecoverCredentialInitialization {} => {
            store.recover()?;
            return Ok(json!({"recovered":true,"credentialMode":"os-vault"}));
        }
        Request::MigrateCredentials {} => {
            store.migrate(&scope.workspace)?;
            return Ok(json!({"migrated":true,"credentialMode":"os-vault"}));
        }
        Request::Credentials { bundle_id } => (bundle_id, None),
        Request::SetCredential {
            bundle_id,
            reference,
            value,
        } => (bundle_id, Some((reference, Some(value)))),
        Request::RemoveCredential {
            bundle_id,
            reference,
        } => (bundle_id, Some((reference, None))),
    };
    let package = bundle.ok_or(DENIED)?;
    let issuer = package["issuerId"]
        .as_str()
        .filter(|id| name(id))
        .ok_or(DENIED)?;
    if !uuid(&bundle_id)
        || package["packageId"] != bundle_id
        || package["workspaceId"] != scope.workspace
        || package["runtimeId"] != scope.device
        || package["user"] != scope.user
        || !package["data"].is_object()
    {
        return Err(DENIED);
    }
    let mut pins = BTreeSet::new();
    if let Some(raw) = package["data"].get("secretVersions") {
        for item in raw.as_array().ok_or(DENIED)? {
            let pin = Pin::deserialize(item).map_err(|_| DENIED)?;
            if package["v"] != 2
                || pins.len() == 100
                || !name(&pin.secret_ref)
                || !uuid(&pin.version_id)
                || !pins.insert(pin)
            {
                return Err(DENIED);
            }
        }
    }
    if let Some((reference, value)) = mutation {
        let pin = Pin {
            secret_ref: reference.secret_ref,
            version_id: reference.version_id,
        };
        if issuer != reference.issuer_id
            || scope.workspace != reference.workspace_id
            || !pins.contains(&pin)
        {
            return Err(DENIED);
        }
        if value.as_ref().is_some_and(|v| !valid(v)) {
            return Err(INVALID);
        }
        store.update(
            slot(issuer, &scope.workspace, &pin.secret_ref, &pin.version_id),
            value,
        )?;
        return Ok(json!({"saved":true}));
    }
    let entries = store.present()?;
    let references: Vec<_> = pins
        .into_iter()
        .map(|pin| {
            let configured = entries.contains(&slot(
                issuer,
                &scope.workspace,
                &pin.secret_ref,
                &pin.version_id,
            ));
            json!({"secretRef":pin.secret_ref,"versionId":pin.version_id,"configured":configured})
        })
        .collect();
    Ok(json!({"issuerId":issuer,"workspaceId":scope.workspace,"references":references}))
}
