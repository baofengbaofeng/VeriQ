use std::{path::Path, process::Command};

use serde::Deserialize;
use serde_json::Value;
use time::OffsetDateTime;
use veriq_telemetry::render_log;

#[derive(Deserialize)]
struct Case {
    name: String,
    level: String,
    #[serde(with = "veriq_clock")]
    timestamp: OffsetDateTime,
    location: String,
    #[serde(default)]
    tag: String,
    fields: Vec<(String, Value)>,
    line: String,
}

#[test]
fn matches_typescript_byte_for_byte() {
    let script = Path::new(env!("CARGO_MANIFEST_DIR"))
        .canonicalize()
        .unwrap()
        .join("../../../tests/contracts/logging/render.mjs");
    let output = Command::new("node")
        .arg(script)
        .output()
        .expect("Node 24 must be installed");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let cases: Vec<Case> = serde_json::from_slice(&output.stdout).unwrap();
    assert!(cases.len() >= 5);
    for case in cases {
        let ordered: Vec<_> = case
            .fields
            .iter()
            .map(|(k, v)| (k.as_str(), v.clone()))
            .collect();
        let line = render_log(
            &case.level,
            case.timestamp,
            &case.location,
            &case.tag,
            &ordered,
        );
        assert_eq!(line, case.line, "{}", case.name);
    }
}

#[test]
fn server_masks_api_key_credentials() {
    let line = render_log(
        "error",
        OffsetDateTime::now_utc(),
        "",
        "",
        &[("_msg", "ApiKey hidden".into())],
    );
    assert!(line.ends_with("||_msg=***"));
}
