//! Verify stop evidence before it can authorize release of a device's capacity.
//! The locked attempt still owns the nonce, fence, sequence and expiration comparisons.
use super::*;
use veriq_worker_contract::engine;

const ATTEMPT: &str = "82bee514-0000-4000-8000-000000000001";
const DEVICE: &str = "82bee514-0000-4000-8000-000000000002";

fn enrolled(engine: &str) -> Device {
    Device {
        engine: engine.to_owned(),
        pk: 1,
        w: 2,
        did: DEVICE.to_owned(),
        epoch: 3,
        quota: 1,
    }
}

fn stopped(scope: &str) -> Value {
    json!({
        "device_id": DEVICE, "attempt_id": ATTEMPT, "fence": 8, "nonce": Uuid::from_u128(9),
        "supervisor_pid": 11, "worker_pid": 12, "supervisor_start": 100, "worker_start": 101,
        "boot_id": Uuid::from_u128(7), "scope": scope,
        "gate_closed": true, "drained": true, "sequence": 6
    })
}

fn proof(body: &Value) -> Result<Proof> {
    parse(&serde_json::to_vec(body).unwrap())
}

fn rejected<T>(result: Result<T>, expected: Fault) {
    let Err(actual) = result else {
        panic!("accepted a request that must fail closed");
    };
    assert_eq!((actual.0, actual.1), (expected.0, expected.1));
}

#[test]
fn enrollment_selects_the_stop_scope_even_for_an_early_cancellation() {
    let platforms = [
        (engine::LINUX_X64.id, "linux_subreaper"),
        (engine::WINDOWS_X64.id, "windows_job"),
        (engine::MACOS_ARM64.id, "macos_controlled"),
        (engine::MACOS_X64.id, "macos_controlled"),
    ];
    for (target, scope) in platforms {
        let device = enrolled(target);
        // A stop before the first browser step still needs the enrolled supervisor scope.
        for candidate in [
            "linux_subreaper",
            "windows_job",
            "macos_controlled",
            "external_verification",
        ] {
            let result = proof(&stopped(candidate))
                .unwrap()
                .validate(&device, ATTEMPT);
            if candidate == scope {
                result.unwrap();
            } else {
                rejected(result, CONFLICT);
            }
        }
    }
    let parsed = proof(&stopped("linux_subreaper")).unwrap();
    rejected(parsed.validate(&enrolled("unknown"), ATTEMPT), CONFLICT);
}

#[test]
fn a_stop_must_bind_distinct_processes_to_the_current_device_and_attempt() {
    let device = enrolled(ENGINE);
    for (field, invalid) in [
        ("device_id", json!(ATTEMPT)),
        ("attempt_id", json!(DEVICE)),
        ("gate_closed", json!(false)),
        ("drained", json!(false)),
        ("sequence", json!(0)),
        ("supervisor_pid", json!(0)),
        ("worker_pid", json!(0)),
        ("worker_pid", json!(11)),
        ("supervisor_start", json!(0)),
        ("worker_start", json!(99)),
        ("boot_id", json!(Uuid::nil())),
    ] {
        let mut value = stopped("linux_subreaper");
        value[field] = invalid;
        rejected(proof(&value).unwrap().validate(&device, ATTEMPT), CONFLICT);
    }
    // Process clocks can assign the same tick to two distinct process identities.
    let mut same_tick = stopped("linux_subreaper");
    same_tick["worker_start"] = json!(100);
    proof(&same_tick)
        .unwrap()
        .validate(&device, ATTEMPT)
        .unwrap();
}

#[test]
fn observed_browser_requires_a_distinct_child_and_a_complete_macos_start_pair() {
    let mac = enrolled(engine::MACOS_ARM64.id);
    let mut value = stopped("macos_controlled");
    value["browser_pid"] = json!(13);
    value["browser_start"] = json!(101);
    proof(&value).unwrap().validate(&mac, ATTEMPT).unwrap();
    for key in ["browser_pid", "browser_start"] {
        let mut missing = value.clone();
        missing.as_object_mut().unwrap().remove(key);
        rejected(proof(&missing).unwrap().validate(&mac, ATTEMPT), INVALID);
        missing[key] = Value::Null;
        rejected(proof(&missing), INVALID);
    }
    for (pid, start) in [(0, 101), (11, 101), (12, 101), (13, 100)] {
        let mut alias = value.clone();
        alias["browser_pid"] = json!(pid);
        alias["browser_start"] = json!(start);
        rejected(proof(&alias).unwrap().validate(&mac, ATTEMPT), INVALID);
    }
    value["scope"] = json!("linux_subreaper");
    rejected(
        proof(&value).unwrap().validate(&enrolled(ENGINE), ATTEMPT),
        INVALID,
    );
}

#[test]
fn standalone_and_managed_stops_cannot_substitute_one_anothers_evidence() {
    let mut body = stopped("linux_subreaper");
    let bare = proof(&body).unwrap();
    for level in [1, 2] {
        bare.validate_isolation(level).unwrap();
    }
    for level in [-1, 0, 3, 4, 5] {
        rejected(bare.validate_isolation(level), CONFLICT);
    }
    for level in [3, 4] {
        body["sandbox"] =
            json!({"id":"91af".repeat(16),"level":format!("L{level}"),"destroyed":true});
        let managed = proof(&body).unwrap();
        managed.validate_isolation(level).unwrap();
        for wrong in [1, 2, 7 - level, 5] {
            rejected(managed.validate_isolation(wrong), CONFLICT);
        }
    }
}

#[test]
fn destruction_requires_the_full_lowercase_identifier_and_positive_confirmation() {
    let mut body = stopped("linux_subreaper");
    body["sandbox"] = json!({"id":"a".repeat(64),"level":"L3","destroyed":true});
    for invalid in [
        "a".repeat(63),
        "a".repeat(65),
        "A".repeat(64),
        "g".repeat(64),
        "é".repeat(32),
    ] {
        let mut bad = body.clone();
        bad["sandbox"]["id"] = json!(invalid);
        rejected(proof(&bad).unwrap().validate_isolation(3), CONFLICT);
    }
    body["sandbox"]["destroyed"] = json!(false);
    rejected(proof(&body).unwrap().validate_isolation(3), CONFLICT);
    body["sandbox"]["destroyed"] = json!("true");
    rejected(proof(&body), INVALID);
}

#[test]
fn malformed_stop_fields_do_not_reach_attempt_state_comparisons() {
    for (key, replacement) in [
        ("sequence", json!(-1)),
        ("fence", json!("8")),
        ("supervisor_pid", json!(u64::from(u32::MAX) + 1)),
        ("nonce", Value::Null),
        ("boot_id", json!("unknown")),
        ("drained", json!(1)),
        ("capacity", json!("RELEASED")),
        (
            "sandbox",
            json!({"id":"a".repeat(64),"level":"L4","destroyed":true,"override":true}),
        ),
    ] {
        let mut input = stopped("linux_subreaper");
        input[key] = replacement;
        rejected(proof(&input), INVALID);
    }
    for key in ["nonce", "fence", "gate_closed", "drained", "sequence"] {
        let mut input = stopped("linux_subreaper");
        input.as_object_mut().unwrap().remove(key);
        rejected(proof(&input), INVALID);
    }
}

#[test]
fn completion_distinguishes_business_outcomes_from_lease_and_evidence_states() {
    for value in ["PASSED", "FAILED", "ERROR", "CANCELLED", "INCOMPLETE"] {
        assert!(valid_outcome(value));
    }
    for value in [
        "",
        "passed",
        "PASSED ",
        "CANCELED",
        "RUNNING",
        "CLOSED",
        "SETTLING",
        "RELEASED",
        "ACKNOWLEDGED",
    ] {
        assert!(!valid_outcome(value), "{value:?}");
    }
}

// Close a lazy pool before constructing requests. A well-formed request must reach the
// unavailable storage boundary, while malformed input must fail earlier without any I/O.
async fn disconnected() -> App {
    let pool = MySqlPoolOptions::new().connect_lazy_with(sqlx::mysql::MySqlConnectOptions::new());
    pool.close().await;
    App {
        signing: None,
        pools: None,
        shutdown: shutdown::Shutdown::default(),
        inbox_signals: Default::default(),
        exporter: None,
        settings: Default::default(),
        pool,
        store: storage::Store::Local(PathBuf::new()),
        origin: String::new(),
        hashers: Arc::new(tokio::sync::Semaphore::new(1)),
    }
}

#[tokio::test]
async fn device_status_and_logout_reject_unexpected_input_before_storage() {
    let app = disconnected().await;
    let headers = HeaderMap::new();
    let mut request = Request {
        employee: None,
        app: &app,
        rid: "test",
        headers: &headers,
        body: b"",
        query: "",
        method: "GET",
    };
    rejected(identity(&request).await, BUSY);
    rejected(super::dispatch(&request, &["claims"]).await, MISSING);
    request.body = b"{}";
    rejected(identity(&request).await, INVALID);
    request.method = "POST";
    rejected(identity(&request).await, BUSY);
    request.query = "force=true";
    rejected(identity(&request).await, INVALID);
    request.query = "";
    request.body = br#"{"force":true}"#;
    rejected(identity(&request).await, INVALID);
}

#[tokio::test]
async fn a_dataset_read_needs_the_lease_and_string_fence_before_reservation() {
    let app = disconnected().await;
    let headers = HeaderMap::new();
    let input = json!({
        "requestId":Uuid::from_u128(1),"versionId":Uuid::from_u128(2),"parameters":{"page":1},
        "leaseToken":"fixture","sessionEpoch":"9007199254740993","fencingToken":"4"
    });
    let encoded = serde_json::to_vec(&input).unwrap();
    fn post<'a>(app: &'a App, headers: &'a HeaderMap, body: &'a [u8]) -> Request<'a> {
        Request {
            employee: None,
            app,
            rid: "test",
            headers,
            body,
            query: "",
            method: "POST",
        }
    }
    let mut request = post(&app, &headers, &encoded);
    rejected(datasets::read(&request, ATTEMPT).await, BUSY);
    request.query = "versionId=unbound";
    rejected(datasets::read(&request, ATTEMPT).await, INVALID);
    for key in [
        "leaseToken",
        "sessionEpoch",
        "fencingToken",
        "requestId",
        "versionId",
    ] {
        let mut bad = input.clone();
        bad.as_object_mut().unwrap().remove(key);
        let missing = serde_json::to_vec(&bad).unwrap();
        let omitted = post(&app, &headers, &missing);
        rejected(datasets::read(&omitted, ATTEMPT).await, INVALID);
        bad[key] = json!(1);
        let number = serde_json::to_vec(&bad).unwrap();
        let numeric = post(&app, &headers, &number);
        rejected(datasets::read(&numeric, ATTEMPT).await, INVALID);
    }
    // Whitespace keeps the JSON value identical across the precise body-size boundary.
    let mut padded = encoded;
    padded.resize(65536, b' ');
    rejected(
        datasets::read(&post(&app, &headers, &padded), ATTEMPT).await,
        BUSY,
    );
    padded.push(b' ');
    rejected(
        datasets::read(&post(&app, &headers, &padded), ATTEMPT).await,
        INVALID,
    );
}
