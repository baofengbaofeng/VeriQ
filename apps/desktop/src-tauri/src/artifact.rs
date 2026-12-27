//! Only the host handles raw evidence. Resolve a typed identifier against the
//! current report, verify bytes, then publish only to a native user choice.
pub mod download;
pub mod identity;
mod workbook;
use super::{Host, Result, Session, check, ipc, operations::uuid};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tauri::WebviewWindow;
use tokio::sync::Semaphore;
use uuid::Uuid;
use veriq_desktop_contract::{Operation, Query, Read as Report};

const DENIED: &str = "ARTIFACT_DOWNLOAD_DENIED";
const INVALID: &str = "ARTIFACT_CHANGED";
const MAX: usize = 32 * 1024 * 1024;
static DIALOG: Semaphore = Semaphore::const_new(1);

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Input {
    local: bool,
    run_id: Uuid,
    attempt_id: Uuid,
    artifact_id: Uuid,
    action: Action,
    preferences: Option<crate::trace::Preferences>,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Preview,
    Trace,
    Save,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: Uuid,
    attempt_id: Uuid,
    kind: String,
    state: String,
    sha256: String,
    size_bytes: usize,
}
impl Entry {
    fn extension(&self) -> Result<&'static str> {
        match self.kind.as_str() {
            "TRACE" => Ok("zip"),
            "SCREENSHOT" => Ok("png"),
            "VIDEO" => Ok("webm"),
            "DOWNLOAD" => Ok("tar"),
            "BINARY" => Ok("bin"),
            _ => Err(INVALID),
        }
    }
    fn verify(&self, bytes: &[u8]) -> Result<()> {
        if bytes.len() != self.size_bytes || hex::encode(Sha256::digest(bytes)) != self.sha256 {
            return Err(INVALID);
        }
        Ok(())
    }
}
fn permitted(me: &Value, workspace: &str) -> bool {
    me["workspaces"].as_array().is_some_and(|rows| {
        rows.iter().any(|row| {
            row["workspaceId"] == workspace
                && row["permissions"].as_array().is_some_and(|permissions| {
                    ["download", "manage_environment"]
                        .iter()
                        .all(|key| permissions.iter().any(|p| p == *key))
                })
        })
    })
}
impl Input {
    async fn authorize(&self, host: &Host, epoch: u64) -> Result<()> {
        if host.streams.epoch != epoch
            || self.run_id.is_nil()
            || self.attempt_id.is_nil()
            || self.artifact_id.is_nil()
        {
            return Err(DENIED);
        }
        uuid(&host.selected)?;
        let me = host.identity().await?;
        if !permitted(&me, &host.selected)
            || self.local
                && (host.binding.workspace != host.selected || me["accountId"] != host.binding.user)
        {
            return Err(DENIED);
        }
        Ok(())
    }
    async fn resolve(&self, host: &Host) -> Result<Entry> {
        let page = if self.local {
            let request = Report {
                operation: Operation::ArtifactPage,
                workspace_id: host.selected.parse().map_err(|_| DENIED)?,
                run_id: Some(self.run_id),
                attempt_id: Some(self.attempt_id),
                after_sequence: None,
                query: Some(Query {
                    q: Some(self.artifact_id.to_string()),
                    size: Some(1),
                    ..Default::default()
                }),
            };
            ipc::send(
                &host.agent_pool,
                host.runtime(),
                &host.binding,
                ipc::Command::Report {
                    request: Box::new(request),
                },
            )
            .await?
        } else {
            host.request(&format!(
                "workspaces/{}/runs/{}/report/artifacts?page=1&size=1&q={}",
                host.selected, self.run_id, self.artifact_id
            ))
            .await?
        };
        self.checked_entry(&page)
    }
    fn checked_entry(&self, page: &Value) -> Result<Entry> {
        let entry: Entry = serde_json::from_value(page["items"][0].clone()).map_err(|_| DENIED)?;
        if entry.id != self.artifact_id
            || entry.attempt_id != self.attempt_id
            || entry.state != "AVAILABLE"
            || entry.size_bytes
                > if matches!(self.action, Action::Save) {
                    128 * 1024 * 1024
                } else {
                    MAX
                }
        {
            return Err(DENIED);
        }
        entry.extension()?;
        Ok(entry)
    }
    fn source(&self, host: &Host, entry: &Entry) -> Result<Source> {
        if self.local {
            let name = match entry.kind.as_str() {
                "TRACE" => "trace.zip",
                "SCREENSHOT" => "screenshot.png",
                "VIDEO" => "video.webm",
                "DOWNLOAD" => "downloads.tar",
                _ => return Err(DENIED),
            };
            return Ok(Source::Local(
                host.runtime().to_path_buf(),
                self.attempt_id,
                name,
            ));
        }
        Ok(Source::Cloud(
            host.client
                .get(format!(
                    "{}/api/v1/workspaces/{}/attempts/{}/artifacts/{}",
                    host.origin, host.selected, self.attempt_id, self.artifact_id
                ))
                .bearer_auth(host.token.as_ref().ok_or(DENIED)?)
                .timeout(std::time::Duration::from_secs(45)),
        ))
    }
}
enum Source {
    Local(PathBuf, Uuid, &'static str),
    Cloud(reqwest::RequestBuilder),
}
impl Source {
    async fn load(self, size: usize) -> Result<Vec<u8>> {
        match self {
            Self::Local(root, id, name) => tokio::task::spawn_blocking(move || {
                let mut bytes = Vec::new();
                open(&root, id, name)
                    .map_err(|_| DENIED)?
                    .take(size as u64 + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| INVALID)?;
                Ok(bytes)
            })
            .await
            .map_err(|_| DENIED)?,
            Self::Cloud(request) => {
                let mut response = veriq_telemetry::control_request(
                    &veriq_telemetry::TraceContext::new(),
                    "desktop.control",
                    request,
                )
                .await
                .map_err(|_| DENIED)?;
                if response.status() != reqwest::StatusCode::OK
                    || response.content_length().is_some_and(|v| v != size as u64)
                {
                    return Err(DENIED);
                }
                let mut bytes = Vec::with_capacity(size);
                while let Some(chunk) = response.chunk().await.map_err(|_| INVALID)? {
                    if chunk.len() > size - bytes.len() {
                        return Err(INVALID);
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(bytes)
            }
        }
    }
}

#[cfg(unix)]
fn open(root: &Path, id: Uuid, name: &str) -> std::io::Result<std::fs::File> {
    use rustix::fs::{Mode, OFlags, openat};
    use std::os::unix::fs::MetadataExt;
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
    let mut dir = rustix::fs::open(root, flags | OFlags::DIRECTORY, Mode::empty())?;
    for part in ["execution", "attempts", &id.to_string(), "evidence"] {
        dir = openat(&dir, part, flags | OFlags::DIRECTORY, Mode::empty())?;
    }
    let file = std::fs::File::from(openat(&dir, name, flags, Mode::empty())?);
    let meta = file.metadata()?;
    if !meta.is_file() || meta.nlink() != 1 || meta.uid() != rustix::process::geteuid().as_raw() {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    Ok(file)
}
#[cfg(windows)]
fn open(root: &Path, id: Uuid, name: &str) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    let mut dir = root.to_owned();
    for part in ["execution", "attempts", &id.to_string(), "evidence"] {
        dir.push(part);
        veriq_platform_native::private_path(&dir, true)?;
    }
    let path = dir.join(name);
    veriq_platform_native::private_path(&path, false)?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x00200000)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.file_attributes() & 0x400 != 0 {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    Ok(file)
}
fn stage(path: &Path, bytes: &[u8]) -> Result<tempfile::NamedTempFile> {
    if !path.is_absolute() || path.symlink_metadata().is_ok() {
        return Err("ARTIFACT_PATH_INVALID");
    }
    let mut temp =
        tempfile::NamedTempFile::new_in(path.parent().ok_or(DENIED)?).map_err(|_| DENIED)?;
    temp.write_all(bytes)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|_| DENIED)?;
    Ok(temp)
}

async fn choose(window: &WebviewWindow, file: String) -> Option<PathBuf> {
    #[cfg(all(test, target_os = "linux", feature = "log-probe"))]
    if std::env::var("VERIQ_REPORT_HOST_TEST").as_deref() == Ok("1")
        || std::env::var("VERIQ_ASSISTANT_PROBE").as_deref() == Ok("1")
    {
        return Some(PathBuf::from(std::env::var_os("VERIQ_PROFILE")?).join(file));
    }
    rfd::AsyncFileDialog::new()
        .set_parent(window)
        .set_file_name(file)
        .save_file()
        .await
        .map(|handle| handle.path().to_owned())
}

#[tauri::command]
pub async fn artifact(window: WebviewWindow, session: Session<'_>, input: Input) -> Result<()> {
    check(&window)?;
    let _permit = DIALOG.try_acquire().map_err(|_| "HOST_BUSY")?;
    let (epoch, entry) = {
        let host = session.lock().await;
        let epoch = host.streams.epoch;
        input.authorize(&host, epoch).await?;
        (epoch, input.resolve(&host).await?)
    };
    match (&input.action, &input.preferences) {
        (Action::Trace, Some(prefs)) if entry.kind == "TRACE" => prefs.check()?,
        (Action::Preview | Action::Save, None) => {}
        _ => return Err("TRACE_VIEWER_INVALID"),
    }
    if matches!(input.action, Action::Preview) && entry.kind != "SCREENSHOT" {
        return Err("SCREENSHOT_REQUIRED");
    }
    if !crate::lifecycle::confirm(
        &window,
        "原始证据可能包含业务凭证。仅在你有权限时保存或查看。 / Raw evidence \
            may contain credentials. Continue?",
    )
    .await
    {
        return Ok(());
    }
    let path = match input.action {
        Action::Save => match choose(
            &window,
            format!("veriq-evidence-{}.{}", entry.id, entry.extension()?),
        )
        .await
        {
            None => return Ok(()),
            Some(path) => Some(path),
        },
        Action::Preview | Action::Trace => None,
    };
    check(&window)?;
    let source = {
        let host = session.lock().await;
        input.authorize(&host, epoch).await?;
        input.source(&host, &entry)?
    };
    let bytes = source.load(entry.size_bytes).await?;
    // Re-check before writing even a temporary copy into a selected directory.
    {
        let host = session.lock().await;
        check(&window)?;
        input.authorize(&host, epoch).await?;
    }
    let Some(path) = path else {
        let trace = matches!(input.action, Action::Trace);
        let data = tokio::task::spawn_blocking(move || {
            entry.verify(&bytes)?;
            if trace {
                Ok(bytes)
            } else {
                crate::preview::decode(bytes)
            }
        })
        .await
        .map_err(|_| INVALID)??;
        let viewer = if trace {
            crate::trace::create(&window, data, input.preferences.as_ref().ok_or(INVALID)?).await?
        } else {
            crate::preview::create(&window, data).await?
        };
        let mut host = session.lock().await;
        if let Err(err) = input
            .authorize(&host, epoch)
            .await
            .and_then(|_| check(&window))
            .and_then(|_| viewer.show().map_err(|_| INVALID))
        {
            let _ = viewer.destroy();
            return Err(err);
        }
        let slot = if trace {
            &mut host.streams.trace
        } else {
            &mut host.streams.screenshot
        };
        if let Some(previous) = slot.replace(viewer) {
            let _ = previous.destroy();
        }
        return Ok(());
    };
    let (temp, path) = tokio::task::spawn_blocking(move || {
        entry.verify(&bytes)?;
        Result::Ok((stage(&path, &bytes)?, path))
    })
    .await
    .map_err(|_| DENIED)??;
    let host = session.lock().await;
    check(&window)?;
    input.authorize(&host, epoch).await?;
    temp.persist_noclobber(path).map_err(|_| DENIED)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_two_explicit_permissions_in_the_same_workspace_allow_export() {
        let mut me = json!({
            "workspaces": [{
            "workspaceId": "one",
            "role": "OWNER",
            "permissions": ["download"]
        },{
            "workspaceId": "two",
            "permissions": ["manage_environment"]
        }]
        });
        assert!(!permitted(&me, "one"));
        assert!(!permitted(&me, "two"));
        me["workspaces"][1]["permissions"] = json!(["download", "manage_environment"]);
        assert!(permitted(&me, "two"));
        assert!(!permitted(&me, "one"));
        let id = Uuid::new_v4();
        let mut input =
            json!({"runId":id,"attemptId":id,"artifactId":id,"action":"save","local":false});
        let request = serde_json::from_value::<Input>(input.clone()).unwrap();
        let mut page = json!({
            "items": [{
            "id": id,
            "attemptId": id,
            "state": "AVAILABLE",
            "kind": "TRACE",
            "sha256": "test",
            "sizeBytes": 3
        }]
        });
        assert!(request.checked_entry(&page).is_ok());
        page["items"][0]["attemptId"] = json!(Uuid::new_v4());
        assert!(request.checked_entry(&page).is_err());
        assert!(request.checked_entry(&json!({"items":[]})).is_err());
        input["path"] = json!("elsewhere");
        assert!(serde_json::from_value::<Input>(input).is_err());
    }
    #[test]
    fn validate_length_digest_and_publish_without_overwriting() {
        let bytes = b"evidence";
        let entry = Entry {
            id: Uuid::new_v4(),
            attempt_id: Uuid::new_v4(),
            kind: "TRACE".into(),
            state: "AVAILABLE".into(),
            sha256: hex::encode(Sha256::digest(bytes)),
            size_bytes: bytes.len(),
        };
        assert!(entry.verify(bytes).is_ok());
        assert!(entry.verify(b"Evidence").is_err());
        assert!(entry.verify(b"evidenc").is_err());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("existing");
        let staged = stage(&path, bytes).unwrap();
        std::fs::write(&path, b"original").unwrap();
        assert!(staged.persist_noclobber(&path).is_err());
        assert!(stage(&path, bytes).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
    #[cfg(unix)]
    #[test]
    fn reject_linked_files_and_directories() {
        let root = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4();
        let dir = root.path().join("execution/attempts").join(id.to_string());
        let evidence = dir.join("evidence");
        std::fs::create_dir_all(&evidence).unwrap();
        let path = evidence.join("trace.zip");
        std::fs::write(&path, b"data").unwrap();
        assert!(open(root.path(), id, "trace.zip").is_ok());
        std::os::unix::fs::symlink(&path, evidence.join("screenshot.png")).unwrap();
        assert!(open(root.path(), id, "screenshot.png").is_err());
        std::fs::hard_link(&path, evidence.join("other")).unwrap();
        assert!(open(root.path(), id, "trace.zip").is_err());
        let id2 = Uuid::new_v4();
        std::os::unix::fs::symlink(&dir, dir.parent().unwrap().join(id2.to_string())).unwrap();
        std::fs::write(evidence.join("video.webm"), b"data").unwrap();
        assert!(open(root.path(), id2, "video.webm").is_err());
    }
}
