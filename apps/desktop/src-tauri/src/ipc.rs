use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;
use uuid::Uuid;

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

async fn exchange(root: &Path, mut payload: Value) -> Result<Value> {
    #[cfg(unix)]
    use rustix::process::geteuid;
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    #[cfg(unix)]
    use tokio::net::UnixStream;

    #[cfg(windows)]
    let (mut socket, nonce) =
        veriq_platform_native::ipc_connect(root).map_err(|_| "AGENT_OFFLINE")?;
    #[cfg(unix)]
    let (mut socket, nonce) = {
        let secret = root.join("nonce");
        let uid = geteuid().as_raw();
        for (path, dir) in [(root, true), (secret.as_path(), false)] {
            let metadata = path.symlink_metadata().map_err(|_| "AGENT_OFFLINE")?;
            if !path.is_absolute()
                || metadata.uid() != uid
                || metadata.mode() & 0o077 != 0
                || (dir && !metadata.is_dir())
                || (!dir && (!metadata.is_file() || metadata.len() > 128))
            {
                return Err("AGENT_PROFILE_DENIED");
            }
        }
        let nonce = std::fs::read_to_string(secret).map_err(|_| "AGENT_OFFLINE")?;
        Uuid::parse_str(nonce.trim()).map_err(|_| "AGENT_PROFILE_DENIED")?;
        let socket = UnixStream::connect(root.join("agent.sock"))
            .await
            .map_err(|_| "AGENT_OFFLINE")?;
        if socket.peer_cred().map_err(|_| "AGENT_OFFLINE")?.uid() != uid {
            return Err("AGENT_PROFILE_DENIED");
        }
        (socket, nonce)
    };
    payload["nonce"] = json!(nonce.trim());
    let mut line = serde_json::to_vec(&payload).map_err(|_| "AGENT_INVALID")?;
    line.push(b'\n');
    if line.len() > 65536 {
        return Err("AGENT_INVALID");
    }
    socket.write_all(&line).await.map_err(|_| "AGENT_OFFLINE")?;
    line.clear();
    BufReader::new(socket.take(65536))
        .read_until(b'\n', &mut line)
        .await
        .map_err(|_| "AGENT_OFFLINE")?;
    if line.last() != Some(&b'\n') {
        return Err("AGENT_INVALID");
    }
    serde_json::from_slice(&line).map_err(|_| "AGENT_INVALID")
}

fn verify(mut reply: Value, id: &str, scope: &Scope) -> Result<Value> {
    if reply["v"] != 1 || reply["id"] != id {
        return Err("AGENT_INVALID");
    }
    if reply["ok"] != true {
        return Err("AGENT_REJECTED");
    }
    let data = reply["data"].take();
    if data["user"] != scope.user
        || data["workspace"] != scope.workspace
        || data["device"] != scope.device
        || !data["slots"].is_array()
        || !data["settings"].is_object()
    {
        return Err("AGENT_SCOPE_DENIED");
    }
    Ok(data)
}

pub async fn send(root: &Path, scope: &Scope, command: Command) -> Result<Value> {
    if !command.valid() {
        return Err("AGENT_INVALID");
    }
    let id = Uuid::new_v4().to_string();
    let mut payload = json!(scope);
    let fields = payload.as_object_mut().ok_or("AGENT_INVALID")?;
    fields.extend(json!(command).as_object().ok_or("AGENT_INVALID")?.clone());
    payload["id"] = json!(id);
    payload["v"] = json!(1);
    let response = tokio::time::timeout(std::time::Duration::from_secs(3), exchange(root, payload))
        .await
        .map_err(|_| "AGENT_OFFLINE")??;
    verify(response, &id, scope)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_extra_fields_unbounded_settings_and_stale_targets() {
        let parse = |value| serde_json::from_value::<Command>(value);
        assert!(parse(json!({"op":"exec"})).is_err());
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
        assert!(parse(json!({"op":"cancel","slot":1,"state":"running","generation":1,"attempt":"x","path":"x"})).is_err());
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
        assert!(verify(receipt, "first", &scope).is_err());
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
        let receipt = send(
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
            send(&root, &scope, Command::Status).await,
            Err("AGENT_PROFILE_DENIED")
        );
        fs::remove_dir_all(root).unwrap();
    }
}
