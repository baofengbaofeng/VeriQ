//! Public projection of managed Worker observations. No free-form payload,
//! browser location, binding, expected value or fixture token crosses this boundary.
pub mod engine;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Cleanup {
    NotRequired,
    Pending,
    Succeeded,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Business {
    Passed,
    Failed,
    Error,
    Cancelled,
    Incomplete,
    Skipped,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Assertion {
    Passed,
    Failed,
    Warn,
    Skipped,
    Error,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Step {
    status: Business,
    duration_ms: u32,
    assertions: Vec<Assertion>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaseResult {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present_locations"
    )]
    pub locations: Option<Locations>,
    #[serde(default)]
    retry_safety: RetrySafety,
    pub business_outcome: Business,
    pub cleanup_status: Cleanup,
    pub truncated: bool,
    steps: Vec<Step>,
}
#[derive(Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
enum RetrySafety {
    ReadOnlyObserved,
    WritePossible,
    #[default]
    Unknown,
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Locations {
    pub v: u8,
    pub steps: Vec<Position>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Position {
    pub node: u16,
    pub refs: Vec<u16>,
    pub children: Vec<Child>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Child {
    pub node: u16,
    pub refs: Vec<u16>,
    status: Business,
    duration_ms: u32,
    assertions: Vec<Assertion>,
}

fn valid_refs(ids: &[u16], statuses: &[Assertion]) -> bool {
    let mut seen = std::collections::BTreeSet::new();
    ids.len() == statuses.len() && ids.iter().all(|&id| id > 0 && seen.insert(id))
}
impl Locations {
    fn valid(&self, steps: &[Step]) -> bool {
        if self.v != 1 || self.steps.len() != steps.len() {
            return false;
        }
        let mut last = 0;
        let mut count = steps.len();
        let mut checks = 0;
        for (position, step) in self.steps.iter().zip(steps) {
            if position.node <= last || !valid_refs(&position.refs, &step.assertions) {
                return false;
            }
            last = position.node;
            count += position.children.len();
            checks += position.refs.len();
            for child in &position.children {
                if child.node <= last || !valid_refs(&child.refs, &child.assertions) {
                    return false;
                }
                last = child.node;
                checks += child.refs.len();
            }
        }
        count <= 1024 && checks <= 4096
    }
}

fn present_locations<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Locations>, D::Error> {
    Locations::deserialize(d).map(Some)
}
impl CaseResult {
    pub fn single_plain_step(&self) -> bool {
        !self.truncated && matches!(&self.steps[..],[step] if step.assertions.is_empty())
    }

    pub fn can_retry(&self) -> bool {
        self.bounded()
            && !self.truncated
            && self.retry_safety == RetrySafety::ReadOnlyObserved
            && matches!(self.business_outcome, Business::Failed | Business::Error)
            && matches!(
                self.cleanup_status,
                Cleanup::NotRequired | Cleanup::Succeeded
            )
    }
    pub fn bounded(&self) -> bool {
        self.locations
            .as_ref()
            .is_none_or(|positions| positions.valid(&self.steps))
            && self.steps.len() <= 1024
            && self.steps.iter().map(|s| s.assertions.len()).sum::<usize>() <= 4096
    }
    pub fn passed(&self) -> bool {
        self.bounded()
            && !self.truncated
            && self.business_outcome == Business::Passed
            && matches!(
                self.cleanup_status,
                Cleanup::Succeeded | Cleanup::NotRequired
            )
            && !self.steps.is_empty()
            && self.steps.iter().all(|s| {
                matches!(s.status, Business::Passed | Business::Skipped)
                    && s.assertions
                        .iter()
                        .all(|status| !matches!(status, Assertion::Failed | Assertion::Error))
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    #[test]
    fn automatic_retry_requires_verified_read_only_failure() {
        let mut data = json!({
            "businessOutcome": "FAILED",
            "cleanupStatus": "SUCCEEDED",
            "steps": [{
            "durationMs": 4,
            "status": "FAILED",
            "assertions": ["FAILED"]
        }],
            "truncated": false
        });
        let permitted =
            |d: &serde_json::Value| from_value::<CaseResult>(d.clone()).unwrap().can_retry();
        assert!(!permitted(&data));
        for safety in ["UNKNOWN", "WRITE_POSSIBLE"] {
            data["retrySafety"] = json!(safety);
            assert!(!permitted(&data));
        }
        data["retrySafety"] = json!("READ_ONLY_OBSERVED");
        assert!(permitted(&data));
        for outcome in ["PASSED", "INCOMPLETE", "CANCELLED", "SKIPPED"] {
            data["businessOutcome"] = json!(outcome);
            assert!(!permitted(&data));
        }
        data["businessOutcome"] = json!("ERROR");
        assert!(permitted(&data));
        data["truncated"] = json!(true);
        assert!(!permitted(&data));
        data["truncated"] = json!(false);
        for status in ["PENDING", "UNKNOWN", "FAILED"] {
            data["cleanupStatus"] = json!(status);
            assert!(!permitted(&data));
        }
    }
    #[test]
    fn closed_projection_and_independent_cleanup() {
        let mut data = json!({
            "businessOutcome": "PASSED",
            "cleanupStatus": "SUCCEEDED",
            "steps": [{
            "durationMs": 4,
            "status": "PASSED",
            "assertions": ["PASSED","WARN"]
        }],
            "truncated": false
        });
        assert!(from_value::<CaseResult>(data.clone()).unwrap().passed());
        for status in ["FAILED", "UNKNOWN", "PENDING"] {
            data["cleanupStatus"] = json!(status);
            let result = from_value::<CaseResult>(data.clone()).unwrap();
            assert_eq!(result.business_outcome, Business::Passed);
            assert!(!result.passed());
        }
        data["steps"][0]["actual"] = json!("private");
        assert!(from_value::<CaseResult>(data).is_err());
    }
}

#[test]
fn engine_aliases_round_trip_without_fallbacks() {
    assert_eq!(engine::ALL.len(), 4);
    for target in engine::ALL {
        assert_eq!(engine::by_id(target.id).unwrap().label, target.label);
        for os in [target.os, target.platform] {
            for arch in [target.arch, target.node_arch] {
                assert_eq!(engine::lookup(os, arch).unwrap().id, target.id);
            }
        }
    }
    assert!(engine::lookup("linux", "arm64").is_none());
    assert!(engine::by_id("node24-playwright1.65.1-chromium1254-linux-x64").is_none());
}

#[test]
fn positions_never_change_outcome_or_retry_classification() {
    use serde_json::{from_value, json};
    let mut value = json!({
        "businessOutcome": "FAILED",
        "cleanupStatus": "SUCCEEDED",
        "retrySafety": "READ_ONLY_OBSERVED",
        "truncated": false,
        "steps":[{"status":"FAILED","durationMs":1,"assertions":["ERROR","PASSED"]}]});
    let result = |v: &serde_json::Value| from_value::<CaseResult>(v.clone()).unwrap();
    let before = result(&value);
    value["locations"] = json!({
        "v": 1,
        "steps": [{
        "node": 2,
        "refs": [2,1],
        "children": [{
        "node": 3,
        "refs": [],
        "durationMs": 0,
        "status": "ERROR",
        "assertions": []
    }]
    }]
    });
    assert_eq!(before.can_retry(), result(&value).can_retry());
    assert_eq!(before.passed(), result(&value).passed());
    let mut invalid = value.clone();
    invalid["locations"]["steps"][0]["node"] = json!(3);
    assert!(!result(&invalid).bounded());
    for refs in [json!([]), json!([2, 2]), json!([0, 2])] {
        value["locations"]["steps"][0]["refs"] = refs;
        assert!(!result(&value).bounded());
    }
    for invalid in [json!(null), json!({"v":1,"steps":[],"freeText":"no"})] {
        value["locations"] = invalid;
        assert!(from_value::<CaseResult>(value.clone()).is_err());
    }
}
