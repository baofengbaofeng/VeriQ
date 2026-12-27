//! Check the server and Agent log format and severity filtering on stderr.
use std::{env, process::Command};

use regex::Regex;
use serde_json::Value;
use time::OffsetDateTime;
use tracing::{error, info, warn};
use veriq_telemetry::TraceContext;

fn emit() {
    veriq_telemetry::init();
    let parent = TraceContext::inbound(Some(&"A".repeat(32)), Some(&"B".repeat(16)), "req");
    let child = "c".repeat(16);
    parent.span().in_scope(|| {
        info!(target: "veriq", tag="_com_request_in", event="request.started",
            uri="health.live", method="GET", traceid="forged", spanid="forged", request_id="forged");
        error!(target: "veriq", tag="_com_http_failure", event="probe.failed", uri="runtime.resource",
            cspanid=child, proc_time=0.25, errno=503, errmsg="Bearer hidden");
        info!(target: "veriq", tag="_com_request_out", event="request.finished",
            uri="health.live", errno=200, proc_time=0.25);
    });
    info!(target: "veriq", event="background.started");
    warn!(target: "httpcore.wire", "private");
    let context = TraceContext::new();
    context.span().in_scope(|| {
        tracing::debug!(target: "veriq.runtime", source="agent", event="skip");
        info!(target: "veriq.runtime", event="agent.started", source="agent", deviceCode="hidden");
        info!(target: "veriq.runtime", tag="_com_http_success", cspanid=child,
            uri="runtime.resource", method="GET", proc_time=0.25);
        error!(target: "veriq.runtime", tag="_com_http_failure", cspanid=child,
            uri="runtime.resource", method="GET", proc_time=0.25, errno=429,
            errmsg="Control endpoint returned an error status");
        error!(target: "veriq.runtime", tag="_com_http_failure", cspanid=child,
            uri="runtime.resource", method="GET", proc_time=0.25, errno="REQUEST_ABORTED",
            errmsg="Control request failed before response");
    });
}

#[test]
fn protocol() {
    if env::var_os("VERIQ_TEST_LOG_CHILD").is_some() {
        emit();
        return;
    }
    let expected_records: Value = serde_json::from_str(include_str!(
        "../../../../tests/contracts/logging/expected.json"
    ))
    .unwrap();
    let prefix = Regex::new(
        r"^(\[[A-Z]+\])\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}\+0000)\]\[protocol.rs:[1-9]\d*\] ",
    )
    .unwrap();
    let runtime = Regex::new(r"\|\|traceid=([a-f0-9]{32})\|\|spanid=([a-f0-9]{16})").unwrap();
    for threshold in ["NOTICE", " WARNING "] {
        let result = Command::new(env::current_exe().unwrap())
            .args(["--exact", "protocol", "--nocapture"])
            .env("VERIQ_TEST_LOG_CHILD", "1")
            .env("LOG_LEVEL", threshold)
            .output()
            .unwrap();
        assert!(result.status.success(), "{result:?}");
        assert!(!String::from_utf8(result.stdout).unwrap().contains("||"));
        let stderr = String::from_utf8(result.stderr).unwrap();
        let expected: Vec<_> = ["server", "runtime"]
            .into_iter()
            .flat_map(|name| expected_records[name].as_array().unwrap())
            .map(|value| value.as_str().unwrap())
            .filter(|line| threshold == "NOTICE" || !line.starts_with("[NOTICE]"))
            .collect();
        let mut context = None;
        let lines: Vec<_> = stderr
            .lines()
            .map(|line| {
                let header = prefix.captures(line).unwrap_or_else(|| panic!("{line}"));
                OffsetDateTime::parse(
                    &header[2],
                    time::macros::format_description!(
                        "[year]-[month]-[day]T[hour]:[minute]:[second].\
                    [subsecond digits:3][offset_hour sign:mandatory][offset_minute]"
                    ),
                )
                .unwrap();
                let mut line = prefix.replace(line, "$1 ").into_owned();
                if !line.contains("||request_id=") && line.contains("||traceid=") {
                    let ids = runtime.captures(&line).unwrap();
                    assert_ne!(&ids[1], "0".repeat(32));
                    assert_ne!(&ids[2], "0".repeat(16));
                    assert_eq!(context.get_or_insert(ids[0].to_owned()), &ids[0]);
                    line = line.replace(
                        &ids[0],
                        &format!("||traceid={}||spanid={}", "a".repeat(32), "b".repeat(16)),
                    );
                }
                line
            })
            .collect();
        assert_eq!(lines, expected);
    }
}

#[test]
fn header_validation_and_children() {
    let trace = TraceContext::inbound(Some(&"0".repeat(32)), Some(&"F".repeat(16)), "req");
    assert_ne!(trace.trace_id(), "0".repeat(32));
    assert_eq!(trace.span_id(), "f".repeat(16));
    let other = TraceContext::inbound(Some(&"A".repeat(32)), Some("invalid"), "req");
    assert_eq!(other.trace_id(), "a".repeat(32));
    assert_eq!(other.span_id().len(), 16);
    let child = trace.child();
    assert_eq!(child.trace_id(), trace.trace_id());
    assert_ne!(child.span_id(), trace.span_id());
    assert_eq!(
        child.headers(),
        [
            ("x-trace-id", trace.trace_id()),
            ("x-cspanid", child.span_id())
        ]
    );
}
