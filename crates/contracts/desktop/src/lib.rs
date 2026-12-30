//! Repository-independent wire types for the local report and cache maintenance interfaces.
/// Check the framing, correlation and identity of responses from the local device service.
pub mod agent_reply;
/// Distinguish packages eligible for execution from packages visible only to the inventory.
pub mod offline;

use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use uuid::Uuid;

/// Identify the report projection requested from the local journal. The operation selects both the
/// required identities and the permitted query fields. A caller switching views should build a new
/// request to avoid retaining a cursor or filter from the previous view.
#[derive(Serialize, Deserialize, PartialEq, Eq, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Operation {
    /// Browse device activity, including quarantine and pending report transfers.
    HistoryPage,
    /// List runs using the shared source, state, outcome and time filters.
    RunPage,
    /// Summarize one run without selecting a particular attempt.
    ReportHeader,
    /// Select case executions within a run, optionally by an exact execution ID.
    CasesPage,
    /// Read display metadata for an attempt, which may be absent for an offline import.
    ReportDisplay,
    /// Continue an attempt's event stream from an explicit sequence watermark.
    ReportEvents,
    /// Page through artifact metadata for one attempt without accepting a filesystem path.
    ArtifactPage,
    /// Request the workspace audit projection. A local journal can return an empty page.
    AuditPage,
}
/// A renderer request addressed to a single workspace. Decoding rejects unknown fields. Call
/// [Read::valid] with the active profile before dispatch, then resolve the requested records within that
/// profile's journal.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Read {
    /// Match this identity against the host's selected workspace on every read.
    pub workspace_id: Uuid,
    pub operation: Operation,
    /// Identify the run for all detail views. Local imports use the package ID here.
    pub run_id: Option<Uuid>,
    /// Narrow a run to one attempt for display, event and artifact requests.
    pub attempt_id: Option<Uuid>,
    /// Use an explicit zero to start reading events. Omission is reserved for non-stream projections.
    pub after_sequence: Option<u64>,
    /// Carry filters only on paged views. Even an empty query object is invalid on a header read.
    pub query: Option<Query>,
}
/// Optional parameters shared by the local directory and report pages. Validation treats an unsupported
/// supplied filter as a caller error so a narrower request cannot silently become a broader one.
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Query {
    /// One-based page number, defaulting to the first page. The bounded value also limits offset
    /// arithmetic.
    pub page: Option<u32>,
    /// Number of rows per page, defaulting to 25 with an upper bound of 100.
    pub size: Option<u32>,
    /// Free text measured in UTF-16 code units to agree with the renderer's string length. Control
    /// characters are rejected even when escaped on the wire.
    pub q: Option<String>,
    /// Ordered comma-separated field and direction pairs. Earlier terms take precedence when building
    /// the local query.
    pub sort: Option<String>,
    /// History state can describe quarantine separately from the run's final outcome.
    pub state: Option<String>,
    /// Filter the history by transfer progress independently of whether execution finished.
    pub upload_state: Option<String>,
    /// Select multiple run lifecycle states using distinct, case-sensitive wire names.
    pub states: Option<String>,
    /// Constrain run provenance. Selecting only cloud sources can legitimately produce an empty local
    /// page.
    pub sources: Option<String>,
    /// Select terminal results separately from lifecycle state. A running entry may have no result yet.
    pub outcomes: Option<String>,
    /// Inclusive lower bound on run start time. Either end of the interval may be omitted.
    #[serde(default, with = "veriq_clock::option")]
    pub from: Option<OffsetDateTime>,
    /// Inclusive upper bound, compared by instant even when the two offsets differ.
    #[serde(default, with = "veriq_clock::option")]
    pub to: Option<OffsetDateTime>,
    /// Match a case by its lifecycle state or outcome using a single value.
    pub status: Option<String>,
    /// Use the full execution ID for exact selection. A shortened display label is never an identity.
    pub case_execution_id: Option<Uuid>,
    /// Case-only presentation option. Supplying false on another operation still violates its schema.
    pub include_case_titles: Option<bool>,
}
const OUTCOMES: &[&str] = &[
    "PASSED",
    "FAILED",
    "ERROR",
    "UNSTABLE",
    "CANCELLED",
    "INCOMPLETE",
    "SKIPPED",
];
const STATES: &[&str] = &["QUEUED", "RUNNING", "CANCEL_REQUESTED", "FINISHED"];
/// Check each token before passing a selection to the journal. Empty segments, repeated choices and
/// unrecognized spelling all invalidate the entire selection.
fn list(value: &Option<String>, allowed: &[&str]) -> bool {
    value.as_ref().is_none_or(|s| {
        let mut seen = std::collections::HashSet::new();
        s.split(',').all(|v| allowed.contains(&v) && seen.insert(v))
    })
}
impl Query {
    /// Parse sort keys in the requested priority order. Each boolean is true for descending order. An
    /// empty vector delegates ordering to the reader's defaults. A malformed or repeated term rejects
    /// the whole order.
    /// The same sort can be meaningful on one page and invalid on another.
    /// ```
    /// use veriq_desktop_contract::{Operation, Query};
    /// let mut query = Query {
    ///     sort: Some("state:asc,createdAt:desc".into()),
    ///     ..Query::default()
    /// };
    /// assert_eq!(
    ///     query.order(Operation::RunPage),
    ///     Some(vec![("state", false), ("createdAt", true)])
    /// );
    /// assert_eq!(query.order(Operation::CasesPage), None);
    /// query.sort = Some("state:asc,state:desc".into());
    /// assert_eq!(query.order(Operation::RunPage), None);
    /// query.sort = None;
    /// assert_eq!(query.order(Operation::RunPage), Some(vec![]));
    /// ```
    pub fn order(&self, operation: Operation) -> Option<Vec<(&str, bool)>> {
        use Operation::*;
        let fields: &[&str] = match operation {
            HistoryPage => &["createdAt", "state", "uploadState"],
            RunPage => &["createdAt", "state", "source", "outcome"],
            CasesPage => &["state", "outcome"],
            ArtifactPage => &["kind", "sizeBytes"],
            AuditPage => &["createdAt"],
            _ => &[],
        };
        let mut result = vec![];
        if let Some(raw) = &self.sort {
            for term in raw.split(',') {
                let (key, direction) = term.split_once(':')?;
                if !fields.contains(&key) || result.iter().any(|(k, _)| *k == key) {
                    return None;
                }
                result.push((
                    key,
                    match direction {
                        "asc" => false,
                        "desc" => true,
                        _ => return None,
                    },
                ));
            }
        }
        Some(result)
    }
    /// Validate the common page bounds first, then restrict each group of filters to the view that
    /// understands it. Comparisons use the supplied values without trimming or deduplicating them.
    fn valid(&self, op: Operation) -> bool {
        use Operation::*;
        (1..=1_000_000).contains(&self.page.unwrap_or(1))
            && (1..=100).contains(&self.size.unwrap_or(25))
            && self
                .q
                .as_ref()
                .is_none_or(|s| s.encode_utf16().count() <= 254 && !s.chars().any(char::is_control))
            && self.order(op).is_some()
            && (op == HistoryPage || self.state.is_none() && self.upload_state.is_none())
            && matches!(
                self.state.as_deref(),
                None | Some("RUNNING" | "FINISHED" | "QUARANTINED")
            )
            && matches!(
                self.upload_state.as_deref(),
                None | Some("PENDING" | "COMPLETE")
            )
            && (op == RunPage
                || self.states.is_none()
                    && self.sources.is_none()
                    && self.outcomes.is_none()
                    && self.from.is_none()
                    && self.to.is_none())
            && list(&self.states, STATES)
            && list(
                &self.sources,
                &["CONNECTED_LOCAL", "OFFLINE_IMPORT", "MANAGED_CLOUD"],
            )
            && list(&self.outcomes, OUTCOMES)
            && self.from.zip(self.to).is_none_or(|(a, b)| a <= b)
            && (op == CasesPage
                || self.case_execution_id.is_none()
                    && self.status.is_none()
                    && self.include_case_titles.is_none())
            && self
                .status
                .as_deref()
                .is_none_or(|s| STATES.contains(&s) || OUTCOMES.contains(&s))
    }
}
impl Read {
    /// Check the canonical workspace identity and exact combination of run, attempt, cursor and query
    /// fields for this operation. This establishes request shape only. The journal must still establish
    /// that an attempt belongs to the selected run.
    /// When switching from events to artifacts, discard the event cursor and retain both identities.
    /// ```
    /// use uuid::Uuid;
    /// use veriq_desktop_contract::{Operation, Query, Read};
    /// let workspace_id = Uuid::from_u128(1);
    /// let workspace = workspace_id.to_string();
    /// let mut request = Read {
    ///     workspace_id,
    ///     operation: Operation::ReportEvents,
    ///     run_id: Some(Uuid::from_u128(2)),
    ///     attempt_id: Some(Uuid::from_u128(3)),
    ///     after_sequence: Some(99),
    ///     query: None,
    /// };
    /// assert!(request.valid(&workspace));
    /// request.operation = Operation::ArtifactPage;
    /// assert!(!request.valid(&workspace));
    /// request.after_sequence = None;
    /// request.query = Some(Query {
    ///     sort: Some("sizeBytes:desc".into()),
    ///     ..Query::default()
    /// });
    /// assert!(request.valid(&workspace));
    /// assert!(!request.valid(&Uuid::from_u128(4).to_string()));
    /// ```
    pub fn valid(&self, workspace: &str) -> bool {
        use Operation::*;
        let op = self.operation;
        // Only workspace-level lists omit a run. At each narrower level, require the corresponding
        // identifier in both directions so stale selections cannot leak into broader reads.
        self.workspace_id.to_string() == workspace
            && !self.workspace_id.is_nil()
            && self.run_id.is_some() != matches!(op, HistoryPage | RunPage | AuditPage)
            && self.attempt_id.is_some()
                == matches!(op, ReportDisplay | ReportEvents | ArtifactPage)
            && self.after_sequence.is_some() == (op == ReportEvents)
            && self.query.as_ref().is_none_or(|q| {
                matches!(
                    op,
                    HistoryPage | RunPage | CasesPage | ArtifactPage | AuditPage
                ) && q.valid(op)
            })
    }
}

#[test]
fn local_read_requires_the_exact_scope_for_each_operation() {
    use Operation::*;
    let workspace_id = Uuid::from_u128(1);
    let key = workspace_id.to_string();
    // Exhaust the three optional identity fields independently. Accepting a
    // superfluous key is as much a protocol error as accepting a missing one.
    for (operation, expected) in [
        (HistoryPage, 0),
        (RunPage, 0),
        (AuditPage, 0),
        (ReportHeader, 1),
        (CasesPage, 1),
        (ReportDisplay, 3),
        (ArtifactPage, 3),
        (ReportEvents, 7),
    ] {
        // Each bit represents a field that might be left behind when a renderer changes views. Check
        // all combinations against the operation's one accepted shape.
        for mask in 0..8 {
            let input = Read {
                workspace_id,
                operation,
                run_id: (mask & 1 != 0).then_some(Uuid::from_u128(2)),
                attempt_id: (mask & 2 != 0).then_some(Uuid::from_u128(3)),
                after_sequence: (mask & 4 != 0).then_some(0),
                query: None,
            };
            assert_eq!(input.valid(&key), mask == expected, "{operation:?}: {mask}");
            assert!(!input.valid(&Uuid::nil().to_string()));
        }
    }
}

/// Only raw caches with a confirmed receipt can be retired. Metadata and
/// offline bundles remain protected even if a caller asks for shorter windows.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Retention {
    /// Validate the requested metadata window even though raw-cache cleanup retains the journal records.
    pub metadata_days: u32,
    /// Carry the configured bundle window without authorizing deletion of an offline assignment.
    pub bundle_days: u32,
    /// Requested age for raw evidence of successful work. The device can enforce a longer minimum.
    pub raw_success_days: u32,
    /// Keep a separate troubleshooting window for failed runs, also subject to the device minimum.
    pub raw_failure_days: u32,
    /// Bound the number of runs examined per call, including candidates that must be retained.
    pub batch_size: u32,
}

impl Retention {
    /// Check the policy envelope before opening a cleanup batch. Eligibility, receipt confirmation and
    /// the device's retention floor are evaluated independently for the affected records.
    /// A zero-day window cannot be used as a command to purge a class of cached data.
    /// ```
    /// use veriq_desktop_contract::Retention;
    /// let policy = Retention {
    ///     metadata_days: 365,
    ///     bundle_days: 90,
    ///     raw_success_days: 7,
    ///     raw_failure_days: 30,
    ///     batch_size: 25,
    /// };
    /// assert!(policy.valid());
    /// assert!(!Retention { raw_success_days: 0, ..policy }.valid());
    /// assert!(!Retention { batch_size: 101, ..policy }.valid());
    /// ```
    pub fn valid(&self) -> bool {
        (1..=100).contains(&self.batch_size)
            && [
                self.metadata_days,
                self.bundle_days,
                self.raw_success_days,
                self.raw_failure_days,
            ]
            .iter()
            .all(|day| (1..=3650).contains(day))
    }
}

/// Selected offline verification key. The profile lock serializes revocation,
/// key rotation and use. A revoked pin cannot fall back to an operator file.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineTrust {
    pub server: String,
    pub workspace: String,
    pub device: String,
    pub user: String,
    /// Identify the issuer selected for this profile, independently of its current key bytes.
    pub issuer: String,
    /// A positive profile revision distinguishes configured trust from an uninitialized record.
    pub revision: u64,
    /// Bind the selected key bytes to the value checked against the revocation set.
    pub fingerprint: String,
    /// A missing key preserves a revoked selection on disk. Deleting the record would re-enable the
    /// operator-file fallback.
    pub key: Option<String>,
    /// Remember retired fingerprints across later issuer changes so an older key cannot silently become
    /// trusted again.
    pub revoked: std::collections::BTreeSet<String>,
}

impl OfflineTrust {
    /// Resolve this basename beneath the selected profile while its lock is held.
    pub const FILE: &'static str = "offline-issuer.json";
    /// Reject oversized trust records using file metadata before decoding their key history.
    pub const MAX: u64 = 80 * 1024;
    /// Check that a persisted selection belongs to the active, initialized profile. A match says nothing
    /// about whether the key remains usable. Callers still need the key, a matching fingerprint and the
    /// revocation check.
    pub fn matches(&self, server: &str, workspace: &str, device: &str, user: &str) -> bool {
        self.server == server
            && self.workspace == workspace
            && self.device == device
            && self.user == user
            && self.revision > 0
    }
}
