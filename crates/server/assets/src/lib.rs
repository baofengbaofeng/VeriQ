//! Asset authoring and quality operations for an authenticated workspace transaction.
//! Inputs are bounded and typed again here, regardless of the calling transport.

mod authoring;
pub mod execution;
pub use authoring::{editor_hash, portable, preflight, validate_adapter, validate_draft};
mod datasets;
pub use datasets::{
    http::{Prepared as PreparedPreview, Preview as HttpPreview},
    public_field,
};
mod import;
pub use import::{File as Attachment, matches_location, selected_text};
pub use quality::{Attachments, open_defect, select_retest};
pub use requirements::{attachment, requirement_source};

/// Check a symbolic key before using it to identify a resource. The first byte must be an uppercase
/// ASCII letter or underscore. Later positions also admit digits, periods and hyphens. Enforce the
/// storage limit without trimming or changing case.
/// Keep identifier validation separate from display-name validation.
/// ```
/// use veriq_assets::valid_resource_key;
/// assert!(valid_resource_key("_PAYMENTS.V2-RETRY"));
/// assert!(!valid_resource_key("2PAYMENTS"));
/// assert!(!valid_resource_key("PAYMENTS "));
/// assert!(valid_resource_key(&"A".repeat(160)));
/// assert!(!valid_resource_key(&"A".repeat(161)));
/// ```
pub fn valid_resource_key(key: &str) -> bool {
    (1..=160).contains(&key.len())
        && key.bytes().enumerate().all(|(i, c)| {
            c.is_ascii_uppercase()
                || c == b'_'
                || (i > 0 && (c.is_ascii_digit() || matches!(c, b'.' | b'-')))
        })
}
mod quality;
pub use quality::create_assignment;
mod requirements;
mod versions;
pub use datasets::pools::evidence::Policy as DatabasePolicy;
pub use versions::{
    assistant_file, config_fingerprint, connection_secret, model_key, open_config,
    open_upload_chunk, resolve, seal_assistant_file, seal_config, seal_connection, seal_model_key,
    seal_upload_chunk,
};

/// Aggregate registry size and in-flight reads. Never expose source labels.
pub fn source_pool_occupancy() -> (usize, usize) {
    datasets::pools::occupancy()
}

use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sqlx::Row;
use sqlx_mysql::MySqlConnection;
use std::time::Duration;
use uuid::Uuid;

/// Safe transport error. Raw SQL and connector errors can contain sensitive fields.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{code}")]
pub struct AssetError {
    /// Stable identifier for client localization and auditing.
    pub code: &'static str,
    /// Suggested HTTP response code for the API adapter.
    pub status: u16,
}
type Result<T> = std::result::Result<T, AssetError>;
const fn bad(code: &'static str) -> AssetError {
    AssetError { code, status: 400 }
}
const fn conflict(code: &'static str) -> AssetError {
    AssetError { code, status: 409 }
}
const STALE: AssetError = conflict("REVISION_CONFLICT");
const MISSING: AssetError = AssetError {
    code: "ASSET_NOT_FOUND",
    status: 404,
};
const INVALID: AssetError = bad("INVALID_ASSET_INPUT");
const FORBIDDEN: AssetError = AssetError {
    code: "ASSET_FORBIDDEN",
    status: 403,
};

impl From<sqlx::Error> for AssetError {
    /// Map lookup and uniqueness failures to stable domain errors. Keep connector messages and
    /// constraint details inside the storage boundary even when the failure has no more specific
    /// mapping.
    fn from(err: sqlx::Error) -> Self {
        match err {
            sqlx::Error::RowNotFound => MISSING,
            sqlx::Error::Database(e) if e.is_unique_violation() => STALE,
            _ => Self {
                code: "ASSET_STORAGE_ERROR",
                status: 500,
            },
        }
    }
}

fn parse<T: DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| INVALID)
}

/// Limit free text by Unicode scalar count, preserving intentional surrounding whitespace. Reject a
/// whitespace-only value or an embedded NUL before passing text to storage.
fn readable(value: &str, max: usize) -> Result<()> {
    if value.trim().is_empty() || value.contains('\0') || value.chars().count() > max {
        return Err(INVALID);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Id {
    id: Uuid,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
/// Pair the public resource identifier with the revision observed by its editor. The write path must
/// compare that revision with current state in the mutation transaction.
struct Change {
    id: Uuid,
    expected_revision: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    #[serde(default = "first")]
    page: i64,
    #[serde(default = "default_size")]
    size: i64,
    #[serde(default)]
    q: String,
}
fn first() -> i64 {
    1
}
fn default_size() -> i64 {
    25
}
impl Page {
    /// Bound both pagination factors before multiplication. The query budget counts UTF-8 bytes, unlike
    /// the character-based limits used for user-visible text.
    fn offset(&self) -> Result<i64> {
        if !(1..=1_000_000).contains(&self.page)
            || !(1..=100).contains(&self.size)
            || self.q.len() > 512
        {
            return Err(INVALID);
        }
        Ok((self.page - 1) * self.size)
    }
}

/// Carry the authenticated workspace and actor alongside the borrowed connection. Domain operations
/// share the caller’s transaction, including any receipt and audit writes.
struct Context<'a> {
    tx: &'a mut MySqlConnection,
    workspace: i64,
    actor: i64,
}

impl Context<'_> {
    /// Resolve a public ID only inside this workspace and omit deleted publications. A missing mapping
    /// is reported through the same error path as an unknown ID.
    async fn publication(&mut self, id: Uuid) -> Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT id FROM veriq_publications WHERE workspace_id=? AND public_id=? AND deleted=0",
        )
        .bind(self.workspace)
        .bind(id.to_string())
        .fetch_one(&mut *self.tx)
        .await?)
    }
}

/// Prepare operator-approved external data and parse documents after authorization, outside SQL.
/// The caller must reauthorize in the write transaction and never accept prepared input on the wire.
pub async fn prepare(workspace: i64, action: &str, input: Value) -> Result<Value> {
    static PARSERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    match action {
        "import-requirement" => {
            // Reject excess imports immediately. Waiting for parser capacity would keep an unbounded
            // queue of uploaded documents alive in request tasks.
            let permit = PARSERS.try_acquire().map_err(|_| AssetError {
                code: "IMPORT_BUSY",
                status: 429,
            })?;
            // The timeout bounds the caller’s wait. A blocking parser can continue after its task
            // handle is dropped, so the parser must retain its permit until it actually exits.
            let task = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                import::prepare_import(input)
            });
            tokio::time::timeout(Duration::from_secs(5), task)
                .await
                .map_err(|_| bad("IMPORT_LIMIT"))?
                .map_err(|_| bad("INVALID_DOCUMENT"))?
        }
        "check-dataset" | "preview-dataset" => datasets::inspect(workspace, action, input).await,
        "import-dataset" => datasets::external(workspace, input).await,
        _ => Ok(input),
    }
}

/// Check the same dependency graph before requesting review as when sealing a publication.
pub async fn validate_dependencies(
    tx: &mut MySqlConnection,
    workspace: i64,
    actor: i64,
    ids: &[Uuid],
) -> Result<()> {
    Context {
        tx,
        workspace,
        actor,
    }
    .closure(ids, None)
    .await?;
    Ok(())
}

/// Seal a prevalidated publication and the resolved version closure in the same transaction.
/// Return the ordered frozen payload for the execution inventory. Secrets never enter this array.
pub async fn seal(
    tx: &mut MySqlConnection,
    workspace: i64,
    actor: i64,
    publication: i64,
    dependencies: &[String],
) -> Result<Value> {
    Context {
        tx,
        workspace,
        actor,
    }
    .seal(publication, dependencies)
    .await
}

/// Execute one prepared operation. The caller must roll back on every error, including audit failure.
/// Only actions with the explicit get- and list- prefixes may run with the view grant.
pub async fn dispatch(
    tx: &mut MySqlConnection,
    workspace: i64,
    actor: i64,
    action: &str,
    input: Value,
) -> Result<Value> {
    let mut ctx = Context {
        tx,
        workspace,
        actor,
    };
    match action {
        "import-requirement" => ctx.requirement(parse(input)?).await,
        "link-case" => ctx.link(parse(input)?).await,
        "unlink-case" => ctx.unlink(parse(input)?).await,
        "get-trace" => ctx.trace(parse(input)?).await,
        "get-source" | "get-attachment" => {
            ctx.download(parse(input)?, action == "get-source").await
        }
        "save-version" => ctx.save(parse(input)?).await,
        "get-version" => ctx.detail(parse(input)?).await,
        "list-versions" => ctx.versions(parse(input)?).await,
        "rotate-credential" => ctx.rotate(parse(input)?).await,
        // Consume the observation prepared outside the transaction. Issuing a second external read here
        // could both lengthen lock ownership and report a different set of rows.
        "check-dataset" | "preview-dataset" => Ok(datasets::observed(parse(input)?)),
        "import-dataset" => ctx.save_import(parse(input)?).await,
        "get-precheck" => datasets::precheck(parse(input)?),
        "copy-table" => ctx.copy(parse(input)?).await,
        "replace-table" => ctx.replace(parse(input)?).await,
        "get-table" => ctx.preview(parse(input)?).await,
        "freeze-table" => ctx.freeze(parse(input)?).await,
        "assign-manual" => ctx.assign(parse(input)?).await,
        "record-step" => ctx.record(parse(input)?).await,
        "complete-manual" => ctx.complete(parse(input)?).await,
        "get-manual" => ctx.manual(parse(input)?).await,
        "list-manual" | "list-defects" => ctx.cases(parse(input)?, action == "list-manual").await,
        "open-defect" => ctx.open(parse(input)?).await,
        "record-retest" => ctx.retest(parse(input)?).await,
        "get-defect" => ctx.defect(parse(input)?).await,
        "get-dashboard" => ctx.dashboard(parse(input)?).await,
        _ => Err(MISSING),
    }
}
