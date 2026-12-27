//! A generation is a canonical decimal string even beyond JavaScript's safe integer range.
use super::*;

#[test]
fn zero_belongs_to_a_rotation_revision_but_not_a_live_session_or_credential() {
    assert_eq!(counter("0", 0).unwrap(), 0);
    assert!(matches!(counter("0", 1), Err(Fault(422, "INVALID_INPUT"))));
    for value in [1, 9_007_199_254_740_993, i64::MAX] {
        assert_eq!(counter(&value.to_string(), 1).unwrap(), value);
    }
    for value in [
        "",
        "+1",
        "-1",
        " 1",
        "1 ",
        "00",
        "-0",
        "01",
        "1.0",
        "1e2",
        "９",
        "9223372036854775808",
    ] {
        assert!(
            matches!(counter(value, 0), Err(Fault(422, "INVALID_INPUT"))),
            "{value:?}"
        );
    }
}

#[test]
fn a_rotation_request_must_supply_all_three_generations_separately() {
    let request = json!({
        "sessionEpoch":"9007199254740993", "credentialVersion":"8",
        "rotationRevision":"0","nextTokenHash":"a".repeat(64)
    });
    let decode = |value: &Value| parse::<Proposal>(&serde_json::to_vec(value).unwrap());
    let proposal = decode(&request).unwrap();
    assert_eq!(proposal.session_epoch, "9007199254740993");
    assert_eq!(proposal.credential_version, "8");
    assert_eq!(proposal.rotation_revision, "0");
    for key in [
        "sessionEpoch",
        "credentialVersion",
        "rotationRevision",
        "nextTokenHash",
    ] {
        let mut changed = request.clone();
        changed.as_object_mut().unwrap().remove(key);
        assert!(decode(&changed).is_err());
        changed[key] = json!(1);
        assert!(decode(&changed).is_err());
    }
    let mut changed = request;
    changed["runtimeId"] = json!(Uuid::from_u128(4));
    assert!(decode(&changed).is_err());
}

#[test]
fn presence_cannot_assign_an_owner_or_override_device_quota() {
    let report = json!({"browser":{"headless":true,"headedAvailable":false,"health":"NO_DISPLAY"}});
    let decode = |value: &Value| parse::<Heartbeat>(&serde_json::to_vec(value).unwrap());
    assert!(decode(&json!({})).unwrap().browser.is_none());
    let observed = decode(&report).unwrap().browser.unwrap();
    assert!(observed.headless);
    assert!(!observed.headed_available);
    assert_eq!(observed.health, "NO_DISPLAY");
    for field in ["owner", "quota", "sessionEpoch"] {
        let mut changed = report.clone();
        changed[field] = json!(1);
        assert!(decode(&changed).is_err());
    }
    for (field, value) in [
        ("headless", json!(1)),
        ("headedAvailable", Value::Null),
        ("pid", json!(2)),
    ] {
        let mut changed = report.clone();
        changed["browser"][field] = value;
        assert!(decode(&changed).is_err());
    }
}
