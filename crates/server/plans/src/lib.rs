//! Durable daily triggers. The control plane owns the transaction around dispatch.
//! A scheduler tick consumes at most one trigger or sequential dependency.
use jiff::{
    Timestamp,
    civil::Time as WallTime,
    tz::{AmbiguousOffset, TimeZone},
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{MySqlPool, Row, mysql::MySqlRow, query, query_scalar};
use sqlx_mysql::MySqlConnection as Db;
use time::{PlainDateTime, Time};
use uuid::Uuid;

#[derive(Debug, Clone, Copy)]
pub struct PlanError {
    pub status: u16,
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
impl From<veriq_assets::AssetError> for PlanError {
    fn from(e: veriq_assets::AssetError) -> Self {
        Self {
            status: e.status,
            code: e.code,
        }
    }
}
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
fn hash(value: Value) -> Vec<u8> {
    Sha256::digest(veriq_crypto::canonical_json(value)).to_vec()
}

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

pub fn valid_time_zone(name: &str) -> bool {
    named_zone(name).is_some()
}

// SQL DATETIME(6) values are UTC. Resolve an ambiguous local time once per date
// and skip gaps, including dates skipped altogether by a change to the local calendar.
fn next(now: PlainDateTime, zone: &str, time: Time, fold: &str) -> Result<PlainDateTime> {
    let zone = named_zone(zone).ok_or(INPUT)?;
    let instant =
        Timestamp::from_nanosecond(now.assume_utc().unix_timestamp_nanos()).map_err(|_| INPUT)?;
    let mut date = zone.to_datetime(instant).date();
    let wall = WallTime::new(
        time.hour() as i8,
        time.minute() as i8,
        time.second() as i8,
        time.nanosecond() as i32,
    )
    .map_err(|_| INPUT)?;
    for _ in 0..4 {
        let local = zone.to_ambiguous_timestamp(date.to_datetime(wall));
        if !matches!(local.offset(), AmbiguousOffset::Gap { .. }) {
            let chosen = match fold {
                "FIRST" => local.earlier(),
                "SECOND" => local.later(),
                _ => return Err(INPUT),
            }
            .map_err(|_| INPUT)?;
            if chosen > instant {
                return time::OffsetDateTime::from_unix_timestamp_nanos(chosen.as_nanosecond())
                    .map(veriq_clock::plain)
                    .map_err(|_| INPUT);
            }
        }
        date = date.tomorrow().map_err(|_| INPUT)?;
    }
    Err(INPUT)
}

fn following(p: &MySqlRow, now: PlainDateTime) -> Result<PlainDateTime> {
    next(
        now,
        p.get("zone_name"),
        p.get("wall_time"),
        p.get("fold_policy"),
    )
}
async fn authorized(db: &mut Db, w: i64, uid: i64) -> Result<bool> {
    Ok(query("SELECT m.id FROM effective_memberships m JOIN accounts a ON a.id=m.account_id JOIN workspaces w ON w.id=m.workspace_id WHERE m.workspace_id=? AND m.account_id=? AND JSON_CONTAINS(m.permissions,JSON_QUOTE('edit')) AND JSON_CONTAINS(m.permissions,JSON_QUOTE('execute')) AND m.deleted=0 AND a.deleted=0 AND NOT EXISTS(SELECT 1 FROM account_security sec WHERE sec.account_id=a.id AND sec.disabled=1 FOR SHARE) AND w.deleted=0 FOR SHARE")
        .bind(w).bind(uid).fetch_optional(db).await?.is_some())
}
async fn audit(db: &mut Db, w: i64, uid: i64, op: &str, target: &str, key: &str) -> Result<()> {
    let event=query("INSERT INTO audit_events(public_id,workspace_id,actor,operation,target,request_key) VALUES(?,?,?,?,?,?)")
        .bind(id()).bind(w).bind(uid.to_string()).bind(op).bind(target).bind(key).execute(&mut *db).await?.last_insert_id();
    query("INSERT INTO outbox(workspace_id,event_id,topic,state,next_at) VALUES(?,?,'workspace','PENDING',UTC_TIMESTAMP(6))")
        .bind(w).bind(event).execute(db).await?;
    Ok(())
}
async fn locked(db: &mut Db, w: i64, key: Uuid, revision: i64) -> Result<MySqlRow> {
    let row=query("SELECT *,UTC_TIMESTAMP(6) AS utc_now FROM execution_plans WHERE workspace_id=? AND public_id=? AND next_at IS NOT NULL AND deleted=0 FOR UPDATE")
        .bind(w).bind(key.to_string()).fetch_one(db).await?;
    if revision != row.get::<i64, _>("revision") {
        return Err(CONFLICT);
    }
    Ok(row)
}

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
            let time = Time::parse(&p.at, time::macros::format_description!("[hour]:[minute]"))
                .map_err(|_| INPUT)?;
            let (publication,now):(i64,PlainDateTime)=sqlx::query_as("SELECT id,UTC_TIMESTAMP(6) FROM publications WHERE workspace_id=? AND public_id=? AND deleted=0 FOR SHARE")
                .bind(workspace).bind(p.publication_id.to_string()).fetch_one(&mut *db).await?;
            let due = next(now, &p.time_zone, time, &p.fold)?;
            let plan = id();
            veriq_assets::execution::prepare(db, workspace, publication, &plan, &json!(p.matrix))
                .await?;
            query("INSERT INTO execution_plans(public_id,workspace_id,publication_id,name,matrix,sequential,zone_name,wall_time,fold_policy,missed_policy,next_at,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
                .bind(&plan).bind(workspace).bind(publication).bind(p.name).bind(json!(p.matrix)).bind(p.sequential)
                .bind(p.time_zone).bind(time).bind(p.fold).bind(p.missed).bind(due).bind(actor).bind(actor).execute(&mut *db).await?;
            audit(db, workspace, actor, "plan.create", &plan, &plan).await?;
            Ok(json!({"planId":plan,"revision":1,"nextAt":veriq_clock::stamp(due.assume_utc())}))
        }
        "setEnabled" => {
            let cmd: Enable = parse(input)?;
            let plan = locked(db, workspace, cmd.plan_id, cmd.revision).await?;
            let due = following(&plan, plan.get("utc_now"))?;
            query("UPDATE execution_plans SET enabled=?,revision=revision+1,next_at=?,updated_by=? WHERE id=?")
                .bind(cmd.enabled).bind(due).bind(actor).bind(plan.get::<i64,_>("id")).execute(&mut *db).await?;
            audit(
                db,
                workspace,
                actor,
                "plan.enable",
                &cmd.plan_id.to_string(),
                &id(),
            )
            .await?;
            Ok(
                json!({"planId":cmd.plan_id,"revision":cmd.revision+1,"enabled":cmd.enabled,"nextAt":veriq_clock::stamp(due.assume_utc())}),
            )
        }
        "trigger" => {
            let cmd: Trigger = parse(input)?;
            let plan = locked(db, workspace, cmd.plan_id, cmd.revision).await?;
            if !plan.get::<bool, _>("enabled") {
                return Err(CONFLICT);
            }
            enqueue(db, &plan, actor, format!("manual:{}", cmd.request_id), None).await
        }
        "list" => {
            let Page { page, size } = parse(input)?;
            if !(1..=100).contains(&size) || page < 1 || page > i32::MAX.into() {
                return Err(INPUT);
            }
            let total: i64 = query_scalar(
                "SELECT COUNT(*) FROM execution_plans WHERE workspace_id=? AND next_at IS NOT NULL AND deleted=0",
            )
            .bind(workspace)
            .fetch_one(&mut *db)
            .await?;
            let rows=query("SELECT p.*,v.public_id AS publication FROM execution_plans p JOIN publications v ON v.id=p.publication_id WHERE p.workspace_id=? AND p.next_at IS NOT NULL AND p.deleted=0 ORDER BY p.id DESC LIMIT ? OFFSET ?")
                .bind(workspace).bind(size).bind((page-1)*size).fetch_all(db).await?;
            let items:Vec<Value>=rows.iter().map(|r|json!({
                "planId":r.get::<&str,_>("public_id"),"publicationId":r.get::<&str,_>("publication"),
                "name":r.get::<&str,_>("name"),"revision":r.get::<i64,_>("revision"),"enabled":r.get::<bool,_>("enabled"),
                "timeZone":r.get::<&str,_>("zone_name"),"at":r.get::<Time,_>("wall_time").format(time::macros::format_description!("[hour]:[minute]")).expect("wall time"),
                "fold":r.get::<&str,_>("fold_policy"),"missed":r.get::<&str,_>("missed_policy"),
                "sequential":r.get::<bool,_>("sequential"),"nextAt":veriq_clock::stamp(r.get::<PlainDateTime,_>("next_at").assume_utc())
            })).collect();
            Ok(json!({"page":page,"size":size,"total":total,"items":items}))
        }
        _ => Err(MISSING),
    }
}
pub async fn enqueue(
    db: &mut Db,
    p: &MySqlRow,
    uid: i64,
    key: String,
    scheduled: Option<PlainDateTime>,
) -> Result<Value> {
    enqueue_by(db, p, uid, uid, key, scheduled).await
}

// plan_runs records the accountable workspace member. Run ownership, job
// authorization and the audit actor remain the actual submitting principal.
pub async fn enqueue_by(
    db: &mut Db,
    p: &MySqlRow,
    uid: i64,
    member: i64,
    key: String,
    scheduled: Option<PlainDateTime>,
) -> Result<Value> {
    let w: i64 = p.get("workspace_id");
    let version: i64 = p.get("revision");
    let plan: i64 = p.get("id");
    let publication: i64 = p.get("publication_id");
    let matrix: Value = p.get("matrix");
    let sequential: bool = p.get("sequential");
    query("SELECT id FROM publications WHERE id=? AND workspace_id=? AND deleted=0 FOR SHARE")
        .bind(publication)
        .bind(w)
        .fetch_one(&mut *db)
        .await?;
    let digest = hash(json!([
        plan,
        version,
        publication,
        scheduled,
        matrix,
        sequential
    ]));
    let run = id();
    query("INSERT INTO runs(workspace_id,public_id,request_key,digest,publication_id,created_by) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id")
        .bind(w).bind(&run).bind(&key).bind(&digest).bind(publication).bind(uid).execute(&mut *db).await?;
    let (pk,original,old):(i64,String,Vec<u8>)=sqlx::query_as("SELECT id,public_id,digest FROM runs WHERE workspace_id=? AND created_by=? AND request_key=? FOR UPDATE")
        .bind(w).bind(uid).bind(&key).fetch_one(&mut *db).await?;
    if digest != old {
        return Err(CONFLICT);
    }
    if original == run {
        query("INSERT INTO plan_runs(workspace_id,plan_id,plan_revision,run_id,scheduled_at,matrix_hash,sequential,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?)")
            .bind(w).bind(plan).bind(version).bind(pk).bind(scheduled).bind(hash(matrix.clone())).bind(sequential).bind(member).bind(uid).execute(&mut *db).await?;
        let rows = veriq_assets::execution::prepare(db, w, publication, &run, &matrix).await?;
        for (index, job) in rows.into_iter().enumerate() {
            let job_id=query("INSERT INTO jobs(workspace_id,public_id,run_id,publication_id,matrix_index,payload,state,created_by) VALUES(?,?,?,?,?,?,?,?)")
                .bind(w).bind(&job.id).bind(pk).bind(job.publication).bind(index as i32).bind(job.payload())
                .bind(if sequential && index>0{"WAITING"}else{"QUEUED"}).bind(uid).execute(&mut *db).await?.last_insert_id() as i64;
            job.persist(db, w, uid, job_id).await?;
        }
        audit(db, w, uid, "plan.trigger", &run, &key).await?;
    }
    Ok(json!({"runId":original}))
}

pub async fn tick(pool: &MySqlPool) -> anyhow::Result<bool> {
    let mut tx = pool.begin().await?;
    // The plan row and clock movement share the enqueue transaction. A dropped
    // connection rolls both back, so a new scheduler never inherits an open lease.
    let plan=query("SELECT *,UTC_TIMESTAMP(6) AS utc_now FROM execution_plans WHERE enabled=1 AND deleted=0 AND next_at<=UTC_TIMESTAMP(6) ORDER BY next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED")
        .fetch_optional(&mut *tx).await?;
    if let Some(plan) = plan {
        let uid: i64 = plan.get("created_by");
        let w: i64 = plan.get("workspace_id");
        let now: PlainDateTime = plan.get("utc_now");
        let due: PlainDateTime = plan.get("next_at");
        let pk: i64 = plan.get("id");
        let key = format!(
            "scheduled:{pk}:{}:{}",
            plan.get::<i64, _>("revision"),
            due.assume_utc().unix_timestamp_nanos().div_euclid(1000)
        );
        let enabled = authorized(&mut tx, w, uid).await?
            && query(
                "SELECT id FROM publications WHERE id=? AND workspace_id=? AND deleted=0 FOR SHARE",
            )
            .bind(plan.get::<i64, _>("publication_id"))
            .bind(w)
            .fetch_optional(&mut *tx)
            .await?
            .is_some();
        if !enabled {
            query(
                "UPDATE execution_plans SET enabled=0,revision=revision+1,updated_by=0 WHERE id=?",
            )
            .bind(pk)
            .execute(&mut *tx)
            .await?;
            audit(&mut tx, w, 0, "plan.suspended", plan.get("public_id"), &key).await?;
        } else {
            // CATCH_UP coalesces any number of missed days to one run.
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
                        query("UPDATE execution_plans SET enabled=0,revision=revision+1,updated_by=0 WHERE id=?").bind(pk).execute(&mut *tx).await?;
                        audit(&mut tx, w, 0, "plan.suspended", plan.get("public_id"), &key).await?;
                        tx.commit().await?;
                        return Ok(true);
                    }
                    Err(e) => return Err(e.into()),
                }
            } else {
                audit(&mut tx, w, 0, "plan.missed", plan.get("public_id"), &key).await?;
            }
            query("UPDATE execution_plans SET next_at=?,updated_by=0 WHERE id=?")
                .bind(following(&plan, now)?)
                .bind(pk)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        return Ok(true);
    }
    let waiting=query("SELECT j.id,j.workspace_id,j.run_id,j.created_by,j.public_id,a.outcome FROM jobs j
        JOIN plan_runs pr ON pr.run_id=j.run_id AND pr.sequential=1
        JOIN jobs prev ON prev.run_id=j.run_id AND prev.matrix_index=j.matrix_index-1
        JOIN attempts a ON a.job_id=prev.id AND a.fence=prev.fence
        WHERE j.state='WAITING' AND prev.state='CLOSED' AND a.phase='CLOSED' AND a.capacity='RELEASED'
        ORDER BY j.id LIMIT 1 FOR UPDATE SKIP LOCKED")
        .fetch_optional(&mut *tx).await?;
    if let Some(row) = waiting {
        let w: i64 = row.get("workspace_id");
        let uid: i64 = row.get("created_by");
        let passed = row.get::<Option<&str>, _>("outcome") == Some("PASSED")
            && authorized(&mut tx, w, uid).await?;
        if passed {
            query("UPDATE jobs SET state='QUEUED' WHERE id=? AND state='WAITING'")
                .bind(row.get::<i64, _>("id"))
                .execute(&mut *tx)
                .await?;
        } else {
            query("UPDATE jobs SET state='SKIPPED' WHERE run_id=? AND state='WAITING'")
                .bind(row.get::<i64, _>("run_id"))
                .execute(&mut *tx)
                .await?;
        }
        audit(
            &mut tx,
            w,
            0,
            if passed { "plan.advance" } else { "plan.skip" },
            row.get("public_id"),
            &id(),
        )
        .await?;
        tx.commit().await?;
        return Ok(true);
    }
    tx.commit().await?;
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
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
