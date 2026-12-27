//! Private model turns and reviewable writes shared by HTTP and MCP.
mod approval;
pub use approval::review_mcp;
mod generation;
mod model;
pub fn valid_providers(raw: &str) -> bool {
    model::parse_providers(raw).is_ok()
}
mod turns;

use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{MySqlConnection, MySqlPool, Row, query, query_scalar};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, thiserror::Error, PartialEq, Eq)]
#[error("{code}")]
pub struct IntelligenceError {
    pub code: &'static str,
    pub status: u16,
}

type Result<T> = std::result::Result<T, IntelligenceError>;
const fn error(status: u16, code: &'static str) -> IntelligenceError {
    IntelligenceError { status, code }
}
const INVALID: IntelligenceError = error(400, "INVALID_AI_REQUEST");
const FORBIDDEN: IntelligenceError = error(403, "AI_FORBIDDEN");
const MISSING: IntelligenceError = error(404, "AI_NOT_FOUND");
const STALE: IntelligenceError = error(409, "AI_REVISION_CHANGED");
const STORAGE: IntelligenceError = error(503, "AI_STORAGE_FAILURE");

impl From<sqlx::Error> for IntelligenceError {
    fn from(e: sqlx::Error) -> Self {
        match e {
            sqlx::Error::RowNotFound => MISSING,
            sqlx::Error::Database(e) if e.is_unique_violation() => STALE,
            _ => STORAGE,
        }
    }
}

fn hash(data: impl AsRef<[u8]>) -> Vec<u8> {
    Sha256::digest(data).to_vec()
}
fn parse<T: DeserializeOwned>(v: Value) -> Result<T> {
    serde_json::from_value(v).map_err(|_| INVALID)
}
fn check(valid: bool, e: IntelligenceError) -> Result<()> {
    if valid { Ok(()) } else { Err(e) }
}
fn text(value: &str, limit: usize) -> Result<()> {
    check(
        !value.trim().is_empty() && value.chars().count() <= limit && !value.contains('\0'),
        INVALID,
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

#[derive(Clone, Copy)]
struct Actor {
    w: i64,
    user: i64,
    revision: i64,
    admin: bool,
    web: bool,
    grant: Option<i64>,
}

impl Actor {
    async fn audit(self, db: &mut MySqlConnection, operation: &str, target: &str) -> Result<()> {
        let id = Uuid::new_v4().to_string();
        query("INSERT INTO veriq_audit_events(workspace_id,public_id,actor,operation,request_key,target,\
                created_by,updated_by)
            VALUES(?,?,?,?,?,?,?,?)").bind(self.w).bind(&id).bind(self.user.to_string()).bind(operation)
            .bind(&id).bind(target).bind(self.user).bind(self.user).execute(db).await?;
        Ok(())
    }
}

async fn authorize(db: &mut MySqlConnection, token: &[u8], w: i64, user: i64) -> Result<Actor> {
    let row=query("SELECT m.permissions,m.revision,s.csrf_hash FROM veriq_sessions s
        JOIN veriq_accounts a ON a.id=s.account_id AND a.deleted=0
        LEFT JOIN veriq_account_security sec ON sec.account_id=a.id
        JOIN veriq_effective_memberships m ON m.account_id=a.id AND m.deleted=0
        JOIN veriq_workspaces w ON w.id=m.workspace_id AND w.deleted=0
        WHERE IFNULL(sec.disabled,0)=0 AND s.token_hash=? AND s.account_id=? AND m.workspace_id=?
        AND s.expires_at>UTC_TIMESTAMP(6) AND s.deleted=0 AND JSON_CONTAINS(m.permissions,JSON_QUOTE('edit')) \
            FOR SHARE")
        .bind(token).bind(user).bind(w).fetch_optional(db).await?.ok_or(FORBIDDEN)?;
    Ok(Actor {
        w,
        user,
        revision: row.get("revision"),
        admin: row
            .get::<Value, _>("permissions")
            .as_array()
            .is_some_and(|p| p.iter().any(|v| v == "manage_workspace")),
        web: row.get::<Option<Vec<u8>>, _>("csrf_hash").is_some(),
        grant: None,
    })
}

/// The HTTP adapter validates Origin and CSRF before handing over a hashed session token.
/// Membership and all object permissions are checked again in the committing transaction.
pub async fn dispatch(
    pool: &MySqlPool,
    token_hash: Vec<u8>,
    workspace: i64,
    actor: i64,
    action: &str,
    input: Value,
) -> Result<Value> {
    dispatch_tracked(pool, token_hash, workspace, actor, action, input, ()).await
}

/// Keep the caller's admission alive until detached model settlement ends.
pub async fn dispatch_tracked(
    pool: &MySqlPool,
    token_hash: Vec<u8>,
    workspace: i64,
    actor: i64,
    action: &str,
    input: Value,
    admission: impl Send + 'static,
) -> Result<Value> {
    let mut tx = pool.begin().await?;
    let a = authorize(&mut tx, &token_hash, workspace, actor).await?;
    let mut pending = None;
    let result = match action {
        "grant-mcp" | "revoke-mcp" | "approval" | "decide" | "propose" | "apply" => {
            approval::command(&mut tx, a, action, input).await?
        }
        "save-generated-case" => generation::save(&mut tx, a, input).await?,
        _ => turns::command(&mut tx, a, action, input, &mut pending).await?,
    };
    tx.commit().await?;
    // The client owns delivery only. A dropped response must not cancel settlement.
    if let Some(task) = pending {
        let pool = pool.clone();
        tokio::spawn(async move {
            let _admission = admission;
            if task.execute(&pool, a, &token_hash).await.is_err() {
                tracing::error!(target:"veriq",event="model.settlement_failed",workspace_id=workspace);
            }
        });
    }
    Ok(result)
}

/// Dedicated stdio grants cannot confirm their own proposals or read private conversation history.
pub async fn mcp(pool: &MySqlPool, token: &str, action: &str, input: Value) -> Result<Value> {
    check(
        matches!(action, "propose" | "apply" | "approval"),
        FORBIDDEN,
    )?;
    let mut tx = pool.begin().await?;
    let row = query(
        "SELECT g.id,g.workspace_id,g.created_by,g.membership_revision,w.public_id AS workspace FROM veriq_mcp_grants g
        JOIN veriq_accounts a ON a.id=g.created_by AND a.deleted=0
        LEFT JOIN veriq_account_security sec ON sec.account_id=a.id
        JOIN veriq_workspaces w ON w.id=g.workspace_id AND w.deleted=0
        JOIN veriq_effective_memberships m ON m.workspace_id=w.id AND m.account_id=a.id AND m.deleted=0
        WHERE IFNULL(sec.disabled,0)=0 AND g.token_hash=? AND g.deleted=0 AND g.expires_at>UTC_TIMESTAMP(6)
        AND JSON_CONTAINS(m.permissions,JSON_QUOTE('edit')) AND g.membership_revision=m.revision FOR SHARE",
    )
    .bind(hash(token))
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(FORBIDDEN)?;
    let actor = Actor {
        w: row.get("workspace_id"),
        user: row.get("created_by"),
        revision: row.get("membership_revision"),
        grant: Some(row.get("id")),
        admin: false,
        web: false,
    };
    let mut result = approval::command(&mut tx, actor, action, input).await?;
    if matches!(action, "propose" | "approval") {
        let workspace = row.get::<String, _>("workspace");
        let operation = result["id"].as_str().ok_or(STORAGE)?;
        result["reviewPath"] = json!(format!(
            "/integrations/mcp/review?workspaceId={workspace}&operationId={operation}"
        ));
    }
    tx.commit().await?;
    Ok(result)
}
