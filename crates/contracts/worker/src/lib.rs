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
    pub business_outcome: Business,
    pub cleanup_status: Cleanup,
    pub truncated: bool,
    steps: Vec<Step>,
}
impl CaseResult {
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
