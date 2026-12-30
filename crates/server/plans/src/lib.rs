//! Durable daily triggers. The control plane owns the transaction around dispatch.
//! Each tick admits at most one due trigger and advances at most one sequential dependency.
//! Separate transactions let a waiting job progress even while the schedule queue is overdue.
mod sequential;
use jiff::{
    Timestamp,
    civil::Time as WallTime,
    tz::{AmbiguousOffset, TimeZone},
};
/// Reopen a released attempt only while its run and downstream jobs still permit a retry.
pub use sequential::retry;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{MySqlPool, Row, mysql::MySqlRow, query, query_scalar};
use sqlx_mysql::MySqlConnection as Db;
use time::{PlainDateTime, Time};
use uuid::Uuid;

/// A caller-facing plan error preserves domain conflicts without exposing database diagnostics.
#[derive(Debug, Clone, Copy)]
pub struct PlanError {
    /// Distinguish invalid submissions and stale revisions from retriable storage failures.
    pub status: u16,
    /// Stable machine-readable reason shared by request handlers and scheduled dispatch.
    pub code: &'static str,
}
impl std::fmt::Display for PlanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code)
    }
}
impl std::error::Error for PlanError {}
type Result<T> = std::result::Result<T, PlanError>;
const INPUT: PlanError = PlanError {
    status: 422,
    code: "INVALID_PLAN",
};
const CONFLICT: PlanError = PlanError {
    status: 409,
    code: "PLAN_CONFLICT",
};
const MISSING: PlanError = PlanError {
    status: 404,
    code: "PLAN_TARGET_MISSING",
};
const DENIED: PlanError = PlanError {
    status: 403,
    code: "PLAN_FORBIDDEN",
};
// Keep the asset failure category intact. A rejected pinned dependency needs an operator decision,
// whereas an unavailable asset store should leave the occurrence eligible for another scheduler.
impl From<veriq_assets::AssetError> for PlanError {
    fn from(e: veriq_assets::AssetError) -> Self {
        Self {
            status: e.status,
            code: e.code,
        }
    }
}
// The scheduler suspends plans for permanent input or authorization errors only.
// Preserve transient storage faults as unavailable so a deadlock cannot disable a valid plan.
impl From<sqlx::Error> for PlanError {
    fn from(e: sqlx::Error) -> Self {
        if matches!(e, sqlx::Error::RowNotFound) {
            MISSING
        } else if e
            .as_database_error()
            .is_some_and(|v| v.is_unique_violation())
        {
            CONFLICT
        } else {
            PlanError {
                status: 503,
                code: "PLAN_STORAGE_UNAVAILABLE",
            }
        }
    }
}
fn parse<T: DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| INPUT)
}
fn id() -> String {
    Uuid::new_v4().to_string()
}
/// Canonical object ordering makes a replay independent of JSON key order.
/// Array order is significant because it determines the matrix index and sequential dependencies.
fn hash(value: Value) -> Vec<u8> {
    Sha256::digest(veriq_crypto::canonical_json(value)).to_vec()
}

/// Describe a daily wall-clock rule and an ordered set of inputs for a single publication. The server
/// derives the workspace and author from the authenticated operation and computes the first UTC
/// occurrence.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
    name: String,
    publication_id: Uuid,
    matrix: Vec<serde_json::Map<String, Value>>,
    time_zone: String,
    at: String,
    fold: String,
    missed: String,
    sequential: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Trigger {
    plan_id: Uuid,
    revision: i64,
    request_id: Uuid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Enable {
    plan_id: Uuid,
    revision: i64,
    enabled: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    #[serde(default = "first")]
    page: i64,
    #[serde(default = "size")]
    size: i64,
}
fn first() -> i64 {
    1
}
fn size() -> i64 {
    25
}

// Only accept names from the embedded IANA database. Repeated lookups reuse Jiff's zone cache.
// Nodes must not disagree based on the host OS's zone files or user-supplied fixed offsets.
fn named_zone(name: &str) -> Option<TimeZone> {
    let tz = TimeZone::get(name).ok()?;
    (!tz.is_unknown() && tz.iana_name() == Some(name)).then_some(tz)
}

/// Require the exact IANA name understood by every scheduler replica.
/// Unknown zones and case variants cannot silently resolve to a different local calendar.
/// Use the same check for user preferences and execution plans when a stable named zone is required. A
/// fixed offset cannot describe the future clock changes that affect a daily schedule.
/// Check the exact persisted name before presenting the next scheduled instant to the operator.
/// ```
/// use veriq_plans::valid_time_zone;
/// assert!(valid_time_zone("America/New_York"));
/// assert!(!valid_time_zone("america/new_york"));
/// assert!(!valid_time_zone("-05:00"));
/// assert!(!valid_time_zone("Unknown/Zone"));
/// ```
pub fn valid_time_zone(name: &str) -> bool {
    named_zone(name).is_some()
}

// SQL DATETIME(6) values are UTC. Resolve an ambiguous local time once per date
// and skip gaps, including dates skipped altogether by a change to the local calendar.
fn next(now: PlainDateTime, zone: &str, time: Time, fold: &str) -> Result<PlainDateTime> {
    let zone = named_zone(zone).ok_or(INPUT)?;
    let instant =
        Timestamp::from_nanosecond(now.assume_utc().unix_timestamp_nanos()).map_err(|_| INPUT)?;
    // Start on the calendar date containing this instant in the requested zone. Using the UTC date
    // would miss an upcoming local occurrence near the international date line.
    let mut date = zone.to_datetime(instant).date();
    let wall = WallTime::new(
        time.hour() as i8,
        time.minute() as i8,
        time.second() as i8,
        time.nanosecond() as i32,
    )
    .map_err(|_| INPUT)?;
    // Search a bounded number of local dates. A gap may invalidate an entire date, so stepping by a
    // fixed duration or immediately rejecting the first gap would both produce incorrect schedules.
    for _ in 0..4 {
        let local = zone.to_ambiguous_timestamp(date.to_datetime(wall));
        if !matches!(local.offset(), AmbiguousOffset::Gap { .. }) {
            let chosen = match fold {
                "FIRST" => local.earlier(),
                "SECOND" => local.later(),
                _ => return Err(INPUT),
            }
            .map_err(|_| INPUT)?;
            // The selected fold is the only occurrence for this calendar date. Equality means
            // the trigger is due now, so the next calculation must move to a later local date.
            if chosen > instant {
                return time::OffsetDateTime::from_unix_timestamp_nanos(chosen.as_nanosecond())
                    .map(veriq_clock::plain)
                    .map_err(|_| INPUT);
            }
        }
        // Advance the civil date and reconstruct the same wall time. Adding twenty-four hours to the
        // previous instant would move the job by an hour across a daylight saving transition.
        date = date.tomorrow().map_err(|_| INPUT)?;
    }
    Err(INPUT)
}

/// Derive the next occurrence from the stored rule and the supplied database time. The previous due
/// instant may be days old after downtime and must not drive a cascade of catch-up runs.
fn following(p: &MySqlRow, now: PlainDateTime) -> Result<PlainDateTime> {
    next(
        now,
        p.get("zone_name"),
        p.get("wall_time"),
        p.get("fold_policy"),
    )
}
/// Recheck the initiating account and workspace grant when a plan runs unattended.
async fn authorized(db: &mut Db, w: i64, uid: i64) -> Result<bool> {
    Ok(query(
        "SELECT m.id FROM veriq_effective_memberships m JOIN veriq_accounts a ON a.id=m.account_id \
        JOIN veriq_workspaces w ON w.id=m.workspace_id WHERE m.workspace_id=? AND m.account_id=? \
        AND JSON_CONTAINS(m.permissions,JSON_QUOTE('edit')) AND JSON_CONTAINS(m.permissions,\
        JSON_QUOTE('execute')) AND m.deleted=0 AND a.deleted=0 AND NOT EXISTS(SELECT 1 \
        FROM veriq_account_security sec WHERE sec.account_id=a.id AND sec.disabled=1 FOR SHARE) \
        AND w.deleted=0 FOR SHARE",
    )
    .bind(w)
    .bind(uid)
    .fetch_optional(db)
    .await?
    .is_some())
}
/// Write the plan transition on the same connection as its business effect. A caller that cannot record
/// the event must abandon the pending trigger or configuration change.
async fn audit(db: &mut Db, w: i64, uid: i64, op: &str, target: &str, key: &str) -> Result<()> {
    veriq_audit::record(
        db,
        w,
        &uid.to_string(),
        op,
        target,
        veriq_audit::Keys::Request(key),
    )
    .await?;
    Ok(())
}
/// Lock the workspace-scoped plan before comparing revisions or changing its next trigger.
async fn locked(db: &mut Db, w: i64, key: Uuid, revision: i64) -> Result<MySqlRow> {
    let row = query(
        "SELECT *,UTC_TIMESTAMP(6) AS utc_now FROM veriq_execution_plans WHERE workspace_id=? \
            AND public_id=? AND next_at IS NOT NULL AND deleted=0 FOR UPDATE",
    )
    .bind(w)
    .bind(key.to_string())
    .fetch_one(db)
    .await?;
    if revision != row.get::<i64, _>("revision") {
        return Err(CONFLICT);
    }
    Ok(row)
}

/// Apply a plan action under the caller's transaction and current workspace execution grant.
/// Authorization, revision checks, dependent writes and audit receipts must commit together.
pub async fn dispatch(
    db: &mut Db,
    workspace: i64,
    actor: i64,
    action: &str,
    input: Value,
) -> Result<Value> {
    if !authorized(db, workspace, actor).await? {
        return Err(DENIED);
    }
    match action {
        "create" => {
            let p: Create = parse(input)?;
            if p.name.trim().is_empty()
                || p.name.len() > 200
                || p.at.len() != 5
                || !matches!(p.fold.as_str(), "FIRST" | "SECOND")
                || !matches!(p.missed.as_str(), "SKIP" | "CATCH_UP")
                || !(1..=100).contains(&p.matrix.len())
                || p.matrix.iter().any(|m| json!(m).to_string().len() > 131072)
            {
                return Err(INPUT);
            }
            // The wire format names a wall minute. Parse it independently of the session time zone and
            // resolve ambiguity only after loading the workspace publication and SQL clock.
            let time = Time::parse(&p.at, time::macros::format_description!("[hour]:[minute]"))
                .map_err(|_| INPUT)?;
            let (publication,now):(i64,PlainDateTime)=sqlx::query_as("SELECT id,UTC_TIMESTAMP(6) \
                FROM veriq_publications WHERE workspace_id=? AND public_id=? AND deleted=0 FOR SHARE")
                .bind(workspace).bind(p.publication_id.to_string()).fetch_one(&mut *db).await?;
            let due = next(now, &p.time_zone, time, &p.fold)?;
            let plan = id();
            // Check each matrix row against the publication before storing a recurring schedule. The
            // actual run prepares its own inputs again because dependencies can change between creation
            // and dispatch.
            veriq_assets::execution::prepare(db, workspace, publication, &plan, &json!(p.matrix))
                .await?;
            query(
                "INSERT INTO veriq_execution_plans(public_id,workspace_id,publication_id,name,matrix,\
                sequential,zone_name,wall_time,fold_policy,missed_policy,next_at,created_by,\
                updated_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
                .bind(&plan)
            .bind(workspace)
            .bind(publication)
            .bind(p.name)
            .bind(json!(p.matrix))
            .bind(p.sequential)
                .bind(p.time_zone)
            .bind(time)
            .bind(p.fold)
            .bind(p.missed)
            .bind(due)
            .bind(actor)
            .bind(actor)
            .execute(&mut *db)
            .await?;
            audit(db, workspace, actor, "plan.create", &plan, &plan).await?;
            Ok(json!({"planId":plan,"revision":1,"nextAt":veriq_clock::stamp(due.assume_utc())}))
        }
        "setEnabled" => {
            let cmd: Enable = parse(input)?;
            let plan = locked(db, workspace, cmd.plan_id, cmd.revision).await?;
            // Recompute from the current clock on an enablement edit. An occurrence missed while the
            // plan was disabled must not become a pending run just because scheduling resumed.
            let due = following(&plan, plan.get("utc_now"))?;
            query("UPDATE veriq_execution_plans SET enabled=?,revision=revision+1,next_at=?,updated_by=? WHERE id=?")
                .bind(cmd.enabled)
            .bind(due)
            .bind(actor)
            .bind(plan.get::<i64,_>("id"))
            .execute(&mut *db)
            .await?;
            audit(
                db,
                workspace,
                actor,
                "plan.enable",
                &cmd.plan_id.to_string(),
                &id(),
            )
            .await?;
            Ok(json!({
                "planId": cmd.plan_id,
                "revision": cmd.revision+1,
                "enabled": cmd.enabled,
                "nextAt": veriq_clock::stamp(due.assume_utc()),
            }))
        }
        "trigger" => {
            let cmd: Trigger = parse(input)?;
            let plan = locked(db, workspace, cmd.plan_id, cmd.revision).await?;
            if !plan.get::<bool, _>("enabled") {
                return Err(CONFLICT);
            }
            // A manual request has its own replay namespace and does not consume the next daily
            // occurrence. Retrying the same request ID can recover the original run.
            enqueue(db, &plan, actor, format!("manual:{}", cmd.request_id), None).await
        }
        "list" => {
            let Page { page, size } = parse(input)?;
            if !(1..=100).contains(&size) || page < 1 || page > i32::MAX.into() {
                return Err(INPUT);
            }
            let total: i64 = query_scalar(
                "SELECT COUNT(*) FROM veriq_execution_plans WHERE workspace_id=? AND next_at IS NOT NULL AND deleted=0",
            )
            .bind(workspace)
            .fetch_one(&mut *db)
            .await?;
            let rows = query(
                "SELECT p.*,v.public_id AS publication FROM veriq_execution_plans p \
                    JOIN veriq_publications v ON v.id=p.publication_id WHERE p.workspace_id=? \
                    AND p.next_at IS NOT NULL AND p.deleted=0 ORDER BY p.id DESC LIMIT ? OFFSET ?",
            )
            .bind(workspace)
            .bind(size)
            .bind((page - 1) * size)
            .fetch_all(db)
            .await?;
            let items:Vec<Value>=rows.iter().map(|r|json!({
                "planId":r.get::<&str,_>("public_id"),"publicationId":r.get::<&str,_>("publication"),
                "name":r.get::<&str,_>("name"),"revision":r.get::<i64,_>("revision"),
                "enabled":r.get::<bool,_>("enabled"),
                "timeZone":r.get::<&str,_>("zone_name"),
                "at":r.get::<Time,_>("wall_time")
                    .format(time::macros::format_description!("[hour]:[minute]")).expect("wall time"),
                "fold":r.get::<&str,_>("fold_policy"),"missed":r.get::<&str,_>("missed_policy"),
                "sequential":r.get::<bool,_>("sequential"),
                "nextAt":veriq_clock::stamp(r.get::<PlainDateTime,_>("next_at").assume_utc())
            })).collect();
            Ok(json!({"page":page,"size":size,"total":total,"items":items}))
        }
        _ => Err(MISSING),
    }
}
/// Materialize a scheduled or manual trigger for a member acting on their own behalf.
/// Keep the plan lock until its run, all job inputs and the associated receipt have committed.
pub async fn enqueue(
    db: &mut Db,
    p: &MySqlRow,
    uid: i64,
    key: String,
    scheduled: Option<PlainDateTime>,
) -> Result<Value> {
    enqueue_by(db, p, uid, uid, key, scheduled, &Default::default()).await
}

/// Materialize the matrix once for a workspace, submitting principal and request key.
/// The plan run records the accountable workspace member. Run ownership, job authorization
/// and the audit actor remain the submitting principal when a delegated token is used.
pub async fn enqueue_by(
    db: &mut Db,
    p: &MySqlRow,
    uid: i64,
    member: i64,
    key: String,
    scheduled: Option<PlainDateTime>,
    files: &std::collections::BTreeMap<Uuid, Uuid>,
) -> Result<Value> {
    let w: i64 = p.get("workspace_id");
    // Read all execution inputs from the same locked revision. A caller-supplied publication or matrix
    // would break the connection between the plan receipt and the jobs it names.
    let version: i64 = p.get("revision");
    let plan: i64 = p.get("id");
    let publication: i64 = p.get("publication_id");
    let matrix: Value = p.get("matrix");
    let sequential: bool = p.get("sequential");
    query(
        "SELECT id FROM veriq_publications WHERE id=? AND workspace_id=? AND deleted=0 FOR SHARE",
    )
    .bind(publication)
    .bind(w)
    .fetch_one(&mut *db)
    .await?;
    // Existing requests without file substitutions keep their original digest. A replay
    // with different file versions must conflict even when the plan revision is unchanged.
    let mut inputs = json!([plan, version, publication, scheduled, matrix, sequential]);
    if !files.is_empty() {
        inputs.as_array_mut().ok_or(CONFLICT)?.push(json!(files));
    }
    let digest = hash(inputs);
    // Propose a fresh public ID and let the database decide ownership through the request's unique key.
    // An existing row keeps its original ID and digest even when this submission conflicts.
    let run = id();
    query(
        "INSERT INTO veriq_runs(workspace_id,public_id,request_key,digest,publication_id,created_by) \
        VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id")
        .bind(w)
            .bind(&run)
            .bind(&key)
            .bind(&digest)
            .bind(publication)
            .bind(uid)
            .execute(&mut *db)
            .await?;
    // Read the winning receipt by workspace, submitting principal and request key. The generated
    // candidate ID cannot identify a previous submission after a client lost its response.
    let (pk, original, old): (i64, String, Vec<u8>) = sqlx::query_as(
        "SELECT id,public_id,digest FROM veriq_runs \
            WHERE workspace_id=? AND created_by=? AND request_key=? FOR UPDATE",
    )
    .bind(w)
    .bind(uid)
    .bind(&key)
    .fetch_one(&mut *db)
    .await?;
    if digest != old {
        return Err(CONFLICT);
    }
    // The insert may have found an existing receipt. Only the transaction that created the
    // run may bind assets, allocate matrix jobs and write a new audit event.
    if original == run {
        query(
            "INSERT INTO veriq_plan_runs(workspace_id,plan_id,plan_revision,run_id,scheduled_at,matrix_hash,\
            sequential,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?)")
            .bind(w)
            .bind(plan)
            .bind(version)
            .bind(pk)
            .bind(scheduled)
            .bind(hash(matrix.clone()))
            .bind(sequential)
            .bind(member)
            .bind(uid)
            .execute(&mut *db)
            .await?;
        // Perform file substitution on the prepared rows before persisting any job. A rejected
        // substitution must roll back the parent run and the plan receipt as one unit.
        let mut rows = veriq_assets::execution::prepare(db, w, publication, &run, &matrix).await?;
        veriq_assets::execution::files::substitute(db, w, &mut rows, files).await?;
        // Keep matrix position stable across preparation, storage and execution. Sequential plans
        // expose only the first row to workers until the scheduler verifies its outcome and release.
        for (index, job) in rows.into_iter().enumerate() {
            let job_id = query(
                "INSERT INTO veriq_jobs(workspace_id,public_id,run_id,publication_id,matrix_index,\
                    payload,state,created_by) VALUES(?,?,?,?,?,?,?,?)",
            )
            .bind(w)
            .bind(&job.id)
            .bind(pk)
            .bind(job.publication)
            .bind(index as i32)
            .bind(job.payload())
            .bind(if sequential && index > 0 {
                "WAITING"
            } else {
                "QUEUED"
            })
            .bind(uid)
            .execute(&mut *db)
            .await?
            .last_insert_id() as i64;
            // Bind job-specific resources to the actual inserted key. The publication and payload alone
            // do not identify which matrix row owns those bindings.
            job.persist(db, w, uid, job_id).await?;
        }
        audit(db, w, uid, "plan.trigger", &run, &key).await?;
    }
    Ok(json!({"runId":original}))
}

/// Give each scheduler iteration one due plan and one dependency advancement. Finish the
/// plan transaction first so competing replicas never hold plan locks while selecting a run.
pub async fn tick(pool: &MySqlPool) -> anyhow::Result<bool> {
    let planned = due(pool).await?;
    let mut tx = pool.begin().await?;
    // Always attempt dependency advancement after a successful due-plan pass, even when that pass made
    // progress. Short-circuiting on planned would starve waiting jobs during a schedule backlog.
    let advanced = sequential::advance(&mut tx).await?;
    tx.commit().await?;
    Ok(planned || advanced)
}

/// A suspended or skipped schedule consumes only the due-plan part of this iteration.
async fn due(pool: &MySqlPool) -> anyhow::Result<bool> {
    let mut tx = pool.begin().await?;
    // Creating a run and advancing its clock share one transaction. After a disconnect,
    // either both changes are visible or the same occurrence remains eligible for another worker.
    let plan = query(
        "SELECT *,UTC_TIMESTAMP(6) AS utc_now FROM veriq_execution_plans WHERE enabled=1 \
            AND deleted=0 AND next_at<=UTC_TIMESTAMP(6) ORDER BY next_at,id LIMIT 1 \
            FOR UPDATE SKIP LOCKED",
    )
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(plan) = plan {
        let uid: i64 = plan.get("created_by");
        let w: i64 = plan.get("workspace_id");
        let now: PlainDateTime = plan.get("utc_now");
        let due: PlainDateTime = plan.get("next_at");
        let pk: i64 = plan.get("id");
        // Use the persisted schedule occurrence, including its revision and SQL microseconds.
        // A retry after a lost reply must identify the same occurrence regardless of local time.
        let key = format!(
            "scheduled:{pk}:{}:{}",
            plan.get::<i64, _>("revision"),
            due.assume_utc().unix_timestamp_nanos().div_euclid(1000)
        );
        // Revalidate the original member and publication before deciding how to handle lateness. A
        // disabled account must suspend the schedule even when this particular occurrence would have
        // been skipped.
        let enabled = authorized(&mut tx, w, uid).await?
            && query(
                "SELECT id FROM veriq_publications WHERE id=? AND workspace_id=? AND deleted=0 FOR SHARE",
            )
            .bind(plan.get::<i64, _>("publication_id"))
            .bind(w)
            .fetch_optional(&mut *tx)
            .await?
            .is_some();
        if !enabled {
            query(
                "UPDATE veriq_execution_plans SET enabled=0,revision=revision+1,updated_by=0 WHERE id=?",
            )
            .bind(pk)
            .execute(&mut *tx)
            .await?;
            audit(&mut tx, w, 0, "plan.suspended", plan.get("public_id"), &key).await?;
        } else {
            // CATCH_UP coalesces any number of missed days to one run.
            // Allow a normal polling delay of less than one minute for either policy. Beyond that
            // window, only an explicit catch-up policy permits execution.
            if (now - due).whole_seconds() < 60
                || plan.get::<&str, _>("missed_policy") == "CATCH_UP"
            {
                // A bad or revoked pin suspends only this plan. Roll back any
                // partially created run before recording the suspension.
                use sqlx::Acquire;
                let mut nested = tx.begin().await?;
                match enqueue(&mut nested, &plan, uid, key.clone(), Some(due)).await {
                    Ok(_) => nested.commit().await?,
                    Err(e) if matches!(e.status, 403 | 404 | 409 | 422) => {
                        nested.rollback().await?;
                        query("UPDATE veriq_execution_plans SET enabled=0,revision=revision+1,updated_by=0 \
                            WHERE id=?").bind(pk).execute(&mut *tx).await?;
                        audit(&mut tx, w, 0, "plan.suspended", plan.get("public_id"), &key).await?;
                        tx.commit().await?;
                        return Ok(true);
                    }
                    // A transient store failure is recoverable. Propagate it so the outer transaction
                    // leaves the due time and enabled flag untouched for the next poll.
                    Err(e) => return Err(e.into()),
                }
            } else {
                audit(&mut tx, w, 0, "plan.missed", plan.get("public_id"), &key).await?;
            }
            query("UPDATE veriq_execution_plans SET next_at=?,updated_by=0 WHERE id=?")
                .bind(following(&plan, now)?)
                .bind(pk)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        return Ok(true);
    }
    tx.commit().await?;
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    /// Equal UTC instants cannot enqueue a second copy at leap-day or year boundaries.
    #[test]
    fn next_trigger_is_strict_at_database_microsecond_precision() {
        for (due, tomorrow) in [
            (
                time::macros::datetime!(2028-02-29 00:00),
                time::macros::datetime!(2028-03-01 00:00),
            ),
            (
                time::macros::datetime!(2026-12-31 23:59),
                time::macros::datetime!(2027-01-01 23:59),
            ),
        ] {
            let before = due - time::Duration::microseconds(1);
            assert_eq!(next(before, "UTC", due.time(), "FIRST").unwrap(), due);
            assert_eq!(next(due, "UTC", due.time(), "FIRST").unwrap(), tomorrow);
        }
    }

    /// Invalid schedule metadata must fail instead of falling back to the host's local clock.
    #[test]
    fn invalid_fold_or_time_zone_rejects_a_persisted_schedule() {
        let now = time::macros::datetime!(2026-03-01 00:00);
        for (zone, fold) in [
            ("UTC", "first"),
            ("UTC", ""),
            ("+00:00", "FIRST"),
            ("UTC ", "SECOND"),
        ] {
            let err = next(now, zone, now.time(), fold).unwrap_err();
            assert_eq!((err.status, err.code), (422, "INVALID_PLAN"));
        }
    }

    /// A request retry may reorder object fields but must preserve the sequence of matrix rows.
    #[test]
    fn request_digest_distinguishes_matrix_order_and_pinned_inputs() {
        let original = json!([{"name":"alpha","version":1},{"name":"beta","version":2}]);
        let reordered = json!([{"version":1,"name":"alpha"},{"version":2,"name":"beta"}]);
        let mut changed = reordered.clone();
        changed[1]["version"] = json!(3);
        let reversed = json!([original[1], original[0]]);
        let expected = hash(original);
        assert_eq!(hash(reordered), expected);
        assert_ne!(hash(changed), expected);
        assert_ne!(hash(reversed), expected);
    }

    /// Bad request shapes cannot supply a forged actor or coerce the revision into a number.
    #[test]
    fn trigger_rejects_unknown_identity_fields_and_invalid_scalar_types() {
        let request = json!({"planId":id(),"requestId":id(),"revision":1});
        assert!(parse::<Trigger>(request.clone()).is_ok());
        for (key, value) in [
            ("accountId", json!(id())),
            ("revision", json!("1")),
            ("revision", Value::Null),
            ("planId", json!("invalid")),
            ("requestId", json!(false)),
        ] {
            let mut invalid = request.clone();
            invalid[key] = value;
            assert!(matches!(
                parse::<Trigger>(invalid),
                Err(PlanError { status: 422, .. })
            ));
        }
    }

    /// A storage fault must remain retriable and never reveal the driver's diagnostic message.
    #[test]
    fn storage_failure_does_not_look_like_a_missing_plan() {
        let missing = PlanError::from(sqlx::Error::RowNotFound);
        assert_eq!((missing.status, missing.code), (404, "PLAN_TARGET_MISSING"));
        let failure = PlanError::from(sqlx::Error::Io(std::io::Error::other("private endpoint")));
        assert_eq!(failure.status, 503);
        assert_eq!(failure.to_string(), "PLAN_STORAGE_UNAVAILABLE");
    }

    #[test]
    fn zone_identity_skipped_dates_and_once_per_day() {
        let dt = |t: &str| {
            PlainDateTime::parse(
                t,
                time::macros::format_description!("[year]-[month]-[day] [hour]:[minute]"),
            )
            .unwrap()
        };
        for name in [
            "Asia/Shanghai",
            "UTC",
            "America/New_York",
            "Etc/UTC",
            "Asia/Kathmandu",
        ] {
            assert!(valid_time_zone(name), "{name}");
        }
        for bad in [
            "",
            "Etc/Unknown",
            "utc",
            "America/new_york",
            "+02:00",
            "Local/Invalid",
        ] {
            assert!(!valid_time_zone(bad), "{bad}");
        }
        let skipped = dt("2011-12-30 09:01");
        assert_eq!(
            next(skipped, "Pacific/Apia", skipped.time(), "FIRST").unwrap(),
            dt("2011-12-30 19:01")
        );
        let first = dt("2026-11-01 05:30");
        let time = dt("2026-11-01 01:30").time();
        assert_eq!(
            next(first, "America/New_York", time, "FIRST").unwrap(),
            dt("2026-11-02 06:30")
        );
        assert_eq!(
            next(first, "America/New_York", time, "SECOND").unwrap(),
            dt("2026-11-01 06:30")
        );
    }

    #[test]
    fn new_york_gap_and_fold() {
        let dt = |t: &str| {
            PlainDateTime::parse(
                t,
                time::macros::format_description!("[year]-[month]-[day] [hour]:[minute]"),
            )
            .unwrap()
        };
        let zone = "America/New_York";
        let early = dt("2026-11-01 01:30");
        assert_eq!(
            next(early, zone, early.time(), "FIRST").unwrap(),
            dt("2026-11-01 05:30")
        );
        assert_eq!(
            next(early, zone, early.time(), "SECOND").unwrap(),
            dt("2026-11-01 06:30")
        );
        let missing = dt("2026-03-08 02:30");
        assert_eq!(
            next(missing, zone, missing.time(), "FIRST").unwrap(),
            dt("2026-03-09 06:30")
        );
    }
}
