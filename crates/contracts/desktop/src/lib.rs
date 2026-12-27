//! Repository-independent wire types for the local report and cache maintenance interfaces.
pub mod agent_reply;
pub mod offline;

use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use uuid::Uuid;

#[derive(Serialize, Deserialize, PartialEq, Eq, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Operation {
    HistoryPage,
    RunPage,
    ReportHeader,
    CasesPage,
    ReportDisplay,
    ReportEvents,
    ArtifactPage,
    AuditPage,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Read {
    pub workspace_id: Uuid,
    pub operation: Operation,
    pub run_id: Option<Uuid>,
    pub attempt_id: Option<Uuid>,
    pub after_sequence: Option<u64>,
    pub query: Option<Query>,
}
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Query {
    pub page: Option<u32>,
    pub size: Option<u32>,
    pub q: Option<String>,
    pub sort: Option<String>,
    pub state: Option<String>,
    pub upload_state: Option<String>,
    pub states: Option<String>,
    pub sources: Option<String>,
    pub outcomes: Option<String>,
    #[serde(default, with = "veriq_clock::option")]
    pub from: Option<OffsetDateTime>,
    #[serde(default, with = "veriq_clock::option")]
    pub to: Option<OffsetDateTime>,
    pub status: Option<String>,
    pub case_execution_id: Option<Uuid>,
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
fn list(value: &Option<String>, allowed: &[&str]) -> bool {
    value.as_ref().is_none_or(|s| {
        let mut seen = std::collections::HashSet::new();
        s.split(',').all(|v| allowed.contains(&v) && seen.insert(v))
    })
}
impl Query {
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
    pub fn valid(&self, workspace: &str) -> bool {
        use Operation::*;
        let op = self.operation;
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
    pub metadata_days: u32,
    pub bundle_days: u32,
    pub raw_success_days: u32,
    pub raw_failure_days: u32,
    pub batch_size: u32,
}

impl Retention {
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
    pub issuer: String,
    pub revision: u64,
    pub fingerprint: String,
    pub key: Option<String>,
    pub revoked: std::collections::BTreeSet<String>,
}

impl OfflineTrust {
    pub const FILE: &'static str = "offline-issuer.json";
    pub const MAX: u64 = 80 * 1024;
    pub fn matches(&self, server: &str, workspace: &str, device: &str, user: &str) -> bool {
        self.server == server
            && self.workspace == workspace
            && self.device == device
            && self.user == user
            && self.revision > 0
    }
}
