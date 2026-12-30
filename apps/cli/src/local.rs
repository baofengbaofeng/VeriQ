//! Connect to the existing profile's device service for one local operation. The client never starts
//! another intake loop. Mutations with uncertain delivery require a status check before the operator
//! decides whether to retry.
use super::*;
use veriq_desktop_contract::agent_reply::{self, Failure, MAX_FRAME};

/// Bind a request to the configured user, workspace and device, then correlate the reply before
/// displaying or exporting any state. Connection setup and the subsequent exchange have separate timeout
/// semantics.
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
        // A timeout while connecting precedes transmission. This failure can be distinguished from
        // losing contact after a mutation may already have reached the Agent.
        let socket = tokio::time::timeout(
            Duration::from_secs(4),
            UnixStream::connect(dir.join("agent.sock")),
        )
        .await
        .context("Agent connection timed out before sending")??;
        // Verify the connected peer before sending the profile nonce. Ownership of the containing
        // directory alone cannot establish which user is serving an existing socket.
        ensure!(socket.peer_cred()?.uid() == uid, "Invalid peer");
        use rustix::fs::OFlags;
        use std::{io::Read, os::unix::fs::OpenOptionsExt};
        // Inspect the opened nonce file and bound the read independently of its metadata. Reject
        // aliases and overly permissive files before constructing the local request.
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
    // A diagnostics export reads the same device snapshot as status and writes only to the caller's
    // chosen local destination. Its output path never enters the Agent protocol.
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
        // Pass the observed slot generation and state together with the attempt. The Agent can reject a
        // cancellation if another attempt has since occupied that slot.
        Local::Cancel {
            attempt,
            slot,
            generation,
            state,
        } => {
            json!({"op":"cancel","attempt":attempt,"slot":slot,"generation":generation,"state":state})
        }
    };
    // Choose correlation and identity fields after constructing the operation body. A settings file can
    // supply configuration values but cannot replace these envelope fields.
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
        // A write error can follow partial transmission. Preserve an uncertain outcome for every
        // mutation, including pause and resume, instead of inferring that a disconnected Agent changed
        // nothing.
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
        // This exchange expects a single frame. Extra data already buffered after its delimiter cannot
        // be assigned to another outstanding request and invalidates the response.
        if !reader.buffer().is_empty() {
            return Err(Failure::Invalid);
        }
        let reply = agent_reply::frame(&bytes)?;
        let field = |name: &str| data[name].as_str().ok_or(Failure::Invalid);
        // Require all identity fields from the request along with the correlation ID. A syntactically
        // valid status from a different device must not enter diagnostics or become a mutation receipt.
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
    // Bound writing and reading together. A timed-out status can be retried, while a timed-out command
    // may already have changed device state.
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
    // Project a minimal support record locally. Return only the format version and byte count on stdout
    // so the contents remain in the explicitly requested private file.
    if let Some(path) = export {
        let bytes = serde_json::to_vec(&diagnostics::snapshot(&snapshot))?;
        write_private(&path, &bytes)?;
        return Ok(json!({"schema":1,"bytes":bytes.len()}));
    }
    Ok(snapshot)
}

/// Choose guidance based on both protocol classification and side effects. A rejected mutation may have
/// failed after partial processing, so direct the operator to inspect current state first.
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
