//! Account-scoped inbox. Only identifiers and read markers are persisted here.
//! Read content through the live business object and its current access grant.
use super::*;
use axum::response::sse::{Event, KeepAlive, Sse};
use run_query::{FINAL_ATTEMPTS, FINISHED, OUTCOME};

// Assign the entire eligible snapshot in a single statement. A per-request LIMIT here
// would leave old messages to be delivered above the user's read watermark on refresh.
fn due() -> String {
    format!("INSERT INTO veriq_account_notifications(public_id,account_id,workspace_id,sequence_no,kind,
        link_id,turn_id,assistant_turn_id,run_id,occurred_at,created_by,updated_by)
WITH due AS (
 SELECT l.workspace_id,'WORKSPACE_INVITED' AS kind,l.id AS link_id,NULL AS turn_id,NULL AS assistant_turn_id,\
            NULL AS run_id,l.created_at AS happened
 FROM veriq_access_links l JOIN veriq_accounts a ON l.email=a.email
 WHERE a.id=? AND l.purpose='INVITE' AND l.deleted=0 AND l.consumed_at IS NULL AND l.expires_at>UTC_TIMESTAMP(6)
 AND NOT EXISTS(SELECT 1 FROM veriq_account_notifications n WHERE n.account_id=a.id AND n.link_id=l.id)
 UNION ALL
 SELECT t.workspace_id,'AGENT_REPLY',NULL,t.id,NULL,NULL,t.updated_at
 FROM veriq_turns t JOIN veriq_conversations c ON c.id=t.conversation_id JOIN veriq_effective_memberships m ON \
            m.workspace_id=t.workspace_id AND m.account_id=c.created_by
 WHERE c.created_by=? AND t.created_by=c.created_by AND t.state='COMPLETED' AND t.deleted=0 AND c.deleted=0 AND \
            m.deleted=0
 AND NOT EXISTS(SELECT 1 FROM veriq_account_notifications n WHERE n.account_id=t.created_by AND n.turn_id=t.id)
 UNION ALL
 SELECT t.workspace_id,'AGENT_REPLY',NULL,NULL,t.id,NULL,t.updated_at
 FROM veriq_assistant_turns t JOIN veriq_conversations c ON c.id=t.conversation_id AND c.workspace_id=t.workspace_id
 JOIN veriq_effective_memberships m ON m.workspace_id=t.workspace_id AND m.account_id=c.created_by
 WHERE c.created_by=? AND t.created_by=c.created_by AND t.state='COMPLETED' AND t.deleted=0
 AND c.deleted=0 AND c.archived=0 AND m.deleted=0 AND JSON_CONTAINS(m.permissions,JSON_QUOTE('edit'))
 AND t.routing->'$.taskId' IS NULL
 AND NOT EXISTS(SELECT 1 FROM veriq_account_notifications n WHERE n.account_id=t.created_by AND \
            n.assistant_turn_id=t.id)
 UNION ALL
 SELECT r.workspace_id,k.kind,NULL,NULL,NULL,r.id,
 IF(k.kind='RUN_STARTED',r.created_at,(SELECT MAX(j.updated_at) FROM veriq_jobs j WHERE j.run_id=r.id))
 FROM veriq_plan_runs pr JOIN veriq_runs r ON r.id=pr.run_id JOIN veriq_effective_memberships m ON \
            m.workspace_id=r.workspace_id
 CROSS JOIN (SELECT 'RUN_STARTED' AS kind UNION ALL SELECT 'RUN_FINISHED') k
 WHERE m.account_id=? AND m.deleted=0 AND pr.deleted=0 AND r.deleted=0 AND m.created_at<=r.created_at
 AND EXISTS(SELECT 1 FROM veriq_jobs j WHERE j.run_id=r.id AND j.deleted=0 AND j.debug=0)
 AND (k.kind='RUN_STARTED' OR ({FINISHED}))
 AND NOT EXISTS(SELECT 1 FROM veriq_account_notifications n WHERE n.account_id=m.account_id AND n.kind=k.kind \
            AND n.run_id=r.id)
)
SELECT UUID(),?,d.workspace_id,
    ? + ROW_NUMBER() OVER (ORDER BY happened,kind DESC,link_id,turn_id,assistant_turn_id,run_id),
    kind,link_id,turn_id,assistant_turn_id,run_id,happened,?,?
FROM due d JOIN veriq_workspaces w ON w.id=d.workspace_id AND w.deleted=0")
}

async fn deliver(db: &mut Db, uid: i64) -> Result<i64> {
    // This lock precedes the first consistent read. Reverse commit ordering
    // cannot insert an unseen item below an already issued read watermark.
    query("INSERT INTO veriq_notification_cursors(account_id,created_by,updated_by) VALUES(?,?,?) ON DUPLICATE \
            KEY UPDATE id=veriq_notification_cursors.id")
        .bind(uid).bind(uid).bind(uid).execute(&mut *db).await?;
    let cursor: i64 = query_scalar(
        "SELECT through_seq FROM veriq_notification_cursors WHERE account_id=? FOR UPDATE",
    )
    .bind(uid)
    .fetch_one(&mut *db)
    .await?;
    // A restored or lagging cursor must never exclude receipts already in the list.
    let last: Option<i64> =
        query_scalar("SELECT MAX(sequence_no) FROM veriq_account_notifications WHERE account_id=?")
            .bind(uid)
            .fetch_one(&mut *db)
            .await?;
    let start = cursor.max(last.unwrap_or(0));
    let inserted = query(&due())
        .bind(uid)
        .bind(uid)
        .bind(uid)
        .bind(uid)
        .bind(uid)
        .bind(start)
        .bind(uid)
        .bind(uid)
        .execute(&mut *db)
        .await?
        .rows_affected();
    let position = start + inserted as i64;
    if position != cursor {
        query("UPDATE veriq_notification_cursors SET through_seq=? WHERE account_id=?")
            .bind(position)
            .bind(uid)
            .execute(db)
            .await?;
    }
    Ok(position)
}

const JOINS: &str = "
 JOIN veriq_accounts a ON a.id=n.account_id AND a.deleted=0
 JOIN veriq_workspaces w ON w.id=n.workspace_id AND w.deleted=0
 LEFT JOIN veriq_effective_memberships m ON m.workspace_id=n.workspace_id AND m.account_id=a.id AND m.deleted=0
 LEFT JOIN veriq_access_links l ON l.id=n.link_id AND l.email=a.email AND l.purpose='INVITE'
 LEFT JOIN veriq_effective_memberships issuer ON issuer.account_id=l.created_by AND issuer.workspace_id=w.id
 LEFT JOIN veriq_account_profiles profile ON profile.account_id=l.created_by AND profile.deleted=0
 LEFT JOIN veriq_turns t ON t.id=n.turn_id AND t.created_by=a.id AND t.deleted=0 AND t.state='COMPLETED'
 LEFT JOIN veriq_assistant_turns ast ON ast.id=n.assistant_turn_id AND ast.workspace_id=w.id AND ast.created_by=a.id
 AND ast.deleted=0 AND ast.state='COMPLETED' AND JSON_CONTAINS(m.permissions,JSON_QUOTE('edit'))
 LEFT JOIN veriq_conversations c ON c.id=COALESCE(t.conversation_id,ast.conversation_id) AND c.created_by=a.id \
        AND c.workspace_id=w.id
 AND c.deleted=0 AND (ast.id IS NULL OR c.archived=0)
 LEFT JOIN veriq_runs r ON r.id=n.run_id AND r.deleted=0
 LEFT JOIN veriq_plan_runs pr ON pr.run_id=r.id AND pr.deleted=0
 LEFT JOIN veriq_execution_plans p ON p.id=pr.plan_id AND p.deleted=0";
// Recheck membership and the backing row on every read. Invitations
// are addressed to an account before that account joins the workspace.
// An archived assistant session, a revoked editor permission or a retry
// that reopened a run can all hide an existing immutable delivery.
fn scope() -> String {
    format!(" WHERE n.account_id=? AND n.deleted=0 AND (l.id IS NOT NULL OR (m.id IS NOT NULL AND (c.id IS NOT \
            NULL OR p.id IS NOT NULL)))
    AND (n.kind<>'RUN_FINISHED' OR ({FINISHED}))")
}

fn outcome() -> String {
    format!(
        "IF(n.kind='RUN_FINISHED',(SELECT {OUTCOME} {FINAL_ATTEMPTS}
        WHERE j.run_id=r.id AND j.workspace_id=r.workspace_id AND j.deleted=0),NULL)"
    )
}

pub(super) const STATUS: &str = "CASE WHEN l.consumed_at IS NOT NULL THEN 'ACCEPTED'
 WHEN l.deleted=1 OR issuer.id IS NULL OR issuer.deleted=1 OR NOT JSON_CONTAINS(issuer.permissions,\
        JSON_QUOTE('manage_members')) OR issuer.revision<>l.issuer_revision THEN 'REVOKED'
 WHEN l.expires_at<=UTC_TIMESTAMP(6) THEN 'EXPIRED' ELSE 'PENDING' END";
fn projection(full: bool) -> String {
    let source = if full {
        ""
    } else {
        "JOIN selected s ON s.id=n.id"
    };
    let answer = if full {
        "COALESCE(t.answer,ast.answer)"
    } else {
        "LEFT(COALESCE(t.answer,ast.answer),160)"
    };
    format!("SELECT n.public_id,n.kind,n.sequence_no,n.occurred_at,n.read_at,w.public_id AS wid,w.name,n.link_id,
    l.public_id AS invitation,l.role,COALESCE(profile.display_name,'') AS issuer_name,{STATUS} AS invitation_status,
    c.public_id AS session_id,c.title,COALESCE(t.public_id,ast.public_id) AS turn,{answer} AS preview,
    p.name AS plan,r.public_id AS run,
    {} AS outcome FROM veriq_account_notifications n {source} {JOINS} {}",outcome(),scope())
}
fn item(row: &MySqlRow, delivery: bool) -> Value {
    let field = |name: &str| row.get::<Option<String>, _>(name);
    let kind: &str = row.get("kind");
    let mut data = json!({"id":field("public_id"),"kind":kind,"workspaceId":field("wid"),"workspaceName":field("name"),
 "occurredAt":timestamp(row.get("occurred_at")),"readAt":row.get::<Option<PlainDateTime>,_>("read_at").map(timestamp)});
    if delivery {
        data["deliverySequence"] = json!(row.get::<i64, _>("sequence_no").to_string());
    }
    let values = match kind {
        "WORKSPACE_INVITED" => {
            json!({
                "invitationId": field("invitation"),
                "invitationRole": field("role"),
                "invitationStatus": field("invitation_status"),
                "actorName": field("issuer_name")
            })
        }
        "AGENT_REPLY" => {
            json!({
                "sessionId": field("session_id"),
                "turnId": field("turn"),
                "sessionTitle": field("title"),
                "preview": field("preview").unwrap_or_default()
            })
        }
        _ => {
            json!({
                "runId": field("run"),
                "planName": field("plan"),
                "outcome": if kind=="RUN_FINISHED"{field("outcome")}else{None}
            })
        }
    };
    data.as_object_mut()
        .unwrap()
        .extend(values.as_object().unwrap().clone());
    data
}

// A marker describes only the authorized snapshot. The page query and the
// stream must agree even if the last visible row disappears on revocation.
fn fingerprint() -> String {
    format!(
        "CRC32(CONCAT_WS('/',n.sequence_no,n.read_at IS NULL,w.name,{STATUS},c.title,p.name,{}))",
        outcome()
    )
}

async fn stats(db: &mut Db, uid: i64, position: i64) -> Result<(String, i64)> {
    let sql = format!(
        "SELECT COUNT(*) AS total,COUNT(*)-COUNT(n.read_at) AS unread,
        CAST(BIT_XOR({}) AS CHAR) AS marker FROM veriq_account_notifications n {JOINS} {}",
        fingerprint(),
        scope()
    );
    let row = query(&sql).bind(uid).fetch_one(db).await?;
    Ok(summary(&row, position))
}

fn summary(row: &MySqlRow, position: i64) -> (String, i64) {
    let unread = row.get::<i64, _>("unread");
    (
        format!(
            "{position}-{}-{unread}-{}",
            row.get::<i64, _>("total"),
            row.get::<String, _>("marker")
        ),
        unread,
    )
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct Page {
    page: Option<i64>,
    size: Option<i64>,
    unread: bool,
    delivery_order: bool,
    q: String,
    kinds: String,
    sort: String,
}
impl Page {
    /// The delivery cursor is the final tie breaker for ordinary pages.
    /// Alert consumers must follow delivery order across new inserts, so a
    /// saved list sort cannot be combined with that read mode.
    fn order(&self) -> Result<String> {
        if self.delivery_order {
            checked(self.sort.is_empty(), INVALID)?;
            return Ok("n.sequence_no DESC".into());
        }
        let mut terms = Vec::new();
        let mut seen = std::collections::HashSet::new();
        if self.sort.is_empty() {
            terms.push("n.occurred_at DESC".to_string());
        } else {
            for term in self.sort.split(',') {
                let (key, direction) = term.split_once(':').ok_or(INVALID)?;
                checked(seen.insert(key), INVALID)?;
                let column = match key {
                    "time" => "n.occurred_at",
                    "kind" => "n.kind",
                    "read" => "(n.read_at IS NOT NULL)",
                    _ => return Err(INVALID),
                };
                let dir = match direction {
                    "asc" => "ASC",
                    "desc" => "DESC",
                    _ => return Err(INVALID),
                };
                terms.push(format!("{column} {dir}"));
            }
        }
        terms.push("n.sequence_no DESC".into());
        Ok(terms.join(","))
    }
}
/// Read one page and the account-wide marker in one database snapshot.
/// A filter restricts the matching count only. In particular, a search
/// with no results must preserve the unread badge and the read boundary.
async fn list(db: &mut Db, uid: i64, args: &str, position: i64) -> Result<Response> {
    let f: Page = serde_urlencoded::from_str(args).map_err(|_| INVALID)?;
    let page = f.page.unwrap_or(1);
    let size = f.size.unwrap_or(25);
    checked(
        (1..=10000000).contains(&page)
            && (1..=100).contains(&size)
            && f.q.len() <= 512
            && (f.kinds.is_empty()
                || f.kinds.split(',').all(|v| {
                    matches!(
                        v,
                        "WORKSPACE_INVITED" | "AGENT_REPLY" | "RUN_STARTED" | "RUN_FINISHED"
                    )
                })),
        INVALID,
    )?;
    let order = f.order()?;
    // READ COMMITTED gives each statement a new snapshot. Keep the authorized
    // keys, counts and page in one statement so an archive cannot split them.
    // DISTINCT materializes the narrow key set once. Only the selected keys
    // need the projected business fields, including the potentially large answer.
    let search = if f.q.trim().is_empty() {
        ""
    } else {
        " AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',w.name,n.kind,p.name,c.title,profile.display_name,
            LEFT(COALESCE(t.answer,ast.answer),160))))>0"
    };
    let sql = format!(
        "WITH visible AS (
        SELECT DISTINCT n.id,n.sequence_no,n.read_at,n.occurred_at,n.kind,{} AS stamp,
            ((?=0 OR n.read_at IS NULL) AND (?='' OR FIND_IN_SET(n.kind,?)>0){search}) AS matched
        FROM veriq_account_notifications n {JOINS} {}
    ), totals AS (
        SELECT COUNT(*) AS total,COUNT(*)-COUNT(read_at) AS unread,
            COUNT(IF(matched,1,NULL)) AS matches,CAST(BIT_XOR(stamp) AS CHAR) AS marker
        FROM visible
    ), selected AS (
        SELECT n.id FROM visible n WHERE n.matched ORDER BY {order} LIMIT ? OFFSET ?
    ), page_rows AS (
        {}
    )
    SELECT totals.*, n.*,
        (SELECT public_id FROM veriq_account_notifications WHERE account_id=? AND sequence_no<=?
            ORDER BY sequence_no DESC LIMIT 1) AS watermark
    FROM totals LEFT JOIN page_rows n ON TRUE ORDER BY {order}",
        fingerprint(),
        scope(),
        projection(false)
    );
    let mut statement = query(&sql).bind(f.unread).bind(&f.kinds).bind(&f.kinds);
    if !search.is_empty() {
        statement = statement.bind(f.q.trim());
    }
    let rows = statement
        .bind(uid)
        .bind(size)
        .bind((page - 1) * size)
        .bind(uid)
        .bind(uid)
        .bind(position)
        .fetch_all(db)
        .await?;
    // The aggregate always contributes one row, even on an out-of-range page.
    let first = rows.first().ok_or(INVALID)?;
    let total: i64 = first.try_get("matches")?;
    let (revision, unread) = summary(first, position);
    let through: Option<String> = first.try_get("watermark")?;
    let items: Vec<_> = rows
        .iter()
        .filter(|row| row.get::<Option<i64>, _>("sequence_no").is_some())
        .map(|row| item(row, f.delivery_order))
        .collect();
    let mut data = json!({
        "items":items,"page":page,"size":size,"total":total,"totalPages":(total+size-1)/size,
        "unreadCount":unread,"readThrough":through.unwrap_or_else(||Uuid::nil().to_string())
    });
    // Responses to the list and overview may arrive out of order.
    data["deliveryThrough"] = json!(position.to_string());
    if f.delivery_order {
        data["deliveryRevision"] = json!(revision);
    }
    Ok(response(data))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Through {
    through: Uuid,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Seen {
    workspace_id: Uuid,
    session_id: Uuid,
    turn_id: Uuid,
}
async fn detail(db: &mut Db, uid: i64, key: &str) -> Result<MySqlRow> {
    let id = Uuid::parse_str(key).map_err(|_| INVALID)?;
    Ok(query(&format!("{} AND n.public_id=?", projection(true)))
        .bind(uid)
        .bind(id.to_string())
        .fetch_one(db)
        .await?)
}

/// Enter with an authenticated employee and a caller-owned transaction.
/// Delivery takes the account lock before inspecting an item. The caller
/// must commit the receipt, read markers and any acceptance as a unit.
/// Returning a fault must not publish a newer watermark to other readers.
pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    uid: i64,
    path: &[&str],
) -> Result<Response> {
    checked(r.employee.is_none(), FORBIDDEN)?;
    let position = deliver(db, uid).await?;
    if r.method == "GET" && path.is_empty() {
        return list(db, uid, r.query, position).await;
    }
    checked(r.query.is_empty(), INVALID)?;
    match (r.method, path) {
        ("POST", ["read-all"]) => {
            let p: Through = parse(r.body)?;
            let through: i64 = if p.through.is_nil() {
                0
            } else {
                query_scalar("SELECT sequence_no FROM veriq_account_notifications WHERE account_id=? AND public_id=?")
            .bind(uid).bind(p.through.to_string()).fetch_one(&mut *db).await?
            };
            let count = mark_through(db, uid, through).await?;
            Ok(response(json!({"updated":count})))
        }
        ("POST", ["agent-seen"]) => {
            let input: Seen = parse(r.body)?;
            let key: String = query_scalar(&format!(
                "SELECT n.public_id  FROM veriq_account_notifications n {JOINS} {} AND w.public_id=? AND \
                        c.public_id=? AND COALESCE(t.public_id,ast.public_id)=?",scope()
            ))
            .bind(uid)
            .bind(input.workspace_id.to_string())
            .bind(input.session_id.to_string())
            .bind(input.turn_id.to_string())
            .fetch_one(&mut *db)
            .await?;
            mark(db, uid, &key).await?;
            Ok(response(json!({"acknowledged":true})))
        }
        ("GET", [key]) => Ok(response(item(&detail(db, uid, key).await?, false))),
        ("POST", [key, action @ ("read" | "accept")]) => {
            let _: Empty = parse(r.body)?;
            let row = detail(db, uid, key).await?;
            if *action == "accept" {
                let link = row.get::<Option<i64>, _>("link_id").ok_or(INVALID)?;
                veriq_identity::accept_for_account(db, uid, link).await?;
                mark(db, uid, row.get("public_id")).await?;
                Ok(response(json!({"workspaceId":row.get::<String,_>("wid")})))
            } else {
                mark(db, uid, row.get("public_id")).await?;
                Ok(response(item(&detail(db, uid, key).await?, false)))
            }
        }
        _ => Err(MISSING),
    }
}
async fn mark_through(db: &mut Db, uid: i64, through: i64) -> Result<u64> {
    let sql = format!(
        "UPDATE veriq_account_notifications n {JOINS} SET n.read_at=UTC_TIMESTAMP(6),\
            n.updated_by=n.account_id
        {} AND n.sequence_no<=? AND n.read_at IS NULL",
        scope()
    );
    let changed = query(&sql)
        .bind(uid)
        .bind(through)
        .execute(&mut *db)
        .await?
        .rows_affected();
    touch_if_read(db, uid, changed).await?;
    Ok(changed)
}
async fn mark(db: &mut Db, uid: i64, key: &str) -> Result<()> {
    let changed = query(&format!(
        "UPDATE veriq_account_notifications n {JOINS} SET n.read_at=UTC_TIMESTAMP(6),n.updated_by=?
        {} AND n.public_id=? AND n.read_at IS NULL",
        scope()
    ))
    .bind(uid)
    .bind(uid)
    .bind(key)
    .execute(&mut *db)
    .await?
    .rows_affected();
    touch_if_read(db, uid, changed).await
}

// Readers already hold the cursor lock. Advance its change time in the same
// transaction as a read receipt without allocating another delivery number.
async fn touch_if_read(db: &mut Db, uid: i64, changed: u64) -> Result<()> {
    if changed > 0 {
        query(
            "UPDATE veriq_notification_cursors
               SET updated_at=GREATEST(UTC_TIMESTAMP(6),TIMESTAMPADD(MICROSECOND,1,updated_at))
               WHERE account_id=?",
        )
        .bind(uid)
        .execute(db)
        .await?;
    }
    Ok(())
}

// Only an opaque invalidation marker is shared. Each stream authenticates at
// the original cadence, including when another device observed the account.
use std::{collections::HashMap, sync::Mutex};
use tokio::time::Instant;
const INTERVAL: Duration = Duration::from_secs(2);
const RECONCILE: Duration = Duration::from_secs(12);
type Round = tokio::sync::Mutex<Option<Sample>>;

#[derive(Clone)]
struct Sample {
    next: Instant,
    reconcile: Instant,
    stamp: String,
    cursor: Option<PlainDateTime>,
    marker: String,
}

impl Sample {
    // Check all three conditions after authenticating the requesting
    // stream. A missing cursor is different from an empty inbox. It can
    // indicate a restore that has not replayed the delivery high key yet.
    fn unchanged(&self, now: Instant, stamp: &str, cursor: Option<PlainDateTime>) -> bool {
        self.reconcile > now && self.stamp == stamp && self.cursor == cursor && cursor.is_some()
    }
}

// The cursor covers acknowledgements from other replicas. Membership and
// workspace event keys catch publication, completion and access changes.
// Invitations may precede membership, so use the indexed high key only as
// an internal wake-up hint. Never expose it or grant access on this basis.
// Expiry, missed invalidations and out-of-order commits are reconciled on
// a fixed deadline which idle polls must never extend.
async fn change_stamp(db: &mut Db, uid: i64) -> Result<String> {
    Ok(query_scalar("SELECT CAST(CONCAT_WS('/',
        (SELECT MAX(id) FROM veriq_access_links),
        COUNT(*),BIT_XOR(CRC32(CONCAT_WS('/',m.workspace_id,m.revision,m.updated_at,m.archived,m.permissions,
        (SELECT e.id FROM veriq_audit_events e WHERE e.workspace_id=m.workspace_id ORDER BY e.id DESC LIMIT \
            1))))) AS CHAR CHARACTER SET utf8mb4)
        FROM veriq_effective_memberships m WHERE m.account_id=? AND m.deleted=0")
        .bind(uid).fetch_one(db).await?)
}

async fn cursor_time(db: &mut Db, uid: i64) -> Result<Option<PlainDateTime>> {
    Ok(
        query_scalar("SELECT updated_at FROM veriq_notification_cursors WHERE account_id=?")
            .bind(uid)
            .fetch_optional(db)
            .await?,
    )
}
#[derive(Default)]
struct AccountSignal {
    subscribers: usize,
    round: Arc<Round>,
}
#[derive(Clone, Default)]
pub(super) struct Signals(Arc<Mutex<HashMap<i64, AccountSignal>>>);
struct Subscription {
    owner: i64,
    registry: Signals,
    round: Arc<Round>,
}
impl Signals {
    fn subscribe(&self, owner: i64) -> Subscription {
        let mut registry = self.0.lock().unwrap();
        let account = registry.entry(owner).or_default();
        account.subscribers += 1;
        Subscription {
            owner,
            registry: self.clone(),
            round: account.round.clone(),
        }
    }
}
// An SSE client can close its tab without sending another request. Remove
// its registration on cancellation as well as on a graceful stream end.
impl Drop for Subscription {
    fn drop(&mut self) {
        let mut registry = self.registry.0.lock().unwrap();
        // The Arc itself may outlive the guard when two streams drop concurrently.
        let account = registry.get_mut(&self.owner).unwrap();
        account.subscribers -= 1;
        if account.subscribers == 0 {
            registry.remove(&self.owner);
        }
    }
}

async fn revision(r: &Request<'_>, subscriber: Option<&Subscription>) -> Result<(i64, Sample)> {
    // Wait on the account round before taking a pool connection. Every live
    // token is revalidated, even when a sibling has just computed the marker.
    let mut due = match subscriber {
        Some(s) => Some(s.round.lock().await),
        None => None,
    };
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    checked(subscriber.is_none_or(|s| s.owner == uid), UNAUTH)?;
    let previous = due.as_deref().and_then(Option::as_ref);
    let now = Instant::now();
    if let Some(last) = previous.filter(|last| last.next > now) {
        tx.commit().await?;
        return Ok((uid, last.clone()));
    }
    // Sample before delivery. A concurrent commit can cause an extra refresh
    // but cannot advance the hint past an event omitted by this snapshot.
    let stamp = change_stamp(&mut tx, uid).await?;
    let cursor = cursor_time(&mut tx, uid).await?;
    let sample = if let Some(last) = previous.filter(|last| last.unchanged(now, &stamp, cursor)) {
        Sample {
            next: now + INTERVAL,
            ..last.clone()
        }
    } else {
        let position = deliver(&mut tx, uid).await?;
        let (marker, _) = stats(&mut tx, uid, position).await?;
        Sample {
            next: Instant::now() + INTERVAL,
            reconcile: now + RECONCILE,
            stamp,
            // Only this transaction can move its locked cursor before commit.
            // Cache the time after our own insert to avoid a spurious full scan.
            cursor: cursor_time(&mut tx, uid).await?,
            marker,
        }
    };
    tx.commit().await?;
    if let Some(ref mut slot) = due {
        **slot = Some(sample.clone());
    }
    Ok((uid, sample))
}

/// Publish only opaque invalidations. The client must fetch items again
/// through the authorized list path, including on reconnect. A stream is
/// bound to the account authenticated by its initial request and ends if
/// the credentials become invalid or the process starts draining.
pub(super) async fn stream(r: &Request<'_>) -> Result<Response> {
    let _: Empty = parse(r.body)?;
    checked(r.employee.is_none() && r.query.is_empty(), FORBIDDEN)?;
    // Initial and reconnect reads always drain their own delivery batch.
    let (uid, first) = revision(r, None).await?;
    let subscriber = r.app.inbox_signals.subscribe(uid);
    // Reconnects always perform an authorized read. A concurrent stream can
    // already have a newer round, so never replace one with the initial read.
    subscriber
        .round
        .lock()
        .await
        .get_or_insert_with(|| first.clone());
    let headers = r.headers.clone();
    let app = r.app.clone();
    let events = async_stream::stream! {
        let stream_lifetime=crate::traffic::Stream::open();
        let request=Request{
            employee:None,app:&app,headers:&headers,rid:"notifications",query:"",method:"POST",body:b"{}"
        };
        let mut previous=String::new();
        let mut current=first.marker;
        let mut next=first.next;
        while !app.stopping(){
            if current!=previous{
                yield Ok::<_,std::convert::Infallible>(Event::default().event("inbox")
                    .data(json!({"revision":current}).to_string()));
                previous=current;
            }
            tokio::select!{
                _=app.shutdown.wait()=>break,
                _=tokio::time::sleep_until(next)=>{}
            }
            if app.stopping(){break;}
            let Ok((_,sample))=revision(&request,Some(&subscriber)).await else{break};
            current=sample.marker;
            next=sample.next;
        }
        stream_lifetime.finish();
    };
    Ok(Sse::new(events)
        .keep_alive(KeepAlive::default())
        .into_response())
}

#[cfg(test)]
mod tests;
