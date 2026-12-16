use super::*;
use veriq_desktop_contract::agent_reply::{self, Failure, MAX_FRAME};

pub(super) async fn execute(op: Local) -> Result<Value> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    #[cfg(unix)]
    use tokio::net::UnixStream;
    let dir = PathBuf::from(env::var("VERIQ_PROFILE")?);
    #[cfg(windows)]
    let (mut socket, nonce) = veriq_platform_native::ipc_connect(&dir)?;
    #[cfg(unix)]
    let (mut socket, nonce) = {
        let uid = rustix::process::geteuid().as_raw();
        let m = dir.symlink_metadata()?;
        ensure!(
            m.is_dir() && m.uid() == uid && m.mode() & 0o077 == 0,
            "Insecure profile"
        );
        let socket = tokio::time::timeout(
            Duration::from_secs(4),
            UnixStream::connect(dir.join("agent.sock")),
        )
        .await
        .context("Agent connection timed out before sending")??;
        ensure!(socket.peer_cred()?.uid() == uid, "Invalid peer");
        use rustix::fs::OFlags;
        use std::{io::Read, os::unix::fs::OpenOptionsExt};
        let file = std::fs::File::options()
            .read(true)
            .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
            .open(dir.join("nonce"))?;
        let meta = file.metadata()?;
        ensure!(
            meta.is_file()
                && meta.nlink() == 1
                && meta.uid() == uid
                && meta.mode() & 0o077 == 0
                && meta.len() <= 128,
            "Insecure nonce"
        );
        let mut nonce = String::new();
        file.take(129).read_to_string(&mut nonce)?;
        ensure!(
            nonce.len() <= 128 && Uuid::parse_str(nonce.trim()).is_ok(),
            "Invalid Agent nonce"
        );
        (socket, nonce)
    };
    let mutation = !matches!(op, Local::Status | Local::Diagnostics { .. });
    let mut export = None;
    let mut data = match op {
        Local::Diagnostics { output } => {
            export = Some(output);
            json!({"op":"status"})
        }
        Local::Status => json!({"op":"status"}),
        Local::Pause => json!({"op":"pause"}),
        Local::Resume => json!({"op":"resume"}),
        Local::Configure { settings } => json!({"op":"configure","settings":input(settings)?}),
        Local::Cancel {
            attempt,
            slot,
            generation,
            state,
        } => {
            json!({"op":"cancel","attempt":attempt,"slot":slot,"generation":generation,"state":state})
        }
    };
    let id = Uuid::new_v4();
    data["nonce"] = json!(nonce.trim());
    data["id"] = json!(id);
    data["v"] = json!(1);
    data["user"] = json!(env::var("VERIQ_USER").unwrap_or_else(|_| "local".into()));
    data["workspace"] = json!(workspace()?);
    data["device"] = json!(env::var("VERIQ_DEVICE")?);
    let wire = format!("{data}\n");
    ensure!(wire.len() <= MAX_FRAME, "Oversize IPC frame");
    let exchange = async {
        let disconnected = if mutation {
            Failure::Unknown
        } else {
            Failure::Invalid
        };
        socket
            .write_all(wire.as_bytes())
            .await
            .map_err(|_| disconnected)?;
        let mut bytes = Vec::new();
        let mut reader = BufReader::new(socket);
        (&mut reader)
            .take(MAX_FRAME as u64)
            .read_until(b'\n', &mut bytes)
            .await
            .map_err(|_| disconnected)?;
        if bytes.is_empty() {
            return Err(disconnected);
        }
        if !reader.buffer().is_empty() {
            return Err(Failure::Invalid);
        }
        let reply = agent_reply::frame(&bytes)?;
        let field = |name: &str| data[name].as_str().ok_or(Failure::Invalid);
        let snapshot = agent_reply::decode(
            reply,
            &id.to_string(),
            field("user")?,
            field("workspace")?,
            field("device")?,
        )?;
        if !snapshot["slots"].is_array() || !snapshot["settings"].is_object() {
            return Err(Failure::Invalid);
        }
        Ok(snapshot)
    };
    // The Agent allows three seconds for every local operation exposed by this CLI.
    let deadline = Duration::from_secs(4);
    let on_timeout = if mutation {
        Failure::Unknown
    } else {
        Failure::Busy
    };
    let snapshot = tokio::time::timeout(deadline, exchange)
        .await
        .unwrap_or(Err(on_timeout))
        .map_err(|failure| receipt_error(failure, mutation))?;
    if let Some(path) = export {
        let bytes = serde_json::to_vec(&diagnostics::snapshot(&snapshot))?;
        write_private(&path, &bytes)?;
        return Ok(json!({"schema":1,"bytes":bytes.len()}));
    }
    Ok(snapshot)
}

fn receipt_error(failure: Failure, mutation: bool) -> anyhow::Error {
    let guidance = match (failure, mutation) {
        (Failure::Busy, _) => "Agent busy. Wait and refresh status.",
        (Failure::Rejected, true) => {
            "Processing failed. Changes may already have taken effect. Check status before resubmitting."
        }
        (_, true) => "Cannot confirm the operation result. Check status before resubmitting.",
        _ => "Cannot confirm the requested state. Check the Agent and refresh.",
    };
    anyhow::anyhow!("{}: {guidance}", failure.code())
}
