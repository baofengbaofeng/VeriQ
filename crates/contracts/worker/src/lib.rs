//! Public projection of managed Worker observations. No free-form payload,
//! browser location, binding, expected value or fixture token crosses this boundary.
//! Use a two-stage check when ingesting a result. Decode the closed shape first, then apply the
//! structural limits before retaining any part of the observation. A worker that tries to include
//! arbitrary text in a step fails during decoding even if every status is legitimate.
//! ```
//! use serde_json::{from_value, json};
//! use veriq_worker_contract::CaseResult;
//! let candidate = json!({
//!     "businessOutcome": "PASSED",
//!     "cleanupStatus": "NOT_REQUIRED",
//!     "truncated": false,
//!     "steps": [{
//!         "durationMs": 5,
//!         "status": "PASSED",
//!         "assertions": [],
//!         "actual": "private observation"
//!     }]
//! });
//! assert!(from_value::<CaseResult>(candidate).is_err());
//! ```
/// The generated engine directory translates platform aliases to supported execution targets. Reject
/// missing IDs rather than silently selecting a platform with a different browser build.
pub mod engine;
use serde::{Deserialize, Serialize};

/// Describes the disposition of fixture cleanup separately from the business assertion result.
/// A successful action may still leave data behind. Only a confirmed cleanup or an explicit statement
/// that cleanup was unnecessary allows a pass or automatic retry. Preserve uncertainty for the operator
/// even if a later step has already reported success.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Cleanup {
    /// The execution did not require a compensating action. This is a positive assertion about the plan,
    /// distinct from an absent cleanup reply.
    NotRequired,
    /// Work remains outstanding. A consumer must wait for a terminal observation before relying on
    /// cleanup.
    Pending,
    /// Cleanup completed. The original business result still determines whether the case passed.
    Succeeded,
    /// An observed cleanup failure must stay visible independently of any failed assertion.
    Failed,
    /// The observer cannot establish the final state. Retrying here could reuse a dirty fixture.
    Unknown,
}

/// The worker's business observation at case or step granularity.
/// The control plane also checks terminal events, cancellation, evidence and the active attempt fence
/// before closing a job. Treat this value as one input into that decision.
/// A skipped step can coexist with a passed case. A skipped case itself supplies neither the positive
/// business result required for a pass nor a failure that can trigger an automatic retry.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Business {
    Passed,
    /// An executed check reported a business failure. Settlement retains that failure even when the
    /// enclosing completion request claims success.
    Failed,
    /// Execution encountered an error. Retry eligibility still requires read-only evidence and safe
    /// cleanup.
    Error,
    /// An explicit cancellation must not turn into another run through the failure retry path.
    Cancelled,
    /// A missing or inadequate observation leaves the terminal business result unproven.
    Incomplete,
    Skipped,
}

/// Outcome of one assertion in the order emitted by the worker. The corresponding source reference is at
/// the same array index, even when the assertions were evaluated out of source order.
/// A warning is informational for the aggregate pass check. A failed assertion and an evaluation error
/// each veto a pass, even if their enclosing step reports success.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Assertion {
    Passed,
    Failed,
    Warn,
    Skipped,
    Error,
}

/// Minimal observation retained for a top-level step. The duration describes work performed by the
/// worker and cannot establish the start or end of a server lease.
/// The closed wire shape prevents additional fields such as observed text, selectors or actual values
/// from entering a public timeline through an otherwise valid step.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Step {
    status: Business,
    duration_ms: u32,
    assertions: Vec<Assertion>,
}

/// Structured result carried by a CASE_RESULT event. Deserialization verifies types and rejects extra
/// fields, while `bounded` checks counts and relationships across arrays.
/// Callers accepting an event must validate both layers. For example, two positions can independently
/// decode while pointing at the same node. The cross-position check rejects that ambiguity.
/// Publication and replay policy are separate questions. A failed run can be safe to repeat, and a
/// successful business outcome can still fail the overall pass check because cleanup is unresolved.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaseResult {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present_locations"
    )]
    /// Optional link to the immutable case plan. Omitting the map permits a narrow fallback for a single
    /// plain step. A present null or ill-formed object must not trigger that fallback.
    pub locations: Option<Locations>,
    #[serde(default)]
    // Missing evidence has the same retry implications as explicitly unknown evidence. Never infer a
    // read-only execution from the action names or from the absence of a failure payload.
    retry_safety: RetrySafety,
    /// Preserve the observation independently of cleanup so a later report can explain why a business
    /// pass did not yield a successful run.
    pub business_outcome: Business,
    /// Cleanup gates both acceptance and retry. The result may remain useful for diagnostics when
    /// neither operation is permitted.
    pub cleanup_status: Cleanup,
    /// The worker omitted observations. Even a valid prefix cannot prove the state of later assertions,
    /// cleanup or writes.
    pub truncated: bool,
    steps: Vec<Step>,
}
#[derive(Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
// Only the worker can attest to the observed execution path. A request to run in a read-only mode does
// not establish which operations were actually attempted.
enum RetrySafety {
    ReadOnlyObserved,
    WritePossible,
    #[default]
    Unknown,
}
/// Versioned mapping from emitted observations to nodes in the frozen editor plan.
/// Entries align with the top-level results by position. Node numbers instead follow source traversal
/// order and can contain gaps when branches do not execute. These two numbering systems must stay
/// separate when a report constructs display IDs.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Locations {
    /// The current traversal contract is version one. Unknown versions cannot be resolved by assuming
    /// the same node layout.
    pub v: u8,
    /// One entry per reported root step, including steps without assertions. Dropping an empty entry
    /// would shift all later source associations.
    pub steps: Vec<Position>,
}

/// Position of a top-level observation and its flattened descendant observations. The report resolver
/// reconstructs actual parent links from the plan and verifies that every child belongs to this root.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Position {
    /// One-based source ordinal. Zero has no source node, and reusing an earlier ordinal would make the
    /// selected execution path ambiguous.
    pub node: u16,
    /// One local, one-based assertion ordinal per observed status. The vector order is significant. For
    /// example, the pair `[2, 1]` associates the first status with the second source assertion.
    pub refs: Vec<u16>,
    /// Descendants in traversal order. Their source ordinals precede the next top-level observation even
    /// when nested branches are flattened.
    pub children: Vec<Child>,
}

/// A descendant carries its own status and assertions because it has no separate index in the top-level
/// step array. Location data enriches the report without creating a second authority for the aggregate
/// business result.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Child {
    /// Uses the same ordinal space as root positions. Restarting the counter at each parent would allow
    /// the same source node to appear under different roots.
    pub node: u16,
    /// Local to this descendant's checks. References can repeat across different nodes but must be
    /// unique within this observation.
    pub refs: Vec<u16>,
    status: Business,
    duration_ms: u32,
    assertions: Vec<Assertion>,
}

// A permutation is valid because observations may arrive in a different order from source declarations.
// Only the plan resolver knows whether an individual ordinal exists in that node.
fn valid_refs(ids: &[u16], statuses: &[Assertion]) -> bool {
    let mut seen = std::collections::BTreeSet::new();
    ids.len() == statuses.len() && ids.iter().all(|&id| id > 0 && seen.insert(id))
}
impl Locations {
    // Reject a length mismatch before zipping. A plain zip would silently discard extra results or
    // positions and leave a well-formed prefix that appears safe to display.
    fn valid(&self, steps: &[Step]) -> bool {
        if self.v != 1 || self.steps.len() != steps.len() {
            return false;
        }
        // Carry a single traversal cursor across all roots and descendants. Checking each list in
        // isolation would miss a child that collides with the following root.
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
        // Charge descendant nodes and their assertion references to the same limits as the top-level
        // arrays. Otherwise a tiny outer list could conceal a much larger report.
        count <= 1024 && checks <= 4096
    }
}

// Serde invokes this adapter only for a present member. Deserialize the actual object first so an
// explicit null cannot impersonate an older worker that omitted the field.
fn present_locations<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Locations>, D::Error> {
    Locations::deserialize(d).map(Some)
}
impl CaseResult {
    /// Check the observed half of the location-free reporting fallback.
    /// The report resolver must independently establish that the snapshot contains exactly one unadorned
    /// step at the expected path. A single observation can otherwise be a partial traversal of a plan
    /// with preparation, branching or cleanup.
    pub fn single_plain_step(&self) -> bool {
        !self.truncated && matches!(&self.steps[..],[step] if step.assertions.is_empty())
    }

    /// Indicate whether this observation permits the control plane to consider automatic retry.
    /// Only a complete and bounded failure or execution error with affirmative read-only evidence and
    /// settled cleanup qualifies. In particular, a truncated result cannot prove that a later write did
    /// not occur.
    /// This predicate has no access to job state. The control plane must independently verify the
    /// completion receipt, check cancellation and enforce the trigger's retry allowance under the
    /// current fence.
    /// Two failed attempts can have identical business results but different retry permissions.
    /// ```
    /// use serde_json::{from_value, json};
    /// use veriq_worker_contract::CaseResult;
    /// let mut observation = json!({
    ///     "businessOutcome": "ERROR",
    ///     "cleanupStatus": "NOT_REQUIRED",
    ///     "truncated": false,
    ///     "steps": [{"status": "ERROR", "durationMs": 7, "assertions": []}]
    /// });
    /// let unknown = from_value::<CaseResult>(observation.clone())?;
    /// assert!(!unknown.can_retry());
    /// observation["retrySafety"] = json!("READ_ONLY_OBSERVED");
    /// assert!(from_value::<CaseResult>(observation.clone())?.can_retry());
    /// observation["cleanupStatus"] = json!("PENDING");
    /// assert!(!from_value::<CaseResult>(observation)?.can_retry());
    /// # Ok::<(), serde_json::Error>(())
    /// ```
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
    /// Check structural limits before persisting the result or constructing a timeline.
    /// Without a location map the limits apply to the top-level steps and their aggregate assertion
    /// count. With a map the combined totals include descendants. A structurally valid map can still
    /// refer to a missing node or an incorrect ancestor in a particular plan.
    /// This method intentionally accepts incomplete observations for diagnostics. It does not certify
    /// either success or retry safety.
    /// An assertion can be located only when its status has a matching reference.
    /// ```
    /// use serde_json::{from_value, json};
    /// use veriq_worker_contract::CaseResult;
    /// let mut observation = json!({
    ///     "businessOutcome": "FAILED",
    ///     "cleanupStatus": "SUCCEEDED",
    ///     "truncated": false,
    ///     "steps": [{"durationMs": 8, "status": "FAILED", "assertions": ["FAILED"]}],
    ///     "locations": {"v": 1, "steps": [{"node": 2, "refs": [], "children": []}]}
    /// });
    /// let unmapped = from_value::<CaseResult>(observation.clone())?;
    /// assert!(!unmapped.bounded());
    /// observation["locations"]["steps"][0]["refs"] = json!([1]);
    /// assert!(from_value::<CaseResult>(observation)?.bounded());
    /// # Ok::<(), serde_json::Error>(())
    /// ```
    pub fn bounded(&self) -> bool {
        self.locations
            .as_ref()
            .is_none_or(|positions| positions.valid(&self.steps))
            && self.steps.len() <= 1024
            && self.steps.iter().map(|s| s.assertions.len()).sum::<usize>() <= 4096
    }
    /// Decide whether the case result can support a successful settlement.
    /// Require at least one top-level observation. Otherwise the universal checks on the step and
    /// assertion iterators would pass vacuously. Skipped steps and warning assertions are compatible
    /// with an explicit business pass.
    /// This predicate evaluates the worker summary. Binding its source references to a specific
    /// published plan is the responsibility of the timeline resolver.
    /// Keep the business observation when the fixture could not be restored.
    /// ```
    /// use serde_json::{from_value, json};
    /// use veriq_worker_contract::{Business, CaseResult};
    /// let result: CaseResult = from_value(json!({
    ///     "businessOutcome": "PASSED",
    ///     "cleanupStatus": "FAILED",
    ///     "truncated": false,
    ///     "steps": [{"durationMs": 3, "status": "PASSED", "assertions": ["WARN"]}]
    /// }))?;
    /// assert_eq!(result.business_outcome, Business::Passed);
    /// assert!(!result.passed());
    /// assert!(!result.can_retry());
    /// # Ok::<(), serde_json::Error>(())
    /// ```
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
        // Use the decoded wire value so omission also exercises the conservative deserialization
        // default. Setting an enum in memory would miss that compatibility boundary.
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
        // A rejected result must never offer a side channel for unredacted values in a nested step.
        // Unknown-field rejection on the outer result alone would miss this case.
        data["steps"][0]["actual"] = json!("private");
        assert!(from_value::<CaseResult>(data).is_err());
    }
}

#[test]
// The package directory accepts both build-target and runtime names. A platform pair still needs an
// explicit entry, and a syntactically plausible engine string cannot select a different release.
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
    // Attach a valid out-of-order assertion mapping to an already classified result. The new positional
    // evidence must leave the original retry and pass decisions unchanged.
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
    // Make a root reuse its own child ordinal. This crosses the two arrays and therefore catches
    // implementations that enforce ordering within each array independently.
    let mut invalid = value.clone();
    invalid["locations"]["steps"][0]["node"] = json!(3);
    assert!(!result(&invalid).bounded());
    // Exercise three distinct mapping failures while keeping the observation intact. A missing
    // reference loses a status, duplication conflates two checks and zero cannot address a source
    // assertion.
    for refs in [json!([]), json!([2, 2]), json!([0, 2])] {
        value["locations"]["steps"][0]["refs"] = refs;
        assert!(!result(&value).bounded());
    }
    for invalid in [json!(null), json!({"v":1,"steps":[],"freeText":"no"})] {
        value["locations"] = invalid;
        assert!(from_value::<CaseResult>(value.clone()).is_err());
    }
}
