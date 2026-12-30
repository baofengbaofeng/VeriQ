//! Reply correlation and scope checks shared by the CLI and the native desktop.
//! Selection of permitted operations and validation of their payloads stay in each client.
use serde_json::Value;

/// Maximum encoded response length, including the final line feed. Apply this limit while reading as
/// well as when validating a complete buffer.
pub const MAX_FRAME: usize = 65_536;

/// Describe how far a caller can trust the result of a local operation. Preserve uncertainty across the
/// UI boundary so an interrupted mutation does not appear safe to repeat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    /// The device service reported contention for this correlated request.
    Busy,
    /// The service explicitly refused this operation under the supplied request ID.
    Rejected,
    /// Execution may have progressed without a definitive receipt. Reconcile the state before repeating
    /// a mutation.
    Unknown,
    /// The bytes or envelope do not establish a valid response for this request.
    Invalid,
    /// A success envelope identifies a different user, workspace or device. Discard its data before
    /// returning to the caller.
    Scope,
}

impl Failure {
    /// Map local failure classes to stable client codes without copying arbitrary error text from the
    /// peer into logs or renderer messages.
    pub fn code(self) -> &'static str {
        match self {
            Self::Busy => "AGENT_BUSY",
            Self::Rejected => "AGENT_REJECTED",
            Self::Unknown => "AGENT_RESULT_UNKNOWN",
            Self::Invalid => "AGENT_INVALID",
            Self::Scope => "AGENT_SCOPE_DENIED",
        }
    }
}

/// Decode exactly one newline-terminated JSON value. A complete JSON object without the framing byte
/// could be part of an interrupted write. Concatenated frames must be separated by the reader before
/// decoding.
/// The encoded newline inside a JSON string is distinct from the record terminator.
/// ```
/// use veriq_desktop_contract::agent_reply::{frame, Failure};
/// let line = b"{\"message\":\"first\\nsecond\"}\n";
/// assert_eq!(frame(line).unwrap()["message"], "first\nsecond");
/// assert_eq!(frame(&line[..line.len() - 1]), Err(Failure::Invalid));
/// assert_eq!(frame(&line.repeat(2)), Err(Failure::Invalid));
/// ```
pub fn frame(bytes: &[u8]) -> Result<Value, Failure> {
    if bytes.len() > MAX_FRAME
        || bytes.last() != Some(&b'\n')
        || bytes[..bytes.len() - 1].contains(&b'\n')
    {
        return Err(Failure::Invalid);
    }
    serde_json::from_slice(bytes).map_err(|_| Failure::Invalid)
}

/// Correlate a versioned reply with one outstanding request. Supply expected identities from the host's
/// current profile. On success, validate the operation-specific fields in the returned object before
/// acting on them.
/// A profile switch can invalidate an otherwise well-formed success reply. A correlated unknown
/// result also requires different handling from a mismatched identifier.
/// ```
/// use serde_json::json;
/// use veriq_desktop_contract::agent_reply::{decode, Failure};
/// let receive = |reply| decode(reply, "request-7", "operator", "east", "device-2");
/// let mut reply = json!({
///     "v": 1, "id": "request-7", "ok": true,
///     "data": {"user": "operator", "workspace": "east", "device": "device-2"}
/// });
/// assert_eq!(receive(reply.clone()).unwrap()["workspace"], "east");
/// reply["data"]["workspace"] = json!("west");
/// assert_eq!(receive(reply), Err(Failure::Scope));
/// let mut lost = json!({
///     "v": 1, "id": "request-7", "ok": false, "error": "RESULT_UNKNOWN"
/// });
/// assert_eq!(receive(lost.clone()), Err(Failure::Unknown));
/// lost["id"] = json!("request-6");
/// assert_eq!(receive(lost), Err(Failure::Invalid));
/// ```
pub fn decode(
    mut reply: Value,
    id: &str,
    user: &str,
    workspace: &str,
    device: &str,
) -> Result<Value, Failure> {
    // Validate the request ID before interpreting even a negative acknowledgement. A refusal from an
    // earlier operation tells us nothing about the outcome of the current one.
    if reply["v"] != 1
        || reply["id"] != id
        || reply.as_object().is_none_or(|obj| {
            obj.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "v" | "id" | "ok" | "error" | "data" | "keepAlive"
                )
            })
        })
    {
        return Err(Failure::Invalid);
    }
    // Failure envelopes cannot carry success data or influence connection reuse. Presence is
    // significant even if the corresponding JSON value is null.
    if reply["ok"] == false && reply.get("data").is_none() && reply.get("keepAlive").is_none() {
        return Err(match reply["error"].as_str() {
            Some("BUSY") => Failure::Busy,
            Some("REJECTED") => Failure::Rejected,
            Some("RESULT_UNKNOWN") => Failure::Unknown,
            _ => Failure::Invalid,
        });
    }
    if reply["ok"] != true
        || reply.get("error").is_some()
        || reply.get("keepAlive").is_some_and(|v| !v.is_boolean())
        || !reply["data"].is_object()
    {
        return Err(Failure::Invalid);
    }
    // Only a successful envelope is allowed to supply identity-bearing data. Compare all three
    // dimensions before transferring ownership of the payload to the client.
    let data = reply["data"].take();
    if data["user"] != user || data["workspace"] != workspace || data["device"] != device {
        return Err(Failure::Scope);
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_complete_correlated_receipts_can_report_business_results() {
        let read = |v| decode(v, "a", "user", "ws", "device");
        for (code, expected) in [
            ("BUSY", Failure::Busy),
            ("REJECTED", Failure::Rejected),
            ("RESULT_UNKNOWN", Failure::Unknown),
            ("other", Failure::Invalid),
        ] {
            // Corrupt the correlation field for every error variant. An otherwise recognized refusal
            // must lose its business meaning when it belongs to another call.
            let mut reply = json!({"v":1,"id":"a","ok":false,"error":code});
            assert_eq!(read(reply.clone()), Err(expected));
            reply["id"] = json!("b");
            assert_eq!(read(reply), Err(Failure::Invalid));
        }
        let mut success = json!({"v":1,"id":"a","ok":true,"data":{"user":"user","workspace":"ws","device":"device"}});
        assert!(read(success.clone()).is_ok());
        success["data"]["workspace"] = json!("other");
        assert_eq!(read(success.clone()), Err(Failure::Scope));
        success["v"] = json!(2);
        assert_eq!(read(success), Err(Failure::Invalid));
        assert_eq!(frame(b"{}"), Err(Failure::Invalid));
        assert_eq!(frame(b"{}\n{}\n"), Err(Failure::Invalid));
        assert!(frame(b"{}\n").is_ok());
        let mut large = vec![b' '; MAX_FRAME];
        large.extend(b"{}\n");
        assert_eq!(frame(&large), Err(Failure::Invalid));
    }
}
