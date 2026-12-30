//! Membership, invitation and non-interactive access checks for the authenticated control plane.
//! All grant mutations run in the caller's audit transaction. Redemption owns its transaction.

mod membership;
/// Validate externally issued employee grants and bind them to a local account under the current
/// workspace membership.
pub mod oauth;
mod redemption;
pub use membership::change_membership;
pub use redemption::{accept_for_account, redeem, register_invited};

use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{MySqlConnection as Db, Row, query, query_scalar};
use uuid::Uuid;

/// Transport-safe errors deliberately avoid returning credentials or account lookup details.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{code}")]
pub struct IdentityError {
    /// Stable machine-readable reason for the rejected operation.
    pub code: &'static str,
    /// Suggested status for an HTTP caller of the domain API.
    pub status: u16,
}
type Result<T> = std::result::Result<T, IdentityError>;
const INVALID: IdentityError = IdentityError {
    code: "INVALID_IDENTITY_INPUT",
    status: 422,
};
const DENIED: IdentityError = IdentityError {
    code: "IDENTITY_DENIED",
    status: 403,
};
const CONFLICT: IdentityError = IdentityError {
    code: "IDENTITY_CONFLICT",
    status: 409,
};
const MISSING: IdentityError = IdentityError {
    code: "IDENTITY_NOT_FOUND",
    status: 404,
};
const UNAVAILABLE: IdentityError = IdentityError {
    code: "IDENTITY_UNAVAILABLE",
    status: 503,
};

// A duplicate identity is a recoverable domain conflict. Other database failures must stay
// distinguishable from a missing account so callers cannot mistake an outage for a new registration
// opportunity.
impl From<sqlx::Error> for IdentityError {
    fn from(err: sqlx::Error) -> Self {
        match err {
            sqlx::Error::RowNotFound => MISSING,
            sqlx::Error::Database(e) if e.is_unique_violation() => CONFLICT,
            _ => UNAVAILABLE,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Invite {
    email: String,
    role: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    account_id: Uuid,
    expected_revision: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    account_id: Uuid,
    expected_revision: i64,
    role: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Revoke {
    id: Uuid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateService {
    name: String,
    scopes: Vec<String>,
    expires_in_hours: i64,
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

/// Convert the selected operation's request before applying domain checks. The request structs reject
/// extra fields so a caller cannot supply its own issuer, workspace or account attributes.
fn parse<T: DeserializeOwned>(input: Value) -> Result<T> {
    serde_json::from_value(input).map_err(|_| INVALID)
}

/// Canonical interactive email. Service principals have a reserved namespace.
/// Validate the ASCII mailbox before normalizing case. Whitespace is rejected at submission, and
/// subaddress tags remain significant when finding an existing employee. The result is the lookup
/// identity used by both invitations and registration.
/// Canonicalization preserves the tag while rejecting surrounding whitespace and the CI namespace.
/// ```
/// use veriq_identity::email;
/// assert_eq!(email("Ops+EU@Example.ORG").unwrap(), "ops+eu@example.org");
/// assert_ne!(email("ops@example.org"), email("ops+eu@example.org"));
/// for input in [" ops@example.org", "ops@ci.veriq.invalid", "ops@invalid"] {
///     assert_eq!(email(input).unwrap_err().code, "INVALID_IDENTITY_INPUT");
/// }
/// ```
pub fn email(input: &str) -> Result<String> {
    let (local, domain) = input.split_once('@').ok_or(INVALID)?;
    if local.is_empty()
        || local.len() > 64
        || input.len() > 254
        || !input.is_ascii()
        || input
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
        || local.starts_with('.')
        || local.ends_with('.')
        || local.contains("..")
        || !local
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
        || !domain.contains('.')
        || domain.eq_ignore_ascii_case("ci.veriq.invalid")
        || domain.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return Err(INVALID);
    }
    Ok(input.to_ascii_lowercase())
}

/// Restrict ordinary grants to non-owner roles. Changes that can confer ownership must pass the separate
/// employee membership checks for both the actor and the target.
fn role(input: &str) -> Result<&str> {
    if matches!(input, "ADMIN" | "EDITOR" | "EXECUTOR" | "VIEWER") {
        Ok(input)
    } else {
        Err(INVALID)
    }
}

/// Give the recipient a recognizable credential type at issuance. Persist its digest in the lookup table
/// so subsequent list operations cannot reconstruct the returned secret.
fn token(prefix: &str) -> String {
    format!(
        "{prefix}{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    )
}

fn digest(value: &str) -> Vec<u8> {
    Sha256::digest(value.as_bytes()).to_vec()
}

/// Resolve member-management authority from the live permission projection. The returned membership
/// revision binds an issued link to this specific grant, including when an administrator later loses and
/// regains the same role.
async fn require_admin(db: &mut Db, w: i64, actor: i64) -> Result<i64> {
    query_scalar(
        "SELECT m.revision FROM veriq_effective_memberships m JOIN veriq_accounts a ON a.id=m.account_id
        JOIN veriq_workspaces w ON w.id=m.workspace_id WHERE m.workspace_id=? AND m.account_id=?
        AND m.deleted=0 AND w.deleted=0 AND a.deleted=0 AND JSON_CONTAINS(m.permissions,\
                JSON_QUOTE('manage_members')) AND NOT EXISTS(SELECT 1 FROM veriq_account_security s WHERE \
                s.account_id=a.id AND s.disabled=1 FOR SHARE) FOR SHARE",
    )
    .bind(w)
    .bind(actor)
    .fetch_optional(db)
    .await?
    .ok_or(DENIED)
}

/// Lock the employee selected by public ID and displayed revision. Exclude every membership associated
/// with a CI token, including historical tokens, and prevent self-edits or owner changes through this
/// path.
async fn target(
    db: &mut Db,
    w: i64,
    actor: i64,
    request: Target,
) -> Result<(i64, i64, String, String)> {
    let row=query("SELECT m.id,m.account_id,m.revision,m.role,a.email FROM veriq_memberships m
        JOIN veriq_accounts a ON a.id=m.account_id WHERE m.workspace_id=? AND a.public_id=? AND m.deleted=0
        AND a.deleted=0 AND NOT EXISTS(SELECT 1 FROM veriq_ci_tokens c WHERE c.membership_id=m.id) FOR UPDATE")
        .bind(w).bind(request.account_id.to_string()).fetch_one(db).await?;
    let uid: i64 = row.try_get("account_id")?;
    if uid == actor || row.try_get::<&str, _>("role")? == "OWNER" {
        return Err(DENIED);
    }
    if row.try_get::<i64, _>("revision")? != request.expected_revision {
        return Err(CONFLICT);
    }
    Ok((
        row.try_get("id")?,
        uid,
        row.try_get("email")?,
        row.try_get("role")?,
    ))
}

// A workspace administrator must never take over an employee from another workspace.
// This recovery path excludes administrators, service accounts and shared accounts.
async fn recoverable(db: &mut Db, w: i64, uid: i64, revision: i64) -> Result<()> {
    if query(
        "SELECT a.id FROM veriq_accounts a LEFT JOIN veriq_account_profiles p ON p.account_id=a.id
          LEFT JOIN veriq_account_security s ON s.account_id=a.id WHERE a.id=? AND a.deleted=0
          AND IFNULL(s.disabled,0)=0 AND IFNULL(p.system_admin,0)=0 FOR SHARE",
    )
    .bind(uid)
    .fetch_optional(&mut *db)
    .await?
    .is_none()
    {
        return Err(DENIED);
    }
    // Inspect every active membership for this account before authorizing recovery. Filtering to the
    // caller's workspace in SQL would hide the very second membership that makes this reset unsafe.
    let memberships: Vec<(i64, i64, String)> = sqlx::query_as(
        "SELECT workspace_id,revision,role FROM veriq_memberships
        WHERE account_id=? AND deleted=0 FOR UPDATE",
    )
    .bind(uid)
    .fetch_all(db)
    .await?;
    match memberships.as_slice() {
        [(workspace, rev, r)]
            if *workspace == w
                && *rev == revision
                && matches!(r.as_str(), "VIEWER" | "EXECUTOR" | "EDITOR") =>
        {
            Ok(())
        }
        _ => Err(DENIED),
    }
}

/// Share the live issuer and replay checks with the headless identity endpoint.
/// The console explicitly advertises a single-use, seven-day invitation.
/// Issue within the caller's transaction. The returned token is available only to the issuer for
/// handoff. Keep it out of audit payloads, logs and subsequent directory projections.
pub async fn invite_from_console(
    db: &mut Db,
    w: i64,
    actor: i64,
    email: &str,
    role: &str,
) -> Result<Value> {
    let revision = require_admin(db, w, actor).await?;
    issue(
        db,
        w,
        actor,
        revision,
        Some(168),
        json!({"email":email,"role":role}),
    )
    .await
}

/// Issue a link scoped to one workspace, email and purpose. Invitation lifetimes are selected by the
/// entry point. Resets last one hour and also capture the target revision that must remain current at
/// redemption.
async fn issue(
    db: &mut Db,
    w: i64,
    actor: i64,
    issuer: i64,
    invitation_hours: Option<i64>,
    input: Value,
) -> Result<Value> {
    let (purpose, email, role, target_revision, hours) = if let Some(hours) = invitation_hours {
        let request: Invite = parse(input)?;
        let email = email(&request.email)?;
        role(&request.role)?;
        // A suspended membership is still an existing relationship. Only the suspension matching the
        // current membership revision blocks an invitation to an otherwise removed member.
        let member: Option<i64> = query_scalar(
            "SELECT m.id FROM veriq_memberships m JOIN veriq_accounts a ON a.id=m.account_id
            WHERE m.workspace_id=? AND a.email=? AND (m.deleted=0 OR EXISTS(SELECT 1 FROM \
                    veriq_membership_suspensions ms
            WHERE ms.membership_id=m.id AND ms.workspace_id=m.workspace_id AND ms.revision=m.revision AND \
                    ms.deleted=0 FOR SHARE)) FOR SHARE",
        )
        .bind(w)
        .bind(&email)
        .fetch_optional(&mut *db)
        .await?;
        if member.is_some() {
            return Err(CONFLICT);
        }
        ("INVITE", email, request.role, None, hours)
    } else {
        let request: Target = parse(input)?;
        let revision = request.expected_revision;
        let (_, uid, email, role) = target(db, w, actor, request).await?;
        recoverable(db, w, uid, revision).await?;
        ("RESET", email, role, Some(revision), 1)
    };
    // Retire the previous unconsumed link in the same transaction as its replacement. Keep the purpose
    // predicate so issuing an invitation does not cancel a different recovery flow.
    query("UPDATE veriq_access_links SET deleted=1,updated_by=? WHERE workspace_id=? AND email=? AND purpose=?
        AND consumed_at IS NULL AND deleted=0")
        .bind(actor).bind(w).bind(&email).bind(purpose).execute(&mut *db).await?;
    let id = Uuid::new_v4();
    let code = token("vq_link_");
    query(
        "INSERT INTO veriq_access_links (workspace_id,public_id,purpose,email,role,token_hash,expires_at,
        issuer_revision,target_revision,created_by,updated_by)
        VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL ? HOUR,?,?,?,?)",
    )
    .bind(w)
    .bind(id.to_string())
    .bind(purpose)
    .bind(email)
    .bind(role)
    .bind(digest(&code))
    .bind(hours)
    .bind(issuer)
    .bind(target_revision)
    .bind(actor)
    .bind(actor)
    .execute(db)
    .await?;
    Ok(json!({"id":id,"token":code,"expiresInHours":hours}))
}

/// Apply a role change or removal after the target checks have locked the current revision. Reject
/// unchanged grants so a redundant request cannot invalidate an unrelated outstanding link.
async fn edit(
    db: &mut Db,
    w: i64,
    actor: i64,
    request: Target,
    new_role: Option<&str>,
) -> Result<Value> {
    let revision = request.expected_revision;
    let public = request.account_id;
    let (id, _, _, current) = target(db, w, actor, request).await?;
    if new_role == Some(&current) {
        return Err(CONFLICT);
    }
    query("UPDATE veriq_memberships SET role=COALESCE(?,role),deleted=?,revision=revision+1,updated_by=? WHERE id=?")
        .bind(new_role).bind(new_role.is_none()).bind(actor).bind(id).execute(db).await?;
    Ok(json!({"accountId":public,"revision":revision+1,"removed":new_role.is_none()}))
}

/// Define the complete CI action vocabulary shared by issuance and use. Adding a domain endpoint does
/// not automatically make it callable by service credentials.
fn scope(action: &str) -> bool {
    matches!(action, "trigger" | "poll" | "cancel")
}

/// Create the non-interactive account, its workspace membership and its scoped credential together. The
/// caller must commit before handing out the secret, and must roll back all three records on failure.
async fn create_service(db: &mut Db, w: i64, actor: i64, request: CreateService) -> Result<Value> {
    if request.name.trim().is_empty()
        || request.name.chars().count() > 100
        || !(1..=2160).contains(&request.expires_in_hours)
        || request.scopes.is_empty()
        || request.scopes.len() > 3
        || request
            .scopes
            .iter()
            .enumerate()
            .any(|(index, s)| !scope(s) || request.scopes[..index].contains(s))
    {
        return Err(INVALID);
    }
    let uid = Uuid::new_v4();
    // Interactive authentication requires a valid Argon2 PHC string. No password hash exists
    // for a service principal, and reserved addresses cannot be used for invitation or reset.
    let account = query(
        "INSERT INTO veriq_accounts(public_id,email,password_hash,created_by,updated_by)
        VALUES (?,?,'SERVICE_DISABLED',?,?)",
    )
    .bind(uid.to_string())
    .bind(format!("{uid}@ci.veriq.invalid"))
    .bind(actor)
    .bind(actor)
    .execute(&mut *db)
    .await?
    .last_insert_id();
    // The membership supplies a principal for normal run ownership checks. The token's action list
    // further restricts that principal on each CI request.
    let membership = query(
        "INSERT INTO veriq_memberships(workspace_id,account_id,role,created_by,updated_by)
        VALUES (?,?,'EDITOR',?,?)",
    )
    .bind(w)
    .bind(account)
    .bind(actor)
    .bind(actor)
    .execute(&mut *db)
    .await?
    .last_insert_id();
    let id = Uuid::new_v4();
    let credential = token("vq_ci_");
    query("INSERT INTO veriq_ci_tokens(workspace_id,public_id,membership_id,name,token_hash,scopes,expires_at,
        created_by,updated_by) VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL ? HOUR,?,?)")
        .bind(w).bind(id.to_string()).bind(membership).bind(request.name).bind(digest(&credential))
        .bind(json!(request.scopes)).bind(request.expires_in_hours).bind(actor).bind(actor).execute(db).await?;
    Ok(json!({"id":id,"accountId":uid,"token":credential,"scopes":request.scopes}))
}

/// Disable a service credential and its dedicated membership atomically. For access links only
/// unconsumed grants can be revoked. Revocation cannot undo an already accepted membership or reset.
async fn revoke(db: &mut Db, w: i64, actor: i64, request: Revoke, service: bool) -> Result<Value> {
    let sql = if service {
        "UPDATE veriq_ci_tokens c JOIN veriq_memberships m ON c.membership_id=m.id AND c.workspace_id=m.workspace_id
        SET c.deleted=1,m.deleted=1,m.revision=m.revision+1,c.updated_by=?,m.updated_by=?
        WHERE c.workspace_id=? AND c.public_id=? AND c.deleted=0"
    } else {
        "UPDATE veriq_access_links SET deleted=1,updated_by=?
        WHERE workspace_id=? AND public_id=? AND consumed_at IS NULL AND deleted=0"
    };
    let update = query(sql).bind(actor);
    let update = if service { update.bind(actor) } else { update };
    let changed = update
        .bind(w)
        .bind(request.id.to_string())
        .execute(db)
        .await?;
    if changed.rows_affected() == 0 {
        return Err(MISSING);
    }
    Ok(json!({"id":request.id,"revoked":true}))
}

/// Expose separate service and employee projections. The filter is reused for totals and page contents
/// so that excluding service principals does not leave gaps in employee pagination.
async fn list(db: &mut Db, w: i64, page: Page, services: bool) -> Result<Value> {
    if !(1..=1_000_000).contains(&page.page)
        || !(1..=100).contains(&page.size)
        || page.q.len() > 512
    {
        return Err(INVALID);
    }
    let (projection, filter) = if services {
        (
            "SELECT JSON_OBJECT('id',c.public_id,'name',c.name,'scopes',c.scopes,
        'expiresAt',DATE_FORMAT(c.expires_at,'%Y-%m-%dT%H:%i:%s.%fZ'))",
            " FROM veriq_ci_tokens c WHERE c.workspace_id=? AND c.deleted=0 AND LOCATE(LOWER(?),LOWER(c.name))>0",
        )
    } else {
        ("SELECT JSON_OBJECT('accountId',a.public_id,'email',a.email,'role',c.role,'revision',c.revision)",
        " FROM veriq_memberships c JOIN veriq_accounts a ON a.id=c.account_id WHERE c.workspace_id=? AND c.deleted=0
        AND a.deleted=0 AND LOCATE(LOWER(?),a.email)>0 AND NOT EXISTS(
            SELECT 1 FROM veriq_ci_tokens service WHERE service.membership_id=c.id)")
    };
    let total: i64 = query_scalar(&format!("SELECT COUNT(*){filter}"))
        .bind(w)
        .bind(&page.q)
        .fetch_one(&mut *db)
        .await?;
    let items: Vec<Value> = query_scalar(&format!(
        "{projection}{filter} ORDER BY c.id DESC LIMIT ? OFFSET ?"
    ))
    .bind(w)
    .bind(&page.q)
    .bind(page.size)
    .bind((page.page - 1) * page.size)
    .fetch_all(db)
    .await?;
    Ok(json!({"items":items,"page":page.page,"size":page.size,"total":total}))
}

/// Run admin-only workspace operations on the caller's current authorization and audit connection.
/// Pass the authenticated account and workspace separately from the client payload. The transaction
/// owner is responsible for the audit event and for withholding any issued credential until commit.
pub async fn dispatch(
    db: &mut Db,
    workspace: i64,
    actor: i64,
    action: &str,
    input: Value,
) -> Result<Value> {
    let revision = require_admin(db, workspace, actor).await?;
    match action {
        "invite" | "issue-reset" => {
            issue(
                db,
                workspace,
                actor,
                revision,
                (action == "invite").then_some(24),
                input,
            )
            .await
        }
        "list-members" | "list-services" => {
            list(db, workspace, parse(input)?, action == "list-services").await
        }
        "update-member" => {
            let Edit {
                account_id,
                expected_revision,
                role: new_role,
            } = parse(input)?;
            edit(
                db,
                workspace,
                actor,
                Target {
                    account_id,
                    expected_revision,
                },
                Some(role(&new_role)?),
            )
            .await
        }
        "remove-member" => edit(db, workspace, actor, parse(input)?, None).await,
        "create-service" => create_service(db, workspace, actor, parse(input)?).await,
        "revoke-service" | "revoke-link" => {
            revoke(
                db,
                workspace,
                actor,
                parse(input)?,
                action == "revoke-service",
            )
            .await
        }
        _ => Err(MISSING),
    }
}

/// Authenticate a service grant for one permitted operation under a live workspace membership lock.
/// The caller checks run ownership using the returned non-interactive principal in this transaction.
/// Supply the digest of the presented credential and the public workspace identifier. The token scope
/// and live membership must both allow the request. The returned internal ID represents the service
/// account, independent of the administrator who issued it.
pub async fn service(db: &mut Db, token_hash: Vec<u8>, wid: &str, action: &str) -> Result<i64> {
    if token_hash.len() != 32 || !scope(action) {
        return Err(DENIED);
    }
    let row = query(
        "SELECT m.account_id,c.scopes FROM veriq_ci_tokens c JOIN veriq_workspaces w ON w.id=c.workspace_id
        JOIN veriq_effective_memberships m ON m.id=c.membership_id AND m.workspace_id=c.workspace_id
        JOIN veriq_accounts a ON a.id=m.account_id WHERE w.public_id=? AND c.token_hash=? AND c.deleted=0
        AND c.expires_at>UTC_TIMESTAMP(6) AND w.deleted=0 AND m.deleted=0 AND m.role='EDITOR'
        AND a.deleted=0 AND a.password_hash='SERVICE_DISABLED' FOR SHARE",
    )
    .bind(wid)
    .bind(token_hash)
    .fetch_optional(db)
    .await?
    .ok_or(DENIED)?;
    // Match complete action names. A token that may observe a run does not inherit the ability to
    // cancel it through the same account.
    let scopes: Vec<String> = parse(row.try_get("scopes")?)?;
    if !scopes.iter().any(|allowed| allowed == action) {
        return Err(DENIED);
    }
    Ok(row.try_get("account_id")?)
}

/// Invalidate sessions and previously unseen OAuth grants under the caller's
/// transaction. Credential changes supersede any outstanding recovery link.
/// Record the account-wide revocation time even if no first-party sessions exist. With clear_reset
/// enabled, discard the pending delivery and its reset grant in the same transaction as session
/// revocation.
pub async fn invalidate(db: &mut Db, uid: i64, actor: i64, clear_reset: bool) -> Result<()> {
    query("INSERT INTO veriq_account_security(account_id,revoked_at,created_by,updated_by)
    VALUES(?,UTC_TIMESTAMP(6),?,?) ON DUPLICATE KEY UPDATE revoked_at=UTC_TIMESTAMP(6),updated_by=?")
    .bind(uid).bind(actor).bind(actor).bind(actor).execute(&mut *db).await?;
    // Clearing both the grant and pending request prevents a previously authorized handoff from
    // creating fresh credentials after rotation. Preserve the generation counter for late receipts.
    if clear_reset {
        query(
            "UPDATE veriq_account_security SET reset_hash=NULL,reset_expiry=NULL,reset_issuer=NULL,\
                mail_requested_at=NULL,mail_state='IDLE',mail_deadline=NULL WHERE account_id=?",
        )
        .bind(uid)
        .execute(&mut *db)
        .await?;
    }
    query("UPDATE veriq_sessions SET deleted=1,updated_by=? WHERE account_id=? AND deleted=0")
        .bind(actor)
        .bind(uid)
        .execute(db)
        .await?;
    Ok(())
}
