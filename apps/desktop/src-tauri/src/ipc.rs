use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;
use uuid::Uuid;
use veriq_desktop_contract::agent_reply;

#[derive(Deserialize, Serialize, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
pub struct Scope {
    pub user: String,
    pub workspace: String,
    pub device: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    revision: u64,
    limit: u8,
    dynamic: bool,
    #[serde(rename = "memoryMiB")]
    memory: u32,
    #[serde(rename = "diskMiB")]
    disk: u32,
    transfers: u8,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Cancellable {
    Running,
    Preparing,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub enum Command {
    Status,
    Prune {
        policy: veriq_desktop_contract::Retention,
    },
    Report {
        request: Box<veriq_desktop_contract::Read>,
    },
    Recover,
    Pause,
    Resume,
    Cancel {
        slot: u8,
        generation: u64,
        attempt: String,
        state: Cancellable,
    },
    Configure {
        settings: Settings,
    },
}

impl Command {
    fn valid(&self) -> bool {
        match self {
            Self::Prune { policy } => policy.valid(),
            Self::Configure { settings: s } => {
                (1..=8).contains(&s.limit)
                    && (1..=8).contains(&s.transfers)
                    && (128..=1048576).contains(&s.memory)
                    && (128..=1048576).contains(&s.disk)
            }
            Self::Cancel {
                attempt,
                slot,
                generation,
                ..
            } => Uuid::parse_str(attempt).is_ok() && (1..=8).contains(slot) && *generation > 0,
            _ => true,
        }
    }
}

type Result<T> = std::result::Result<T, &'static str>;

#[cfg(unix)]
type Socket = tokio::net::UnixStream;
#[cfg(windows)]
type Socket = tokio::net::windows::named_pipe::NamedPipeClient;

// Host serializes IPC requests. Retain one status connection for its active
// profile. Check the private nonce again before every exchange.
struct Idle {
    root: std::path::PathBuf,
    scope: Scope,
    nonce: String,
    since: std::time::Instant,
    socket: tokio::io::BufReader<Socket>,
}
#[derive(Default)]
pub struct Pool(std::sync::Mutex<Option<Idle>>);
impl Pool {
    pub fn clear(&self) {
        if let Ok(mut idle) = self.0.lock() {
            *idle = None;
        }
    }
}
pub(super) fn read_nonce(root: &Path) -> Result<String> {
    let secret = root.join("nonce");
    #[cfg(unix)]
    {
        use rustix::process::geteuid;
        use std::os::unix::fs::MetadataExt;
        let uid = geteuid().as_raw();
        for (path, dir) in [(root, true), (secret.as_path(), false)] {
            let metadata = path.symlink_metadata().map_err(|_| "AGENT_OFFLINE")?;
            if !path.is_absolute()
                || metadata.uid() != uid
                || metadata.mode() & 0o077 != 0
                || (dir && !metadata.is_dir())
                || (!dir && (!metadata.is_file() || metadata.nlink() != 1 || metadata.len() > 128))
            {
                return Err("AGENT_PROFILE_DENIED");
            }
        }
    }
    #[cfg(windows)]
    {
        veriq_platform_native::private_path(root, true).map_err(|_| "AGENT_PROFILE_DENIED")?;
        veriq_platform_native::private_path(&secret, false).map_err(|_| "AGENT_PROFILE_DENIED")?;
        if secret.metadata().map_err(|_| "AGENT_OFFLINE")?.len() > 128 {
            return Err("AGENT_PROFILE_DENIED");
        }
    }
    let nonce = std::fs::read_to_string(&secret).map_err(|_| "AGENT_OFFLINE")?;
    Uuid::parse_str(nonce.trim()).map_err(|_| "AGENT_PROFILE_DENIED")?;
    Ok(nonce)
}
async fn connect(root: &Path, expected: &str) -> Result<tokio::io::BufReader<Socket>> {
    #[cfg(windows)]
    let socket = {
        let (socket, nonce) =
            veriq_platform_native::ipc_connect(root).map_err(|_| "AGENT_OFFLINE")?;
        if nonce != expected {
            return Err("AGENT_PROFILE_DENIED");
        }
        socket
    };
    #[cfg(unix)]
    let socket = {
        let socket = Socket::connect(root.join("agent.sock"))
            .await
            .map_err(|_| "AGENT_OFFLINE")?;
        if socket.peer_cred().map_err(|_| "AGENT_OFFLINE")?.uid()
            != rustix::process::geteuid().as_raw()
            || read_nonce(root)? != expected
        {
            return Err("AGENT_PROFILE_DENIED");
        }
        socket
    };
    Ok(tokio::io::BufReader::new(socket))
}
async fn roundtrip(socket: &mut tokio::io::BufReader<Socket>, line: &[u8]) -> Result<Value> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
    socket
        .get_mut()
        .write_all(line)
        .await
        .map_err(|_| "AGENT_OFFLINE")?;
    let mut bytes = Vec::new();
    socket
        .take(agent_reply::MAX_FRAME as u64)
        .read_until(b'\n', &mut bytes)
        .await
        .map_err(|_| "AGENT_OFFLINE")?;
    if bytes.is_empty() {
        return Err("AGENT_OFFLINE");
    }
    if bytes.last() != Some(&b'\n') || !socket.buffer().is_empty() {
        return Err("AGENT_INVALID");
    }
    agent_reply::frame(&bytes).map_err(|error| error.code())
}
// This command is intentionally absent from the renderer-facing Command enum.
// A successful IPC reply alone does not establish that the profile is idle.
pub async fn stop(root: &Path, scope: &Scope, expected: &str) -> Result<()> {
    shutdown(root, scope, expected, false).await.map(|_| ())
}

// A pause may overtake an empty claim reply. Wait only for the pending
// reservation to settle. Never replay the backup or shutdown request.
pub async fn drained_maintenance(
    root: &Path,
    scope: &Scope,
    expected: &str,
) -> Result<(std::fs::File, Uuid)> {
    let pool = Pool::default();
    for _ in 0..20 {
        let state = send_bound(&pool, root, scope, Command::Status, Some(expected)).await?;
        if state["paused"] != true || state["readOnly"] == true {
            return Err("AGENT_BUSY");
        }
        let slots = state["slots"].as_array().ok_or("AGENT_INVALID")?;
        if slots.iter().any(|slot| slot.get("attempt").is_some()) {
            return Err("AGENT_BUSY");
        }
        if !slots.iter().any(|slot| slot["state"] == "preparing") {
            pool.clear();
            return maintenance(root, scope, expected).await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    Err("AGENT_BUSY")
}

async fn maintenance(root: &Path, scope: &Scope, expected: &str) -> Result<(std::fs::File, Uuid)> {
    let (lock, backup) = shutdown(root, scope, expected, true).await?;
    Ok((lock, backup.ok_or("AGENT_STOP_UNCONFIRMED")?))
}

pub(super) fn owner_file(root: &Path) -> Result<std::fs::File> {
    #[cfg(unix)]
    let lock = std::fs::File::open(root).map_err(|_| "AGENT_PROFILE_DENIED")?;
    #[cfg(windows)]
    let lock = {
        let path = root.join("owner.lock");
        veriq_platform_native::private_path(&path, false).map_err(|_| "AGENT_PROFILE_DENIED")?;
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .map_err(|_| "AGENT_PROFILE_DENIED")?
    };
    Ok(lock)
}

async fn shutdown(
    root: &Path,
    scope: &Scope,
    expected: &str,
    maintenance: bool,
) -> Result<(std::fs::File, Option<Uuid>)> {
    const FAILED: &str = "AGENT_STOP_UNCONFIRMED";
    let (op, limit) = if maintenance {
        ("maintenance", 125)
    } else {
        ("stop", 20)
    };
    tokio::time::timeout(std::time::Duration::from_secs(limit), async {
        let mut socket = connect(root, expected).await?;
        let id = Uuid::new_v4().to_string();
        let mut line = serde_json::to_vec(&json!({"v":1,"id":id,"op":op,"nonce":expected.trim(),
            "user":scope.user,"device":scope.device,"workspace":scope.workspace}))
        .map_err(|_| FAILED)?;
        line.push(b'\n');
        if line.len() > agent_reply::MAX_FRAME {
            return Err(FAILED);
        }
        let reply = roundtrip(&mut socket, &line).await.map_err(|_| FAILED)?;
        let data = verified_data(reply, &id, scope).map_err(|_| FAILED)?;
        if data["stopped"] != true {
            return Err(FAILED);
        }
        let backup = if maintenance {
            Some(
                data["backupId"]
                    .as_str()
                    .and_then(|s| Uuid::parse_str(s).ok())
                    .filter(|id| !id.is_nil())
                    .ok_or(FAILED)?,
            )
        } else {
            None
        };
        drop(socket);
        let lock = owner_file(root)?;
        loop {
            if read_nonce(root)? != expected {
                return Err(FAILED);
            }
            match lock.try_lock() {
                Ok(()) => {
                    return if read_nonce(root)? == expected {
                        Ok((lock, backup))
                    } else {
                        Err(FAILED)
                    };
                }
                Err(std::fs::TryLockError::WouldBlock) => {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await
                }
                Err(_) => return Err(FAILED),
            }
        }
    })
    .await
    .map_err(|_| FAILED)?
}

async fn exchange(
    pool: &Pool,
    root: &Path,
    scope: &Scope,
    id: &str,
    mut payload: Value,
    expected: Option<&str>,
    sending: &mut bool,
) -> Result<Value> {
    let status = payload["op"] == "status";
    let nonce = read_nonce(root)?;
    if expected.is_some_and(|value| value != nonce) {
        return Err("AGENT_SCOPE_DENIED");
    }
    payload["nonce"] = json!(nonce.trim());
    if status {
        payload["keepAlive"] = json!(true);
    }
    let mut line = serde_json::to_vec(&payload).map_err(|_| "AGENT_INVALID")?;
    line.push(b'\n');
    if line.len() > agent_reply::MAX_FRAME {
        return Err("AGENT_INVALID");
    }
    let idle = if status {
        pool.0
            .lock()
            .map_err(|_| "AGENT_OFFLINE")?
            .take()
            .filter(|v| {
                v.root == root
                    && v.scope == *scope
                    && v.nonce == nonce
                    && v.since.elapsed() < std::time::Duration::from_secs(10)
            })
    } else {
        None
    };
    let (mut socket, reused) = match idle {
        Some(idle) => (idle.socket, true),
        None => (connect(root, &nonce).await?, false),
    };
    *sending = true;
    let reply = match roundtrip(&mut socket, &line).await {
        Err("AGENT_OFFLINE") if reused => {
            // Retry only an idempotent read, never a cancellation or mutation.
            socket = connect(root, &nonce).await?;
            roundtrip(&mut socket, &line).await?
        }
        Err("AGENT_OFFLINE") if !status && payload["op"] != "report" => {
            return Err("AGENT_RESULT_UNKNOWN");
        }
        result => result?,
    };
    let keep = status && reply["keepAlive"] == true;
    let data = match payload["op"].as_str() {
        Some("report") => field(reply, id, scope, "report")?,
        Some("prune") => field(reply, id, scope, "outcome")?,
        Some("runpackage" | "cancelpackage" | "cancelstartup" | "uploadpackage") => {
            field(reply, id, scope, "execution")?
        }
        _ => verify(reply, id, scope)?,
    };
    if keep {
        *pool.0.lock().map_err(|_| "AGENT_OFFLINE")? = Some(Idle {
            root: root.into(),
            scope: scope.clone(),
            nonce,
            since: std::time::Instant::now(),
            socket,
        });
    }
    Ok(data)
}

fn verified_data(reply: Value, id: &str, scope: &Scope) -> Result<Value> {
    agent_reply::decode(reply, id, &scope.user, &scope.workspace, &scope.device)
        .map_err(|error| error.code())
}

fn field(reply: Value, id: &str, scope: &Scope, name: &str) -> Result<Value> {
    let mut data = verified_data(reply, id, scope)?;
    if !data[name].is_object() {
        return Err("AGENT_INVALID");
    }
    Ok(data[name].take())
}

fn verify(reply: Value, id: &str, scope: &Scope) -> Result<Value> {
    let data = verified_data(reply, id, scope)?;
    if !data["slots"].is_array() || !data["settings"].is_object() {
        return Err("AGENT_INVALID");
    }
    Ok(data)
}

// These commands can only be constructed by the separately authorized catalog path.
#[derive(Serialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub(super) enum Execution {
    RunPackage { target: String, digest: String },
    CancelPackage { target: String },
    CancelStartup { target: String },
    UploadPackage { target: String },
}

pub(super) async fn execute(host: &crate::Host, operation: &Execution) -> Result<Value> {
    let id = Uuid::new_v4().to_string();
    let mut payload = json!(host.binding);
    payload
        .as_object_mut()
        .ok_or("AGENT_INVALID")?
        .extend(json!(operation).as_object().ok_or("AGENT_INVALID")?.clone());
    payload["id"] = json!(id);
    payload["v"] = json!(1);
    let mut sending = false;
    tokio::time::timeout(
        std::time::Duration::from_secs(4),
        exchange(
            &host.agent_pool,
            host.runtime(),
            &host.binding,
            &id,
            payload,
            None,
            &mut sending,
        ),
    )
    .await
    .map_err(|_| {
        if sending {
            "AGENT_RESULT_UNKNOWN"
        } else {
            "AGENT_OFFLINE"
        }
    })?
}

pub async fn send(pool: &Pool, root: &Path, scope: &Scope, command: Command) -> Result<Value> {
    send_bound(pool, root, scope, command, None).await
}
pub(super) async fn send_bound(
    pool: &Pool,
    root: &Path,
    scope: &Scope,
    command: Command,
    expected: Option<&str>,
) -> Result<Value> {
    if let Command::Report { request } = &command
        && !request.valid(&scope.workspace)
    {
        return Err("AGENT_SCOPE_DENIED");
    }
    if !command.valid() {
        return Err("AGENT_INVALID");
    }
    let id = Uuid::new_v4().to_string();
    let read_only = matches!(command, Command::Status | Command::Report { .. });
    let wait = if matches!(command, Command::Prune { .. }) {
        65
    } else {
        4
    };
    let mut payload = json!(scope);
    let fields = payload.as_object_mut().ok_or("AGENT_INVALID")?;
    fields.extend(json!(command).as_object().ok_or("AGENT_INVALID")?.clone());
    payload["id"] = json!(id);
    payload["v"] = json!(1);
    let mut sending = false;
    tokio::time::timeout(
        std::time::Duration::from_secs(wait),
        exchange(pool, root, scope, &id, payload, expected, &mut sending),
    )
    .await
    .map_err(|_| {
        if !sending {
            "AGENT_OFFLINE"
        } else if read_only {
            "AGENT_BUSY"
        } else {
            "AGENT_RESULT_UNKNOWN"
        }
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_extra_fields_unbounded_settings_and_stale_targets() {
        let parse = |value| serde_json::from_value::<Command>(value);
        let mut request = json!({
            "op": "prune",
            "policy": {
                "batchSize": 1,
                "metadataDays": 90,
                "bundleDays": 14,
                "rawSuccessDays": 14,
                "rawFailureDays": 30
            }
        });
        assert!(parse(request.clone()).unwrap().valid());
        request["policy"]["batchSize"] = json!(101);
        assert!(!parse(request.clone()).unwrap().valid());
        request["policy"]["confirmed"] = json!(true);
        assert!(parse(request).is_err());
        assert!(parse(json!({"op":"exec"})).is_err());
        assert!(parse(json!({"op":"maintenance"})).is_err());
        assert!(
            parse(json!({"op":"cancel","slot":1,"state":"idle","generation":1,"attempt":"x"}))
                .is_err()
        );
        assert!(
            parse(
                json!({"op":"configure","settings":{"limit":9,"transfers":1,"memoryMiB":128,
            "diskMiB":128,"revision":0,"dynamic":true}})
            )
            .is_ok_and(|value| !value.valid())
        );
        assert!(
            parse(json!({
                "op": "cancel",
                "slot": 1,
                "state": "running",
                "generation": 1,
                "attempt": "x",
                "path": "x"
            }))
            .is_err()
        );
    }

    #[test]
    fn receipts_cannot_cross_requests_or_workspaces() {
        let scope = Scope {
            user: "alice".into(),
            workspace: "one".into(),
            device: "desk".into(),
        };
        let mut receipt = json!({"v":1,"ok":true,"id":"first","data":{"user":"alice","workspace":"one",
            "device":"desk","slots":[],"settings":{}}});
        assert!(verify(receipt.clone(), "first", &scope).is_ok());
        assert!(verify(receipt.clone(), "second", &scope).is_err());
        receipt["data"]["workspace"] = json!("two");
        assert_eq!(
            verify(receipt.clone(), "first", &scope),
            Err("AGENT_SCOPE_DENIED")
        );
        for name in ["report", "outcome", "execution"] {
            assert_eq!(
                field(receipt.clone(), "first", &scope, name),
                Err("AGENT_SCOPE_DENIED")
            );
            for (code, expected) in [
                ("BUSY", "AGENT_BUSY"),
                ("REJECTED", "AGENT_REJECTED"),
                ("RESULT_UNKNOWN", "AGENT_RESULT_UNKNOWN"),
            ] {
                let mut error = json!({"v":1,"ok":false,"id":"first","error":code});
                assert_eq!(verify(error.clone(), "first", &scope), Err(expected));
                assert_eq!(field(error.clone(), "first", &scope, name), Err(expected));
                error["v"] = json!(2);
                assert_eq!(field(error, "first", &scope, name), Err("AGENT_INVALID"));
            }
        }
    }
}

#[cfg(all(test, unix))]
mod socket_tests {
    use super::*;
    use std::{
        fs,
        os::unix::fs::{DirBuilderExt, PermissionsExt},
    };
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::UnixListener,
    };

    #[tokio::test(flavor = "current_thread")]
    async fn maintenance_requires_backup_receipt_and_exclusive_profile() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::set_permissions(root, fs::Permissions::from_mode(0o700)).unwrap();
        let nonce = Uuid::new_v4().to_string();
        fs::write(root.join("nonce"), &nonce).unwrap();
        fs::set_permissions(root.join("nonce"), fs::Permissions::from_mode(0o600)).unwrap();
        let scope = Scope {
            user: "alice".into(),
            workspace: "ws".into(),
            device: "device".into(),
        };
        let listener = UnixListener::bind(root.join("agent.sock")).unwrap();
        let backup = Uuid::new_v4();
        let server = tokio::spawn(async move {
            for candidate in [None, Some(backup)] {
                let (socket, _) = listener.accept().await.unwrap();
                let mut socket = BufReader::new(socket);
                let mut line = String::new();
                socket.read_line(&mut line).await.unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["op"], "maintenance");
                let receipt = json!({
                    "v": 1,
                    "ok": true,
                    "id": request["id"],
                    "data": {
                        "user": "alice",
                        "workspace": "ws",
                        "device": "device",
                        "stopped": true,
                        "backupId": candidate
                    }
                });
                socket
                    .get_mut()
                    .write_all(format!("{receipt}\n").as_bytes())
                    .await
                    .unwrap();
            }
        });
        assert!(maintenance(root, &scope, &nonce).await.is_err());
        let (guard, id) = maintenance(root, &scope, &nonce).await.unwrap();
        assert_eq!(id, backup);
        let next = fs::File::open(root).unwrap();
        assert!(matches!(next.try_lock(), Err(fs::TryLockError::WouldBlock)));
        drop(guard);
        next.try_lock().unwrap();
        server.await.unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn credential_stays_on_the_private_socket_and_cancel_keeps_scope() {
        let root = std::env::temp_dir().join(Uuid::new_v4().simple().to_string());
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        let nonce = Uuid::new_v4().to_string();
        fs::write(root.join("nonce"), &nonce).unwrap();
        fs::set_permissions(root.join("nonce"), fs::Permissions::from_mode(0o600)).unwrap();
        let scope = Scope {
            user: "alice".into(),
            workspace: "ws".into(),
            device: "device".into(),
        };
        let listener = UnixListener::bind(root.join("agent.sock")).unwrap();
        let attempt = Uuid::new_v4().to_string();
        let expected = attempt.clone();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut line = String::new();
            socket.read_line(&mut line).await.unwrap();
            let body: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(
                body,
                json!({"id":body["id"],"nonce":nonce,"v":1,"user":"alice","workspace":"ws",
                "device":"device","op":"cancel","slot":2,"attempt":expected,"generation":17,"state":"running"})
            );
            let response = json!({"v":1,"id":body["id"],"ok":true,"data":{"user":"alice","workspace":"ws",
                "device":"device","slots":[],"settings":{}}});
            socket
                .get_mut()
                .write_all(format!("{response}\n").as_bytes())
                .await
                .unwrap();
        });
        let pool = Pool::default();
        let receipt = send(
            &pool,
            &root,
            &scope,
            Command::Cancel {
                attempt,
                generation: 17,
                slot: 2,
                state: Cancellable::Running,
            },
        )
        .await
        .unwrap();
        server.await.unwrap();
        assert!(receipt.get("nonce").is_none());
        fs::set_permissions(root.join("nonce"), fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            send(&pool, &root, &scope, Command::Status).await,
            Err("AGENT_PROFILE_DENIED")
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn status_pool_reuses_one_connection_then_discards_retired_and_rotated_sessions() {
        use std::time::Duration;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::set_permissions(root, fs::Permissions::from_mode(0o700)).unwrap();
        let nonce = root.join("nonce");
        let old = Uuid::new_v4().to_string();
        let new = Uuid::new_v4().to_string();
        fs::write(&nonce, &old).unwrap();
        fs::set_permissions(&nonce, fs::Permissions::from_mode(0o600)).unwrap();
        let scope = Scope {
            user: "u".into(),
            workspace: "w".into(),
            device: "d".into(),
        };
        let pool = Pool::default();
        let listener = UnixListener::bind(root.join("agent.sock")).unwrap();
        let rotated = new.clone();
        let server = tokio::spawn(async move {
            for (connection, expected, count) in [(1, &old, 2), (2, &old, 1), (3, &rotated, 1)] {
                let (socket, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(socket);
                for _ in 0..count {
                    let mut line = String::new();
                    reader.read_line(&mut line).await.unwrap();
                    let request: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(request["nonce"], expected.as_str());
                    assert_eq!(request["op"], "status");
                    assert_eq!(request["keepAlive"], true);
                    let reply = json!({"v":1,"id":request["id"],"ok":true,"keepAlive":true,
                        "data": {
                            "user": "u",
                            "device": "d",
                            "workspace": "w",
                            "settings": {},
                            "slots": [],
                            "connection": connection
                        }
                    });
                    reader
                        .get_mut()
                        .write_all(format!("{reply}\n").as_bytes())
                        .await
                        .unwrap();
                }
                if connection == 2 {
                    let mut line = String::new();
                    assert_eq!(reader.read_line(&mut line).await.unwrap(), 0);
                }
            }
        });
        for number in [1, 1, 2, 3] {
            if number == 3 {
                fs::write(&nonce, &new).unwrap();
            }
            let result = send(&pool, root, &scope, Command::Status).await.unwrap();
            assert_eq!(result["connection"], number);
        }
        pool.clear();
        tokio::time::timeout(Duration::from_secs(1), server)
            .await
            .unwrap()
            .unwrap();
    }
}
