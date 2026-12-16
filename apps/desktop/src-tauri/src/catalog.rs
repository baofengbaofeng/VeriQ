//! Local data is named by canonical IDs. The renderer never supplies a
//! profile, trust anchor, network destination or filesystem location.
mod audit;
mod query;

use crate::{
    Host, Result, Session, check, connection, enrollment, ipc, lifecycle, recording, vault,
};
pub(super) use audit::audit;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tauri::WebviewWindow;
use time::OffsetDateTime;
use uuid::Uuid;
use veriq_desktop_contract::{OfflineTrust, offline};

const INVALID: &str = "INVALID_LOCAL_REQUEST";
const DENIED: &str = "AGENT_SCOPE_DENIED";
const STORAGE: &str = "LOCAL_STORAGE_UNAVAILABLE";
const UNTRUSTED: &str = "ISSUER_NOT_TRUSTED";
const BAD_PACKAGE: &str = "INVALID_OFFLINE_PACKAGE";

fn identifier(id: &str) -> Result<&str> {
    if Uuid::parse_str(id).is_ok_and(|v| !v.is_nil() && id == v.to_string()) {
        Ok(id)
    } else {
        Err(INVALID)
    }
}

fn permissions<'a>(host: &Host, me: &'a Value) -> Option<&'a Vec<Value>> {
    if host.selected != host.binding.workspace
        || me["accountId"] != host.binding.user
        || [&host.selected, &host.binding.device, &host.binding.user]
            .iter()
            .any(|id| identifier(id).is_err())
    {
        return None;
    }
    me["workspaces"]
        .as_array()?
        .iter()
        .find(|r| r["workspaceId"] == host.selected)?["permissions"]
        .as_array()
}

pub(super) fn permitted(host: &Host, me: &Value) -> bool {
    permissions(host, me).is_some_and(|rights| {
        ["execute", "download"]
            .iter()
            .all(|k| rights.iter().any(|p| p == *k))
    })
}

pub(super) async fn authorize(host: &Host) -> Result<()> {
    if !permitted(host, &host.identity().await?) {
        return Err(DENIED);
    }
    connection::verify_profile(host.runtime())
}

fn private(path: &Path) -> Result<u64> {
    let meta = path.symlink_metadata().map_err(|_| STORAGE)?;
    if !meta.is_file() {
        return Err(STORAGE);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != rustix::process::geteuid().as_raw()
            || meta.mode() & 0o077 != 0
            || meta.nlink() != 1
        {
            return Err(STORAGE);
        }
    }
    #[cfg(windows)]
    veriq_platform_native::private_path(path, false).map_err(|_| STORAGE)?;
    Ok(meta.len())
}

fn read(path: &Path, max: u64) -> Result<Vec<u8>> {
    if private(path)? > max {
        return Err(STORAGE);
    }
    fs::read(path).map_err(|_| STORAGE)
}

struct Anchor {
    issuer: String,
    key: Vec<u8>,
}
fn anchor(host: &Host) -> Result<Anchor> {
    let binding = &host.binding;
    let path = host.runtime().join(OfflineTrust::FILE);
    let record: OfflineTrust =
        serde_json::from_slice(&read(&path, OfflineTrust::MAX).map_err(|_| UNTRUSTED)?)
            .map_err(|_| UNTRUSTED)?;
    if !record.matches(
        &host.origin,
        &binding.workspace,
        &binding.device,
        &binding.user,
    ) || record.revoked.contains(&record.fingerprint)
    {
        return Err(UNTRUSTED);
    }
    let key = hex::decode(record.key.ok_or(UNTRUSTED)?).map_err(|_| UNTRUSTED)?;
    if key.len() != 32 || hex::encode(Sha256::digest(&key)) != record.fingerprint {
        return Err(UNTRUSTED);
    }
    Ok(Anchor {
        issuer: record.issuer,
        key,
    })
}

fn verified(host: &Host, trust: &Anchor, raw: &[u8], cached: bool) -> Result<Value> {
    let verify = if cached {
        offline::inspect_cached
    } else {
        offline::inspect
    };
    let (package, digest) =
        verify(raw, &trust.key, enrollment::engine()?).map_err(|_| BAD_PACKAGE)?;
    if package.server != host.origin
        || package.workspace_id.to_string() != host.binding.workspace
        || package.runtime_id.to_string() != host.binding.device
        || package.user != host.binding.user
        || package.package_id.is_nil()
        || package.publication_id.is_none_or(|p| p.is_nil())
    {
        return Err(DENIED);
    }
    let expired = package.expires_at <= OffsetDateTime::now_utc();
    let mut result = serde_json::to_value(package).map_err(|_| BAD_PACKAGE)?;
    result["issuerId"] = json!(trust.issuer);
    result["packageSha256"] = json!(digest);
    result["expired"] = json!(expired);
    Ok(result)
}

fn file(host: &Host, id: &str) -> Result<PathBuf> {
    Ok(host
        .runtime()
        .join(format!("offline-package-{}.json", identifier(id)?)))
}

fn fetch(host: &Host, trust: &Anchor, id: &str, cached: bool) -> Result<Value> {
    let raw = read(&file(host, id)?, offline::MAX_BYTES as u64)?;
    let package = verified(host, trust, &raw, cached)?;
    if package["packageId"] != id {
        return Err(BAD_PACKAGE);
    }
    Ok(package)
}

pub(super) fn load(host: &Host, id: &str) -> Result<Value> {
    fetch(host, &anchor(host)?, id, false)
}

fn summary(p: &Value) -> Value {
    json!({"id":p["packageId"],"bundleId":p["packageId"],"publicationId":p["publicationId"],
        "name":p["title"],"workspaceId":p["workspaceId"],"createdAt":p["issuedAt"],"expiresAt":p["expiresAt"],
        "debug":p["v"]==2,"expired":p["expired"],"issuerId":p["issuerId"],"sha256":p["packageSha256"],
        "revocationStatus":"UNKNOWN"})
}

pub(super) fn bundles(host: &Host) -> Result<Vec<Value>> {
    let mut items = vec![];
    let mut trust = None;
    for entry in fs::read_dir(host.runtime()).map_err(|_| STORAGE)? {
        let name = entry.map_err(|_| STORAGE)?.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|v| v.strip_prefix("offline-package-"))
            .and_then(|v| v.strip_suffix(".json"))
        else {
            continue;
        };
        if trust.is_none() {
            trust = Some(anchor(host)?);
        }
        // One corrupt or unrelated file must not authorize any reads or hide
        // the other correctly signed packages in this installation.
        if let Ok(p) = fetch(host, trust.as_ref().ok_or(UNTRUSTED)?, id, true) {
            items.push(summary(&p));
        }
    }
    Ok(items)
}

fn store(host: &Host, raw: &[u8], publication: &str, debug: bool) -> Result<Value> {
    let package = verified(host, &anchor(host)?, raw, false)?;
    if package["publicationId"] != publication || (package["v"] == 2) != debug {
        return Err(BAD_PACKAGE);
    }
    let target = file(host, package["packageId"].as_str().ok_or(BAD_PACKAGE)?)?;
    let tmp = host
        .runtime()
        .join(format!(".package-{}.tmp", Uuid::new_v4()));
    let mut pending = recording::private_file(&tmp).map_err(|_| STORAGE)?;
    let commit = || -> std::io::Result<()> {
        pending.write_all(raw)?;
        pending.sync_all()?;
        drop(pending);
        fs::rename(&tmp, target)?;
        veriq_platform_native::sync_dir(host.runtime())
    };
    if commit().is_err() {
        let _ = fs::remove_file(tmp);
        return Err(STORAGE);
    }
    Ok(summary(&package))
}

// The issuance endpoint names a publication. Its signed packageId becomes
// the local bundleId for every subsequent operation, including execution.
async fn download(host: &Host, publication: &str, debug: bool) -> Result<Value> {
    identifier(publication)?;
    anchor(host)?;
    let url = format!(
        "{}/api/v1/workspaces/{}/offline-packages",
        host.origin, host.selected
    );
    let body = json!({"requestId":Uuid::new_v4(),"publicationId":publication,
        "runtimeId":host.binding.device,"validSeconds":3600,"debug":debug});
    let reply = host.send(host.client.post(url).json(&body)).await?;
    let raw = serde_json::to_vec(&reply).map_err(|_| BAD_PACKAGE)?;
    store(host, &raw, publication, debug)
}

// A valid signature does not undo a later credential revocation. Only a
// currently active version can receive a new local secret. Removing a value
// for the original signed slot stays possible after revocation.
async fn current_pin(host: &Host, request: &Value, package: &Value) -> Result<()> {
    let reference = &request["reference"];
    let version = identifier(reference["versionId"].as_str().ok_or(INVALID)?)?;
    let secret = reference["secretRef"].as_str().ok_or(INVALID)?;
    if package["v"] != 2
        || package["issuerId"] != reference["issuerId"]
        || reference["workspaceId"] != host.selected
        || !package["data"]["secretVersions"]
            .as_array()
            .is_some_and(|pins| {
                pins.iter()
                    .any(|pin| pin["versionId"] == version && pin["secretRef"] == secret)
            })
    {
        return Err(DENIED);
    }
    let page = host
        .request(&format!(
            "workspaces/{}/credentials?versionId={version}&revoked=false&size=1",
            host.selected
        ))
        .await?;
    let item = &page["items"][0];
    if page["total"] != 1
        || item["versionId"] != version
        || item["secretRef"] != secret
        || item["revoked"] != false
    {
        return Err(DENIED);
    }
    Ok(())
}

async fn dispatch(host: &Host, op: &str, r: &Value) -> Result<Value> {
    let empty = json!({});
    let query = r.get("query").unwrap_or(&empty);
    let id = || identifier(r["bundleId"].as_str().ok_or(INVALID)?);
    if matches!(op, "bundlePage" | "readResource" | "source") && r["workspaceId"] != host.selected {
        return Err(DENIED);
    }
    match op {
        "bundlePage" => {
            query::fields(r, &["operation", "workspaceId", "query"])?;
            query::packages(host, query)
        }
        "readResource" | "source" => query::resource(&load(host, id()?)?, r),
        "download" => {
            query::fields(r, &["operation", "bundleId", "debug"])?;
            download(host, id()?, r["debug"].as_bool().ok_or(INVALID)?).await
        }
        "clearBundle" => {
            query::fields(r, &["operation", "bundleId"])?;
            fetch(host, &anchor(host)?, id()?, true)?;
            fs::remove_file(file(host, id()?)?).map_err(|_| STORAGE)?;
            veriq_platform_native::sync_dir(host.runtime()).map_err(|_| STORAGE)?;
            Ok(json!({"bundleId":id()?}))
        }
        "credentials"
        | "setCredential"
        | "removeCredential"
        | "migrateCredentials"
        | "recoverCredentialInitialization" => {
            let bundle = match op {
                "migrateCredentials" | "recoverCredentialInitialization" => None,
                _ => Some(load(host, id()?)?),
            };
            if op == "setCredential" {
                current_pin(host, r, bundle.as_ref().ok_or(DENIED)?).await?;
            }
            // Some system vaults use blocking native calls or unlock dialogs.
            let root = host.runtime().to_owned();
            let scope = host.binding.clone();
            let request = r.clone();
            tokio::task::spawn_blocking(move || {
                vault::command(&root, &scope, &request, bundle.as_ref())
            })
            .await
            .map_err(|_| "VAULT_FAILED")?
        }
        _ => Err(INVALID),
    }
}

fn exclusive(op: &str) -> bool {
    matches!(
        op,
        "clearBundle"
            | "setCredential"
            | "removeCredential"
            | "migrateCredentials"
            | "recoverCredentialInitialization"
    )
}

async fn checked(host: &Host, op: &str, request: &Value) -> Result<()> {
    let me = host.identity().await?;
    if !permitted(host, &me) {
        return Err(DENIED);
    }
    if matches!(
        op,
        "credentials"
            | "setCredential"
            | "removeCredential"
            | "migrateCredentials"
            | "recoverCredentialInitialization"
    ) && !permissions(host, &me).is_some_and(|p| p.iter().any(|v| v == "manage_environment"))
    {
        return Err(DENIED);
    }
    connection::verify_profile(host.runtime())?;
    if exclusive(op) {
        let mut keys = vec!["operation"];
        if !matches!(op, "migrateCredentials" | "recoverCredentialInitialization") {
            keys.push("bundleId");
            identifier(request["bundleId"].as_str().ok_or(INVALID)?)?;
        }
        if matches!(op, "setCredential" | "removeCredential") {
            keys.push("reference");
            query::fields(
                &request["reference"],
                &["issuerId", "workspaceId", "secretRef", "versionId"],
            )?;
            if op == "setCredential" {
                keys.push("value");
                if !request["value"].is_object() {
                    return Err(INVALID);
                }
            }
        }
        query::fields(request, &keys)?;
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn local_catalog(
    window: WebviewWindow,
    session: Session<'_>,
    request: Value,
) -> Result<Value> {
    check(&window)?;
    let op = request["operation"].as_str().ok_or(INVALID)?;
    if !matches!(
        op,
        "operationAuditPage"
            | "select"
            | "download"
            | "bundlePage"
            | "readResource"
            | "source"
            | "credentials"
    ) && !exclusive(op)
    {
        return Err(INVALID);
    }
    let mut host = session.lock().await;
    if op == "operationAuditPage" {
        query::fields(&request, &["operation", "query"])?;
        let me = host.identity().await?;
        let user = identifier(me["accountId"].as_str().ok_or(DENIED)?)?;
        return audit::page(&host, user, request.get("query").unwrap_or(&json!({}))).await;
    }
    if op == "select" {
        query::fields(&request, &["operation", "workspaceId"])?;
        let workspace = identifier(request["workspaceId"].as_str().ok_or(INVALID)?)?;
        if host.binding.workspace != workspace
            || host.binding.user != host.identity().await?["accountId"]
        {
            return Err(DENIED);
        }
        let result = crate::choose_workspace(&mut host, workspace.to_owned()).await?;
        audit(&host, op, "success").await?;
        return Ok(result);
    }
    checked(&host, op, &request).await?;
    let _guard;
    let lock;
    if exclusive(op) {
        _guard = lifecycle::STOP.try_acquire().map_err(|_| "HOST_BUSY")?;
        let scope = host.binding.clone();
        let epoch = host.streams.epoch;
        let message = format!(
            "确认本机更改 / Confirm local change\n{op}\n{} · {}\n{}",
            scope.workspace,
            scope.device,
            request["bundleId"].as_str().unwrap_or("")
        );
        drop(host);
        if !lifecycle::confirm(&window, &message).await {
            return Err("USER_CANCELLED");
        }
        check(&window)?;
        host = session.lock().await;
        if epoch != host.streams.epoch || host.binding != scope {
            return Err(DENIED);
        }
        checked(&host, op, &request).await?;
        lock = ipc::owner_file(host.runtime())?;
        lock.try_lock().map_err(|_| "AGENT_BUSY")?;
        enrollment::drained(host.runtime()).await?;
    }
    let result = dispatch(&host, op, &request).await;
    audit(
        &host,
        op,
        if result.is_ok() { "success" } else { "failure" },
    )
    .await
    .map_err(|_| "LOCAL_OPERATION_UNCONFIRMED")?;
    result
}

#[cfg(test)]
mod tests;
