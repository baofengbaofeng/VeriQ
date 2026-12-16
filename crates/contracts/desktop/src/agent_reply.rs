//! Reply correlation and scope checks shared by the CLI and the native desktop.
//! Selection of permitted operations and validation of their payloads stay in each client.
use serde_json::Value;

pub const MAX_FRAME: usize = 65_536;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    Busy,
    Rejected,
    Unknown,
    Invalid,
    Scope,
}

impl Failure {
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

pub fn frame(bytes: &[u8]) -> Result<Value, Failure> {
    if bytes.len() > MAX_FRAME
        || bytes.last() != Some(&b'\n')
        || bytes[..bytes.len() - 1].contains(&b'\n')
    {
        return Err(Failure::Invalid);
    }
    serde_json::from_slice(bytes).map_err(|_| Failure::Invalid)
}

pub fn decode(
    mut reply: Value,
    id: &str,
    user: &str,
    workspace: &str,
    device: &str,
) -> Result<Value, Failure> {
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
