//! A support snapshot is a positive projection, never a dump of the profile,
//! command arguments, logs, endpoint URLs, attempt titles or credential store.
use super::*;

/// Create a bounded support document from a correlated local status reply. Each field must match its
/// expected scalar type. Unexpected structured values become null rather than being serialized into the
/// export.
pub(super) fn snapshot(agent: &Value) -> Value {
    let mut output = json!({
        "schema":1,"cliVersion":env!("CARGO_PKG_VERSION"),"platform":env::consts::OS,"arch":env::consts::ARCH,
        "capturedUnixSeconds":std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs(),
        "online":agent["online"].as_bool(),"paused":agent["paused"].as_bool(),
        "capacity":{},"inventory":{},"slots":[]
    });
    // Copy resource quantities individually so a future Agent field describing a running case or a
    // credential cannot enter an older diagnostics format by default.
    for key in [
        "running",
        "quarantined",
        "available",
        "effective",
        "quota",
        "uploadBacklog",
        "memoryMiB",
        "diskMiB",
    ] {
        output["capacity"][key] = json!(agent[key].as_u64());
    }
    for key in [
        "nodeCompatible",
        "supervisorPresent",
        "headlessBinary",
        "headedBinary",
        "display",
    ] {
        output["inventory"][key] = json!(agent["inventory"][key].as_bool());
    }
    output["inventory"]["browserRevision"] = json!(agent["inventory"]["browserRevision"].as_u64());
    // Limit the report to the device's maximum slot count. Map each phase through a closed vocabulary
    // so a free-text status cannot smuggle an attempt title or local path into the file.
    for slot in agent["slots"].as_array().into_iter().flatten().take(8) {
        let state = slot["state"]
            .as_str()
            .filter(|s| {
                matches!(
                    *s,
                    "running"
                        | "preparing"
                        | "quarantined"
                        | "stopping"
                        | "reconciling"
                        | "draining"
                        | "idle"
                        | "settling"
                )
            })
            .unwrap_or("unknown");
        output["slots"].as_array_mut().unwrap().push(json!({
            "slot": slot["slot"].as_u64(),
            "state": state,
            "memoryMiB": slot["memoryMiB"].as_u64()
        }));
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unknown_fields_and_non_scalar_values_cannot_export_private_data() {
        let snapshot = snapshot(
            &json!({"user":"sensitive","inventory":{"nodeCompatible":true,"display":"sensitive"},
            "quarantined": 1,
                "running": {"sensitive":true},
                "slots": [{
                "state": "sensitive",
                "name": "sensitive",
                "attempt": "sensitive",
                "slot": 1
            },{"state":"quarantined","slot":2}]
            }),
        );
        assert!(!snapshot.to_string().contains("sensitive"));
        assert_eq!(snapshot["capacity"]["quarantined"], 1);
        assert_eq!(snapshot["slots"][0]["state"], "unknown");
        assert_eq!(snapshot["slots"][1]["state"], "quarantined");
    }
}
