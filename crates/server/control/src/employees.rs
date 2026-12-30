//! Installation employee management. A workspace grant alone never authorizes
//! these operations. Credentials and reset URLs stay out of the event feed.
use super::*;
use argon2::{Argon2, PasswordHasher, password_hash::SaltString};
use sqlx::{MySql, QueryBuilder};

#[derive(Default, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct Filter {
    #[serde(skip_serializing)]
    page: Option<i64>,
    size: Option<i64>,
    export: bool,
    q: String,
    sort: String,
    disabled: Option<bool>,
    system_admin: Option<bool>,
    account_role: Option<String>,
    permissions: Option<String>,
    workspace_id: Option<Uuid>,
    role: Option<String>,
    membership: Option<String>,
}
const FIELDS:&str="a.public_id,a.email,COALESCE(NULLIF(p.display_name,''),a.email) AS display_name,
 CAST(IFNULL(p.system_admin,0) AS SIGNED) AS is_admin,CAST(IFNULL(s.disabled,0) AS SIGNED) AS blocked,a.created_at";
const PEOPLE: &str =
    " FROM veriq_accounts a LEFT JOIN veriq_account_profiles p ON p.account_id=a.id AND p.deleted=0
 LEFT JOIN veriq_account_security s ON s.account_id=a.id";
const BASE: &str = " WHERE a.deleted=0 AND a.password_hash<>'SERVICE_DISABLED'";

fn person(row: &MySqlRow) -> Value {
    json!({
           "id": row.get::<String,_>("public_id"),
           "email": row.get::<String,_>("email"),
           "displayName": row.get::<String,_>("display_name"),
    "createdAt": timestamp(row.get("created_at")),
           "disabled": row.get::<i64,_>("blocked")==1,
           "systemAdmin": row.get::<i64,_>("is_admin")==1
       })
}
fn choices(raw: &str, allowed: &[&str]) -> Result<()> {
    let mut names = std::collections::HashSet::new();
    checked(
        raw.split(',')
            .all(|v| allowed.contains(&v) && names.insert(v)),
        INVALID,
    )
}
impl Filter {
    fn order(&self) -> Result<String> {
        let mut fields = std::collections::HashSet::new();
        let mut terms = Vec::new();
        for term in self.sort.split(',').filter(|_| !self.sort.is_empty()) {
            let (name, dir) = term.split_once(':').ok_or(INVALID)?;
            checked(fields.insert(name), INVALID)?;
            let col = match name {
                "createdAt" => "a.created_at",
                "disabled" => "blocked",
                "systemAdmin" => "is_admin",
                "role" if self.workspace_id.is_some() => "m.role",
                "membership" if self.workspace_id.is_some() => "(IFNULL(m.deleted,1)=0)",
                _ => return Err(INVALID),
            };
            let direction = match dir {
                "asc" => "ASC",
                "desc" => "DESC",
                _ => return Err(INVALID),
            };
            terms.push(format!("{col} {direction}"));
        }
        // Imports can assign a later primary key to an older employee.
        // Keep the unique key as the tie-breaker for every sort order.
        if terms.is_empty() {
            terms.push("a.created_at DESC".to_owned());
        }
        terms.push("a.id DESC".to_owned());
        Ok(terms.join(","))
    }
    fn sql(&self, count: bool) -> Result<QueryBuilder<'static, MySql>> {
        let mut q = QueryBuilder::new("SELECT ");
        if count {
            q.push("COUNT(*)");
        } else {
            q.push(FIELDS).push(",m.role,m.revision,m.deleted");
        }
        q
            .push(PEOPLE)
            .push(" LEFT JOIN veriq_workspaces w ON w.public_id=")
            .push_bind(self
            .workspace_id
            .map(|v|v
            .to_string()))
        .push(" AND w.deleted=0 LEFT JOIN veriq_memberships m ON m.workspace_id=w.id AND m.account_id=a.id AND \
                (m.deleted=0 OR EXISTS(SELECT 1 FROM veriq_membership_suspensions ms WHERE \
                ms.workspace_id=m.workspace_id AND ms.membership_id=m.id AND ms.revision=m.revision AND \
                ms.deleted=0))").push(BASE);
        if !self.q.is_empty() {
            q.push(" AND LOCATE(LOWER(")
                .push_bind(self.q.trim().to_string())
                .push("),LOWER(CONCAT_WS(' ',a.email,p.display_name)))>0");
        }
        if let Some(disabled) = self.disabled {
            q.push(" AND IFNULL(s.disabled,0)=").push_bind(disabled);
        }
        if let Some(admin) = self.system_admin {
            q.push(" AND IFNULL(p.system_admin,0)=").push_bind(admin);
        }
        for value in [&self.account_role, &self.permissions]
            .into_iter()
            .flatten()
        {
            choices(value, &["administrator", "standard"])?;
            if !value.contains(',') {
                q.push(" AND IFNULL(p.system_admin,0)=")
                    .push_bind(value == "administrator");
            }
        }
        if let Some(role) = &self.role {
            choices(role, &["OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"])?;
            if self.workspace_id.is_some() {
                q.push(" AND FIND_IN_SET(m.role,")
                    .push_bind(role.clone())
                    .push(")>0");
            }
        }
        if let Some(value) = &self.membership {
            checked(matches!(value.as_str(), "member" | "non-member"), INVALID)?;
            if self.workspace_id.is_some() {
                q.push(if value == "member" {
                    " AND m.deleted=0"
                } else {
                    " AND (m.id IS NULL OR m.deleted=1)"
                });
            }
        }
        Ok(q)
    }
}
fn directory_item(row: &MySqlRow) -> Value {
    let mut value = person(row);
    let role: Option<String> = row.get("role");
    value["isMember"] = json!(role.is_some() && !row.get::<bool, _>("deleted"));
    value["membershipRevision"] = json!(row.get::<Option<i64>, _>("revision"));
    value["role"] = json!(role);
    value
}

const EXPORT_SIZE: usize = 100;

/// Hash exactly the ordered, public DTOs in each batch. No credentials, internal
/// identifiers or SQL column aliases enter the workbook or its page digests.
// Hash the ordered export representation, including revision data that may be invisible in the table. A
// visually identical row can still describe a different membership than the initial scan observed.
fn page_digest(items: &[Value]) -> Result<String> {
    Ok(hex::encode(digest(
        serde_json::to_vec(items).map_err(|_| BUSY)?,
    )))
}

/// READ COMMITTED has no cross-request snapshot. Stream the entire authorized
/// selection once in a single statement, retaining one page and one digest per
/// page. Subsequent requests can use the usual paginated SQL without a lease.
async fn first_export_page(db: &mut Db, f: &Filter, order: &str) -> Result<Value> {
    // Bound expensive scans independently of ordinary page requests. The streaming query retains a
    // connection for the full traversal even though only one page and the digest list survive it.
    static SCANS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let _slot = SCANS.try_acquire().map_err(|_| BUSY)?;
    let mut sql = f.sql(false)?;
    sql.push(" ORDER BY ").push(order);
    let mut stream = sql.build().fetch(db);
    let mut first = Vec::with_capacity(EXPORT_SIZE);
    let mut batch = Vec::with_capacity(EXPORT_SIZE);
    let mut hashes = Vec::new();
    let mut total = 0usize;
    while let Some(row) = std::future::poll_fn(|cx| stream.as_mut().poll_next(cx)).await {
        batch.push(directory_item(&row?));
        total += 1;
        if batch.len() == EXPORT_SIZE {
            hashes.push(page_digest(&batch)?);
            if hashes.len() == 1 {
                std::mem::swap(&mut first, &mut batch);
            }
            batch.clear();
        }
    }
    // The trailing partial page needs its own digest. When the entire selection fits there, it also
    // supplies the first page without another read that could observe a newer selection.
    if !batch.is_empty() {
        hashes.push(page_digest(&batch)?);
        if hashes.len() == 1 {
            first = batch;
        }
    }
    Ok(json!({
        "items": first, "page": 1, "size": EXPORT_SIZE, "total": total, "totalPages": hashes.len(),
        "exportPageDigests": hashes,
    }))
}

async fn list(db: &mut Db, uid: i64, args: &str) -> Result<Response> {
    let f: Filter = serde_urlencoded::from_str(args).map_err(|_| INVALID)?;
    let (page, size) = (f.page.unwrap_or(1), f.size.unwrap_or(25));
    checked(
        (1..=10_000_000).contains(&page) && (1..=100).contains(&size) && f.q.len() <= 512,
        INVALID,
    )?;
    let order = f.order()?;
    if f.export {
        checked(size == EXPORT_SIZE as i64, INVALID)?;
        if let Some(workspace) = f.workspace_id {
            // A system administrator can browse the global directory. Exporting
            // workspace membership additionally requires that workspace's grant.
            checked(
                auth::access(db, uid, &workspace.to_string())
                    .await?
                    .download,
                FORBIDDEN,
            )?;
        }
    }
    let mut result = if f.export && page == 1 {
        first_export_page(db, &f, &order).await?
    } else {
        directory_page(db, &f, &order, page, size).await?
    };
    if f.export {
        // Page numbers vary across a single export. A different principal,
        // filter, ordering or workspace must never continue that export.
        let scope = serde_json::to_vec(&(uid, &f)).map_err(|_| BUSY)?;
        result["exportScope"] = json!(hex::encode(digest(scope)));
    }
    Ok(response(result))
}

// Ordinary browsing reads a live count and page in separate statements. Do not use that pair as a
// cross-request consistency guarantee. The export path establishes independent page digests.
async fn directory_page(
    db: &mut Db,
    f: &Filter,
    order: &str,
    page: i64,
    size: i64,
) -> Result<Value> {
    let total: i64 = f
        .sql(true)?
        .build_query_scalar()
        .fetch_one(&mut *db)
        .await?;
    let rows = f
        .sql(false)?
        .push(" ORDER BY ")
        .push(order)
        .push(" LIMIT ")
        .push_bind(size)
        .push(" OFFSET ")
        .push_bind((page - 1) * size)
        .build()
        .fetch_all(db)
        .await?;
    let items: Vec<_> = rows.iter().map(directory_item).collect();
    Ok(
        json!({"items":items,"page":page,"size":size,"total":total,"totalPages":(total+size-1)/size}),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
    email: String,
    display_name: String,
    password: String,
    system_admin: bool,
}
fn flag<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<bool>, D::Error> {
    bool::deserialize(d).map(Some)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    #[serde(default, deserialize_with = "flag")]
    disabled: Option<bool>,
    #[serde(default, deserialize_with = "flag")]
    system_admin: Option<bool>,
}
/// Perform password policy checks before spending a blocking thread on the hash. The caller must release
/// any account locks before awaiting this work and verify authority again when applying the result.
pub(super) async fn password_hash(app: &App, password: String) -> Result<String> {
    checked(
        password.trim().chars().count() >= 12 && password.len() <= 512,
        INVALID,
    )?;
    let permit = app
        .hashers
        .clone()
        .try_acquire_owned()
        .map_err(|_| Fault(429, "IDENTITY_BUSY"))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let salt = SaltString::generate(&mut rand::rngs::OsRng);
        Argon2::default()
            .hash_password(password.as_bytes(), &salt)
            .map(|v| v.to_string())
            .map_err(|_| BUSY)
    })
    .await
    .map_err(|_| BUSY)?
}

pub(super) fn validate_name(name: &str) -> Result<()> {
    checked(
        (1..=160).contains(&name.trim().chars().count()) && !name.chars().any(char::is_control),
        INVALID,
    )
}
/// Require installation-level administration on the active transaction. A workspace owner can administer
/// that workspace without having the right to change installation accounts.
pub(super) async fn admin(db: &mut Db, uid: i64) -> Result<()> {
    checked(query("SELECT id FROM veriq_account_profiles WHERE account_id=? AND system_admin=1 AND deleted=0 FOR SHARE")
    .bind(uid).fetch_optional(db).await?.is_some(),FORBIDDEN)
}
pub(super) async fn audit_change(db: &mut Db, uid: i64, target: i64, action: &str) -> Result<()> {
    query(
        "INSERT INTO veriq_administration_events(public_id,actor_id,target_id,operation,created_by,\
            updated_by) VALUES(?,?,?,?,?,?)",
    )
    .bind(id())
    .bind(uid)
    .bind(target)
    .bind(action)
    .bind(uid)
    .bind(uid)
    .execute(db)
    .await?;
    Ok(())
}
pub(super) async fn employee(db: &mut Db, target: i64) -> Result<Value> {
    let row = query(&format!("SELECT {FIELDS}{PEOPLE}{BASE} AND a.id=?"))
        .bind(target)
        .fetch_one(db)
        .await?;
    Ok(person(&row))
}
async fn create(db: &mut Db, uid: i64, new: Create, hash: String) -> Result<Response> {
    let pk=query("INSERT INTO veriq_accounts(public_id,email,password_hash,created_by,updated_by) VALUES(?,?,?,?,?)")
    .bind(id()).bind(new.email).bind(hash).bind(uid).bind(uid).execute(&mut *db).await?.last_insert_id() as i64;
    query("INSERT INTO veriq_account_profiles(account_id,display_name,system_admin,created_by,updated_by) \
            VALUES(?,?,?,?,?)")
    .bind(pk).bind(new.display_name.trim()).bind(new.system_admin).bind(uid).bind(uid).execute(&mut *db).await?;
    audit_change(db, uid, pk, "user.created").await?;
    Ok((StatusCode::CREATED, Json(employee(db, pk).await?)).into_response())
}
// Before suspension, lock the active workspaces owned by the target in a stable order. Each needs
// another live, enabled owner. A second membership belonging to a disabled account cannot keep the
// workspace operable.
async fn ensure_replacement(db: &mut Db, target: i64) -> Result<()> {
    let held:Vec<i64>=query_scalar("SELECT m.workspace_id FROM veriq_memberships m JOIN veriq_workspaces w ON \
            w.id=m.workspace_id
    WHERE m.account_id=? AND m.role='OWNER' AND m.deleted=0 AND w.deleted=0 AND NOT EXISTS (SELECT 1 FROM \
            veriq_workspace_archives ar WHERE ar.workspace_id=w.id) ORDER BY w.id FOR UPDATE")
    .bind(target).fetch_all(&mut *db).await?;
    for workspace in held {
        checked(
            query(
                "SELECT m.id FROM veriq_memberships m JOIN veriq_accounts a ON a.id=m.account_id
        LEFT JOIN veriq_account_security s ON s.account_id=a.id
        WHERE m.workspace_id=? AND m.account_id<>? AND m.role='OWNER' AND m.deleted=0
        AND a.deleted=0 AND IFNULL(s.disabled,0)=0 ORDER BY m.id LIMIT 1 FOR SHARE",
            )
            .bind(workspace)
            .bind(target)
            .fetch_optional(&mut *db)
            .await?
            .is_some(),
            Fault(409, "LAST_OWNER"),
        )?;
    }
    Ok(())
}
// Apply a policy change and revoke obsolete access in the same transaction. If suspension would leave
// even one active workspace without an owner, reject the entire account change.
async fn change(db: &mut Db, uid: i64, target: i64, patch: Change) -> Result<Response> {
    checked(
        patch.disabled.is_some() || patch.system_admin.is_some(),
        INVALID,
    )?;
    if patch.disabled == Some(true) {
        ensure_replacement(db, target).await?;
        // Previously delegated grants can bind to the membership revision. Advance it on suspension so
        // re-enabling the account cannot resurrect a grant issued against the old membership.
        query("UPDATE veriq_memberships SET revision=revision+1,updated_by=? WHERE account_id=? AND deleted=0")
        .bind(uid).bind(target).execute(&mut *db).await?;
    }
    if let Some(value) = patch.system_admin {
        query("INSERT INTO veriq_account_profiles(account_id,system_admin,created_by,updated_by) VALUES(?,?,?,?)
        ON DUPLICATE KEY UPDATE system_admin=?,updated_by=?")
        .bind(target).bind(value).bind(uid).bind(uid).bind(value).bind(uid).execute(&mut *db).await?;
    }
    if let Some(value) = patch.disabled {
        query("INSERT INTO veriq_account_security(account_id,disabled,created_by,updated_by) VALUES(?,?,?,?)
        ON DUPLICATE KEY UPDATE disabled=?,updated_by=?")
        .bind(target).bind(value).bind(uid).bind(uid).bind(value).bind(uid).execute(&mut *db).await?;
    }
    // Self-modification is refused and this transaction holds the acting admin's
    // live account and system_admin grant, so at least that administrator remains.
    // A demoted issuer may have issued password resets for other employees. Revoke those outstanding
    // grants as well as invalidating the target account’s own sessions and recovery state.
    if patch.disabled == Some(true) || patch.system_admin == Some(false) {
        query(
            "UPDATE veriq_account_security SET reset_hash=NULL,reset_expiry=NULL,reset_issuer=NULL,\
                updated_by=? WHERE reset_issuer=?",
        )
        .bind(uid)
        .bind(target)
        .execute(&mut *db)
        .await?;
    }
    query("UPDATE veriq_access_links SET deleted=1,updated_by=? WHERE purpose='RESET' AND consumed_at IS NULL \
            AND deleted=0
    AND email=(SELECT email FROM veriq_accounts WHERE id=?)").bind(uid).bind(target).execute(&mut *db).await?;
    veriq_identity::invalidate(db, target, uid, true).await?;
    audit_change(db, uid, target, "user.updated").await?;
    Ok(response(employee(db, target).await?))
}
// An administrator-issued link takes precedence over queued self-service mail. Clear the request and
// handoff deadline while recording the issuer so a late mail receipt cannot change the new grant.
async fn issue(db: &mut Db, uid: i64, target: i64, origin: &str) -> Result<Response> {
    let token = secret();
    query("INSERT INTO veriq_account_security(account_id,created_by,updated_by) VALUES(?,?,?) ON DUPLICATE KEY \
            UPDATE id=veriq_account_security.id")
    .bind(target).bind(uid).bind(uid).execute(&mut *db).await?;
    let issued = query(
        "UPDATE veriq_account_security SET reset_hash=?,reset_expiry=UTC_TIMESTAMP(6)+INTERVAL 15 MINUTE,
    reset_issuer=?,mail_requested_at=NULL,mail_state='IDLE',mail_deadline=NULL,updated_by=?
    WHERE account_id=? AND disabled=0",
    )
    .bind(digest(&token))
    .bind(uid)
    .bind(uid)
    .bind(target)
    .execute(&mut *db)
    .await?;
    checked(issued.rows_affected() == 1, Fault(409, "USER_DISABLED"))?;
    let expiry = query_scalar("SELECT reset_expiry FROM veriq_account_security WHERE account_id=?")
        .bind(target)
        .fetch_one(&mut *db)
        .await?;
    audit_change(db, uid, target, "reset.issued").await?;
    Ok(response(
        json!({"url":format!("{origin}/reset/confirm#token={token}"),"expiresAt":timestamp(expiry)}),
    ))
}

/// Manage installation employees through a live administrator session. Reads can complete on the initial
/// transaction. Mutations have a second authorization point after validation and any expensive password
/// work.
pub(super) async fn handle(r: &Request<'_>, rest: &[&str]) -> Result<Response> {
    checked(r.employee.is_none(), FORBIDDEN)?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    admin(&mut tx, uid).await?;
    if r.method == "GET" && rest.is_empty() {
        let reply = list(&mut tx, uid, r.query).await?;
        tx.commit().await?;
        return Ok(reply);
    }
    checked(r.query.is_empty(), INVALID)?;
    tx.commit().await?;
    // No password work while holding database locks. Recheck the originating
    // session and installation grant in the transaction that commits the change.
    let mut new = None;
    if r.method == "POST" && rest.is_empty() {
        let mut input: Create = parse(r.body)?;
        input.email = veriq_identity::email(&input.email)?;
        validate_name(&input.display_name)?;
        let hash = password_hash(r.app, std::mem::take(&mut input.password)).await?;
        new = Some((input, hash));
    }
    let mut tx = r.app.pool.begin().await?;
    // Serialize competing administrator changes on the installation bootstrap row.
    query("SELECT id FROM veriq_accounts ORDER BY id LIMIT 1 FOR UPDATE")
        .fetch_one(&mut *tx)
        .await?;
    checked(auth::actor(&mut tx, r).await? == uid, UNAUTH)?;
    admin(&mut tx, uid).await?;
    let reply = if let Some((input, hash)) = new {
        create(&mut tx, uid, input, hash).await?
    } else {
        let key = Uuid::parse_str(rest.first().ok_or(MISSING)?).map_err(|_| INVALID)?;
        let target: i64 = query_scalar(
            "SELECT id FROM veriq_accounts WHERE public_id=? AND deleted=0 AND \
                password_hash<>'SERVICE_DISABLED' FOR UPDATE",
        )
        .bind(key.to_string())
        .fetch_one(&mut *tx)
        .await?;
        // The acting administrator must remain independent of the target. This check is made on the
        // resolved account key after locking it, regardless of which management operation follows.
        checked(uid != target, Fault(409, "SELF_USER_OPERATION_FORBIDDEN"))?;
        match (r.method, &rest[1..]) {
            ("PATCH", []) => change(&mut tx, uid, target, parse(r.body)?).await?,
            ("POST", ["reset-link"]) => {
                let _: Empty = parse(r.body)?;
                issue(&mut tx, uid, target, &r.app.origin).await?
            }
            ("POST", ["sessions", "revoke"]) => {
                let _: Empty = parse(r.body)?;
                veriq_identity::invalidate(&mut tx, target, uid, false).await?;
                audit_change(&mut tx, uid, target, "sessions.revoked").await?;
                response(json!({}))
            }
            _ => return Err(MISSING),
        }
    };
    tx.commit().await?;
    Ok(reply)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reset {
    token: String,
    new_password: String,
}

/// Consume a recovery grant exactly once. The prefixed identity links and the account-specific reset
/// digest have different ledgers and must be redeemed by their respective owners.
pub(super) async fn confirm(r: &Request<'_>) -> Result<Response> {
    checked(r.query.is_empty(), INVALID)?;
    let input: Reset = parse(r.body)?;
    if input.token.starts_with("vq_link_") {
        let _permit = r
            .app
            .hashers
            .try_acquire()
            .map_err(|_| Fault(429, "IDENTITY_BUSY"))?;
        veriq_identity::redeem(
            &r.app.pool,
            "reset-password",
            json!({"token":input.token,"password":input.new_password}),
        )
        .await?;
        return Ok(response(json!({})));
    }
    checked(
        input.token.len() == 64 && input.token.bytes().all(|v| v.is_ascii_hexdigit()),
        INVALID,
    )?;
    let token = digest(&input.token);
    // A lookup before hashing limits expensive work to plausible requests. The resulting account ID is
    // a candidate only. Consumption still depends on the same unexpired grant under the account lock.
    let target: i64 = query_scalar(
        "SELECT account_id FROM veriq_account_security WHERE reset_hash=? AND \
            disabled=0 AND reset_expiry>UTC_TIMESTAMP(6)",
    )
    .bind(&token)
    .fetch_optional(&r.app.pool)
    .await?
    .ok_or(FORBIDDEN)?;
    let password = password_hash(r.app, input.new_password).await?;
    let mut tx = r.app.pool.begin().await?;
    query("SELECT id FROM veriq_accounts WHERE id=? AND deleted=0 FOR UPDATE")
        .bind(target)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(FORBIDDEN)?;
    query("UPDATE veriq_access_links SET deleted=1,updated_by=? WHERE purpose='RESET' AND consumed_at IS NULL \
            AND deleted=0
    AND email=(SELECT email FROM veriq_accounts WHERE id=?)").bind(target).bind(target).execute(&mut *tx).await?;
    // Re-read the digest and expiry after waiting for the account lock. Another API may already have
    // consumed or replaced the link while this request was hashing its proposed password.
    let row=query("SELECT s.reset_issuer FROM veriq_account_security s JOIN veriq_accounts a ON s.account_id=a.id
    WHERE s.account_id=? AND a.deleted=0 AND s.reset_hash=? AND s.disabled=0 AND \
            s.reset_expiry>UTC_TIMESTAMP(6) FOR UPDATE")
    .bind(target).bind(&token).fetch_optional(&mut *tx).await?.ok_or(FORBIDDEN)?;
    // A link issued by an administrator remains conditional on that account retaining the grant.
    // Self-service links have no administrative issuer to revalidate.
    if let Some(issuer) = row.get::<Option<i64>, _>("reset_issuer") {
        admin(&mut tx, issuer).await?;
    }
    query("UPDATE veriq_accounts SET password_hash=?,updated_by=? WHERE id=?")
        .bind(password)
        .bind(target)
        .bind(target)
        .execute(&mut *tx)
        .await?;
    veriq_identity::invalidate(&mut tx, target, target, true).await?;
    audit_change(&mut tx, target, target, "password.reset").await?;
    tx.commit().await?;
    Ok(response(json!({})))
}

/// Keep the public response uniform across unknown, disabled, throttled and enrolled accounts.
/// A bounded background task may schedule a handoff, never send a credential from the HTTP handler.
pub(super) async fn request_reset(r: &Request<'_>) -> Result<Response> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Email {
        email: String,
    }
    checked(r.query.is_empty(), INVALID)?;
    let input: Email = parse(r.body)?;
    let email = veriq_identity::email(&input.email)?;
    // Do not let the response reveal existence, suspension or relay status.
    // Limit concurrent lookups and coalesce duplicate requests on all nodes.
    // The semaphore bounds lookups in this process. The durable account timestamp enforces cooldown
    // across API replicas. A full local queue must not disclose whether the address is registered.
    static LOOKUPS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
    if let Ok(permit) = LOOKUPS.try_acquire() {
        let pool = r.app.pool.clone();
        r.app.spawn_receipt(async move {
            let _permit = permit;
            let result = queue_reset(&pool, &email).await;
            if result.is_err() {
                tracing::error!(target:"veriq",event="recovery.queue_failed");
            }
        })?;
    }
    Ok(response(json!({})))
}

/// Serialize explicit reissue with redemption, admin issuance and delivery completion. A request can
/// replace an uncertain self-service grant after cooldown, never an administrator or confirmed link.
async fn queue_reset(pool: &MySqlPool, email: &str) -> anyhow::Result<bool> {
    let mut tx = pool.begin().await?;
    let Some(uid) = query_scalar::<_,i64>(
        "SELECT id FROM veriq_accounts WHERE email=? AND deleted=0 AND password_hash<>'SERVICE_DISABLED' FOR UPDATE"
    ).bind(email).fetch_optional(&mut *tx).await? else { return Ok(false) };
    query(
        "INSERT INTO veriq_account_security(account_id,created_by,updated_by) VALUES(?,?,?)
           ON DUPLICATE KEY UPDATE id=veriq_account_security.id",
    )
    .bind(uid)
    .bind(uid)
    .bind(uid)
    .execute(&mut *tx)
    .await?;
    // Replacing an uncertain self-service grant invalidates the earlier digest immediately. The
    // cooldown still applies to uncertain outcomes, and a confirmed live link stays usable until
    // consumed or expired.
    let result = query(
        "UPDATE veriq_account_security SET mail_requested_at=UTC_TIMESTAMP(6),mail_state='IDLE',
            mail_deadline=NULL,reset_hash=NULL,reset_expiry=NULL,reset_issuer=NULL
         WHERE account_id=? AND disabled=0 AND deleted=0
           AND (mail_requested_at IS NULL OR mail_requested_at<UTC_TIMESTAMP(6)-INTERVAL 1 MINUTE)
           AND (reset_hash IS NULL OR reset_expiry<=UTC_TIMESTAMP(6) OR
             (reset_issuer IS NULL AND (mail_state='UNKNOWN' OR
                 (mail_state='SENDING' AND mail_deadline<=UTC_TIMESTAMP(6)))))",
    )
    .bind(uid)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(result.rows_affected() == 1)
}

/// Receipt and generation must both match. A lost connection or a late acknowledgement cannot
/// revoke a newer password link, revive a consumed link or make another worker send it again.
async fn finish_reset(
    pool: &MySqlPool,
    target: i64,
    generation: u64,
    hash: &[u8],
    handoff: anyhow::Result<veriq_delivery::Handoff>,
) -> anyhow::Result<bool> {
    use veriq_delivery::Handoff;
    // A definite failure clears the undelivered grant but records this request as processed. An
    // ambiguous handoff retains the digest because the recipient may already have received a usable
    // link.
    let state = match handoff {
        Ok(Handoff::Sent) => "SENT",
        Ok(Handoff::Unknown) => "UNKNOWN",
        Err(_) => "IDLE",
    };
    // A zero-row update means the handoff no longer owns this grant. Never retry the update with only
    // an account ID. A reset, replacement or revocation can have won the race.
    let result=query("UPDATE veriq_account_security SET mail_state=?,mail_deadline=NULL,
        reset_hash=IF(?,NULL,reset_hash),reset_expiry=IF(?,NULL,reset_expiry),mail_processed_at=UTC_TIMESTAMP(6)
        WHERE account_id=? AND mail_generation=? AND mail_state='SENDING' AND reset_issuer IS NULL
        AND reset_hash=? AND disabled=0 AND mail_deadline>UTC_TIMESTAMP(6)")
        .bind(state).bind(state=="IDLE").bind(state=="IDLE")
        .bind(target).bind(generation).bind(hash).execute(pool).await?;
    Ok(result.rows_affected() == 1)
}

/// Issue one grant and let the SMTP transaction outlive the SQL transaction. Expired claims have
/// unknown outcomes and may be superseded only through a new, throttled request from the user.
pub(super) async fn deliver_reset(app: &App) -> anyhow::Result<bool> {
    // Reconcile expired claims even when the operator has disabled the relay. Restrict the update to a
    // small ordered batch so a restart does not lock the entire recovery backlog.
    query("UPDATE veriq_account_security SET mail_state='UNKNOWN',mail_deadline=NULL
           WHERE mail_state='SENDING' AND mail_deadline<=UTC_TIMESTAMP(6) ORDER BY mail_deadline LIMIT 32")
        .execute(&app.pool).await?;
    let Some(relay) = veriq_delivery::IdentityRelay::configured()? else {
        return Ok(false);
    };
    let mut tx = app.pool.begin().await?;
    let Some(row) = query(
        "SELECT s.account_id,s.mail_generation,a.email
        FROM veriq_account_security s JOIN veriq_accounts a ON \
            a.id=s.account_id
        WHERE a.deleted=0 AND s.disabled=0 AND s.deleted=0 AND s.mail_state='IDLE'
        AND s.mail_requested_at>UTC_TIMESTAMP(6)-INTERVAL 10 MINUTE
        AND (s.mail_processed_at IS NULL OR s.mail_requested_at>s.mail_processed_at)
        AND (s.reset_hash IS NULL OR s.reset_expiry<=UTC_TIMESTAMP(6))
        ORDER BY s.mail_requested_at,s.id LIMIT 1 FOR UPDATE SKIP LOCKED",
    )
    .fetch_optional(&mut *tx)
    .await?
    else {
        tx.commit().await?;
        return Ok(false);
    };
    let target: i64 = row.get("account_id");
    // Derive the next generation under the claim lock. A crash after commit leaves SENDING with an
    // expiry, and a crash before commit leaves the original request available for another worker.
    let generation = row
        .try_get::<u64, _>("mail_generation")?
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("Recovery generation exhausted"))?;
    let token = secret();
    let hash = digest(&token);
    query(
        "UPDATE veriq_account_security SET reset_hash=?,reset_expiry=UTC_TIMESTAMP(6)+INTERVAL 15 MINUTE,
        reset_issuer=NULL,mail_state='SENDING',mail_generation=?,mail_deadline=UTC_TIMESTAMP(6)+INTERVAL 45 SECOND,
        updated_by=? WHERE account_id=?",
    )
    .bind(&hash)
    .bind(generation)
    .bind(target)
    .bind(target)
    .execute(&mut *tx)
    .await?;
    audit_change(&mut tx, target, target, "reset.mail.issued")
        .await
        .map_err(|_| anyhow::anyhow!("Recovery audit unavailable"))?;
    tx.commit().await?;
    // SMTP never holds a database transaction. An uncertain handoff cannot
    // invalidate a newer link, or be retried with the same credential.
    let url = format!("{}/reset/confirm#token={token}", app.origin);
    // Only the in-memory handoff has the plaintext link. After a crash the worker can classify its
    // durable claim but cannot reconstruct the message from the digest.
    let handoff = relay.send(row.get("email"), &url).await;
    finish_reset(&app.pool, target, generation, &hash, handoff).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directory_sorts_by_creation_time_unless_an_order_is_requested() {
        let order = |query| {
            let filter: Filter = serde_urlencoded::from_str(query).unwrap();
            filter.order().unwrap()
        };
        assert_eq!(order(""), "a.created_at DESC,a.id DESC");
        assert_eq!(order("export=true&size=100"), order("sort=createdAt:desc"));
        assert_eq!(order("sort=createdAt:asc"), "a.created_at ASC,a.id DESC");
        assert_eq!(order("sort=disabled:desc"), "blocked DESC,a.id DESC");
        assert_eq!(
            order("sort=systemAdmin:asc,createdAt:desc"),
            "is_admin ASC,a.created_at DESC,a.id DESC"
        );
    }

    #[test]
    fn directory_export_scope_ignores_only_page_position() {
        let scope = |query| {
            let filter: Filter = serde_urlencoded::from_str(query).unwrap();
            serde_json::to_vec(&(7, filter)).unwrap()
        };
        let first = scope("export=true&size=100&page=1&disabled=false&sort=createdAt:desc");
        assert_eq!(
            first,
            scope("page=2&sort=createdAt:desc&size=100&export=true&disabled=false")
        );
        for changed in [
            "export=true&size=100&disabled=true&sort=createdAt:desc",
            "export=true&size=100&disabled=false&sort=createdAt:asc",
            "export=true&size=100&disabled=false&sort=createdAt:desc&q=match",
            "export=true&size=100&disabled=false&sort=createdAt:desc&workspaceId=00000000-0000-0000-0000-000000000001",
        ] {
            assert_ne!(first, scope(changed));
        }
        for bad in [
            "export=1",
            "export=",
            "export=true&export=true",
            "exportScope=anything",
        ] {
            assert!(serde_urlencoded::from_str::<Filter>(bad).is_err());
        }
    }

    #[test]
    fn directory_digest_covers_order_and_undisplayed_membership_revision() {
        let mut rows = vec![
            json!({"id":"one","displayName":"First","membershipRevision":null}),
            json!({"id":"two","displayName":"Second","membershipRevision":1}),
        ];
        let original = page_digest(&rows).unwrap();
        rows.reverse();
        assert_ne!(page_digest(&rows).unwrap(), original);
        rows.reverse();
        rows[1]["membershipRevision"] = json!(2);
        assert_ne!(page_digest(&rows).unwrap(), original);
    }
}

#[cfg(test)]
mod recovery_tests {
    use super::*;

    /// A socket without a greeting guarantees that the recovery credential never reached the relay.
    /// Cancel at this boundary and recover against the same SQL rows through a second pool.
    #[tokio::test]
    #[ignore = "requires an isolated migrated database without other workers"]
    async fn crashed_handoff_requires_explicit_reissue_and_rejects_stale_receipts()
    -> anyhow::Result<()> {
        let f = crate::run_query::fixture::Fixture::open().await?;
        let email: String = query_scalar("SELECT email FROM veriq_accounts WHERE id=?")
            .bind(f.uid)
            .fetch_one(&f.pool)
            .await?;
        let mut app = App::connect().await?;
        app.pool = f.pool.clone();
        let peer = MySqlPool::connect(&std::env::var("VERIQ_TEST_DATABASE_URL")?).await?;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let mut snap = veriq_settings::Snapshot {
            generation: query_scalar("SELECT generation FROM veriq_config_clock WHERE singleton=1")
                .fetch_one(&f.pool)
                .await?,
            ..Default::default()
        };
        snap.values.insert("SMTP".into(),json!({
            "host":"127.0.0.1","port":listener.local_addr()?.port(),"from":"support@example.test"
        }).to_string().into());
        let ctx = veriq_settings::Context {
            pool: f.pool.clone(),
            snapshot: Arc::new(snap),
        };
        assert!(queue_reset(&f.pool, &email).await?);
        let handoff = ctx.run(deliver_reset(&app));
        let socket = tokio::select! {
            result=handoff => panic!("unexpected early handoff: {result:?}"),
            socket=tokio::time::timeout(Duration::from_secs(6),listener.accept())=>socket??.0,
        };
        drop(socket);
        let (generation,hash,state):(u64,Vec<u8>,String)=sqlx::query_as(
            "SELECT mail_generation,reset_hash,mail_state FROM veriq_account_security WHERE account_id=?"
        ).bind(f.uid).fetch_one(&peer).await?;
        assert_eq!(state, "SENDING");
        assert!(!queue_reset(&peer, &email).await?);
        query("UPDATE veriq_account_security SET mail_deadline=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE account_id=?")
            .bind(f.uid).execute(&peer).await?;
        assert!(!ctx.run(deliver_reset(&app)).await?);
        assert!(!queue_reset(&peer, &email).await?);
        query(
            "UPDATE veriq_account_security SET mail_requested_at=UTC_TIMESTAMP(6)-INTERVAL 2 MINUTE
               WHERE account_id=?",
        )
        .bind(f.uid)
        .execute(&peer)
        .await?;
        let (a, b) = tokio::try_join!(queue_reset(&peer, &email), queue_reset(&f.pool, &email))?;
        assert_ne!(a, b);
        assert!(
            !finish_reset(
                &peer,
                f.uid,
                generation,
                &hash,
                Ok(veriq_delivery::Handoff::Sent)
            )
            .await?
        );
        let usable:i64=query_scalar("SELECT COUNT(*) FROM veriq_account_security
            WHERE account_id=? AND reset_hash IS NULL AND mail_state='IDLE' AND mail_deadline IS NULL")
            .bind(f.uid).fetch_one(&peer).await?;
        assert_eq!(usable, 1);
        // Complete a new claim and confirm that late rejection cannot clear this newer grant.
        let next = ctx.run(deliver_reset(&app));
        let socket = tokio::select! {
            result=next => panic!("unexpected early handoff: {result:?}"),
            socket=tokio::time::timeout(Duration::from_secs(6),listener.accept())=>socket??.0,
        };
        drop(socket);
        let (new_generation, new_hash): (u64, Vec<u8>) = sqlx::query_as(
            "SELECT mail_generation,reset_hash FROM veriq_account_security WHERE account_id=?",
        )
        .bind(f.uid)
        .fetch_one(&peer)
        .await?;
        assert_eq!(new_generation, generation + 1);
        assert_ne!(hash, new_hash);
        assert!(
            !finish_reset(
                &peer,
                f.uid,
                generation,
                &hash,
                Err(anyhow::anyhow!("late"))
            )
            .await?
        );
        assert!(
            finish_reset(
                &peer,
                f.uid,
                new_generation,
                &new_hash,
                Ok(veriq_delivery::Handoff::Sent)
            )
            .await?
        );
        query(
            "UPDATE veriq_account_security SET mail_requested_at=UTC_TIMESTAMP(6)-INTERVAL 2 MINUTE
               WHERE account_id=?",
        )
        .bind(f.uid)
        .execute(&peer)
        .await?;
        assert!(!queue_reset(&peer, &email).await?);
        Ok(())
    }
}
