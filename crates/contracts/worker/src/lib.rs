//! Public projection of managed Worker observations. No free-form payload,
//! browser location, binding, expected value or fixture token crosses this boundary.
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
impl CaseResult {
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
        self.steps.len() <= 1024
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
        let mut data = json!({"businessOutcome":"FAILED","cleanupStatus":"SUCCEEDED","steps":[{"durationMs":4,"status":"FAILED","assertions":["FAILED"]}],"truncated":false});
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
        let mut data = json!({"businessOutcome":"PASSED","cleanupStatus":"SUCCEEDED","steps":[{"durationMs":4,"status":"PASSED","assertions":["PASSED","WARN"]}],"truncated":false});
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
