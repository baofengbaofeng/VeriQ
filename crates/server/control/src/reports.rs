pub(crate) mod archive;
mod ci;
pub(crate) mod document;
pub(super) use ci::ci;
pub(super) mod timeline;
pub(super) use timeline::attempt;
use timeline::{artifacts, display};
// Workspace report views. Filter and page the public projection before loading
// the corresponding attempts. Never serialize a raw matrix or execution payload.
use super::*;
use run_query::{FINAL_ATTEMPTS, OUTCOME, STATE};
use std::collections::{BTreeMap, BTreeSet};
use time::OffsetDateTime;

const STATES: &[&str] = &["QUEUED", "RUNNING", "CANCEL_REQUESTED", "FINISHED"];
const RESULTS: &[&str] = &[
    "PENDING",
    "PASSED",
    "FAILED",
    "ERROR",
    "UNSTABLE",
    "CANCELLED",
    "INCOMPLETE",
    "SKIPPED",
];
const SOURCES: &[&str] = &["MANAGED_CLOUD", "CONNECTED_LOCAL", "OFFLINE_IMPORT"];

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct History {
    page: Option<i64>,
    size: Option<i64>,
    sort: String,
    q: String,
    archived: Option<bool>,
    states: String,
    outcomes: String,
    sources: String,
    #[serde(default, with = "veriq_clock::option")]
    from: Option<OffsetDateTime>,
    #[serde(default, with = "veriq_clock::option")]
    to: Option<OffsetDateTime>,
}

use collection::{envelope, order, pagination, selection};
fn summary(where_clause: &str) -> String {
    format!("SELECT r.id,r.public_id,r.created_at,r.digest,w.public_id AS workspace,
        (SELECT state FROM veriq_run_archives z WHERE z.workspace_id=r.workspace_id AND z.run_id=r.id) AS \
            archive_state,
        'CONNECTED_LOCAL' AS source,{STATE} AS state,
        IF(MAX(j.debug)=1,'DEBUG',IF(MAX(d.id) IS NOT NULL,'HTTP_TRIGGER','MANUAL')) AS trigger_kind,
        COUNT(*) AS total,COUNT(IF(j.state IN ('CLOSED','SKIPPED'),1,NULL)) AS done,
        COUNT(IF(j.state='CLOSED' AND j.fence=1 AND a.outcome='PASSED',1,NULL)) AS first_pass,
        COUNT(IF(j.state='CLOSED' AND j.fence>1 AND a.outcome='PASSED',1,NULL)) AS retry_pass,
        COUNT(IF(j.state='CLOSED' AND a.outcome='ERROR',1,NULL)) AS errors,
        {OUTCOME} AS result {FINAL_ATTEMPTS}
        JOIN veriq_runs r ON r.workspace_id=j.workspace_id AND r.id=j.run_id JOIN veriq_workspaces w ON \
            w.id=r.workspace_id
        LEFT JOIN veriq_execution_delegations d ON d.workspace_id=r.workspace_id AND d.run_id=r.id
        WHERE r.workspace_id=? AND r.deleted=0 AND j.deleted=0 {where_clause}
        GROUP BY w.public_id,r.id,t.cancelled")
}
fn project(row: &MySqlRow) -> Result<Value> {
    let state: &str = row.try_get("state")?;
    let mut v = json!({"id":row.try_get::<&str,_>("public_id")?,"workspaceId":row.try_get::<&str,_>("workspace")?,
        "source": "CONNECTED_LOCAL",
        "archiveState": row.try_get::<Option<String>,_>("archive_state")?,
        "state": state,
        "snapshotHash": hex::encode(row.try_get::<Vec<u8>,_>("digest")?),
        "createdAt":timestamp(row.try_get("created_at")?),"triggerKind":row.try_get::<&str,_>("trigger_kind")?});
    if state == "FINISHED" {
        v["outcome"] = json!(row.try_get::<&str, _>("result")?);
    }
    Ok(v)
}
pub(super) async fn status(db: &mut Db, w: i64, run: i64) -> Result<Value> {
    project(
        &query(&summary("AND r.id=?"))
            .bind(w)
            .bind(run)
            .fetch_one(db)
            .await?,
    )
}
fn gate(outcome: Option<&str>) -> Value {
    match outcome {
        Some("PASSED") => json!({"passed":true,"reasons":[]}),
        other => json!({"passed":false,"reasons":[other.unwrap_or("PENDING")]}),
    }
}
pub(super) async fn header_view(db: &mut Db, w: i64, rid: &str) -> Result<(i64, Value)> {
    let row = query(&summary("AND r.public_id=?"))
        .bind(w)
        .bind(rid)
        .fetch_one(db)
        .await?;
    let run = project(&row)?;
    let gate = gate(run["outcome"].as_str());
    let n = |k: &str| row.try_get::<i64, _>(k);
    Ok((
        n("id")?,
        json!({"run":run,"gateAtExecution":gate,"gateNow":gate,
        "finishedCaseCount":n("done")?,"statistics":{"caseCount":n("total")?,"firstPassCount":n("first_pass")?,
        "retryPassCount":n("retry_pass")?,"infrastructureErrorCount":n("errors")?}}),
    ))
}

async fn history(db: &mut Db, w: i64, raw: &str) -> Result<Value> {
    let f: History = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (p, n) = pagination(f.page, f.size, &f.q)?;
    selection(&f.states, STATES)?;
    selection(&f.sources, SOURCES)?;
    selection(&f.outcomes, RESULTS)?;
    checked(f.from.zip(f.to).is_none_or(|(lo, hi)| lo < hi), INVALID)?;
    let sort = order(
        &f.sort,
        &[
            ("createdAt", "created_at"),
            ("state", "state"),
            ("source", "source"),
            ("outcome", "outcome"),
        ],
        "id DESC",
    )?;
    let times = "AND (? IS NULL OR r.created_at>=?) AND (? IS NULL OR r.created_at<?)";
    let from = f.from.map(veriq_clock::plain);
    let to = f.to.map(veriq_clock::plain);
    let sql=format!("WITH snapshots AS ({}), classified AS (
        SELECT *,IF(state='FINISHED',result,'PENDING') AS outcome FROM snapshots),
        matching AS (SELECT * FROM classified WHERE (? IS NULL OR COALESCE(archive_state='ARCHIVED',0)=?) AND \
            (?='' OR FIND_IN_SET(state,?)) AND (?='' OR FIND_IN_SET(outcome,?))
            AND (?='' OR FIND_IN_SET(source,?)) AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',public_id,state,source,\
            outcome,trigger_kind,
                CASE source WHEN 'CONNECTED_LOCAL' THEN 'Connected local 联网本地'
                            WHEN 'MANAGED_CLOUD' THEN 'Managed cloud 受管云端'
                            WHEN 'OFFLINE_IMPORT' THEN 'Offline import 离线导入' END)))>0),
        selected AS (SELECT *,ROW_NUMBER() OVER(ORDER BY {sort}) AS pos FROM matching ORDER BY {sort} LIMIT ? \
            OFFSET ?)
        SELECT totals.found,s.* FROM (SELECT COUNT(*) AS found FROM matching) totals LEFT JOIN selected s ON \
            TRUE ORDER BY s.pos",summary(times));
    let rows = query(&sql)
        .bind(w)
        .bind(from)
        .bind(from)
        .bind(to)
        .bind(to)
        .bind(f.archived)
        .bind(f.archived)
        .bind(&f.states)
        .bind(&f.states)
        .bind(&f.outcomes)
        .bind(&f.outcomes)
        .bind(&f.sources)
        .bind(&f.sources)
        .bind(f.q.trim())
        .bind(n)
        .bind((p - 1) * n)
        .fetch_all(db)
        .await?;
    let total = rows.first().ok_or(BUSY)?.try_get("found")?;
    let mut items = vec![];
    for row in rows {
        if row.try_get::<Option<i64>, _>("id")?.is_some() {
            items.push(project(&row)?);
        }
    }
    Ok(envelope(items, p, n, total))
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Cases {
    page: Option<i64>,
    size: Option<i64>,
    sort: String,
    q: String,
    status: String,
    case_execution_id: Option<Uuid>,
    include_case_titles: bool,
    include_diagnostics: bool,
    failure_code: String,
    failure_codes: String,
    diagnostic_kinds: String,
}
const CODES: &[&str] = &["FAILED", "ERROR", "INCOMPLETE"];
const KINDS: &[&str] = &["FAILURE", "RETRY_RECOVERY"];
fn code(value: &str) -> Option<&str> {
    CODES.contains(&value).then_some(value)
}

struct Case {
    id: i64,
    created: PlainDateTime,
    public: String,
    version: String,
    title: String,
    state: String,
    outcome: Option<String>,
    codes: Vec<String>,
    provenance: Value,
    first: Option<String>,
    count: i64,
}
impl Case {
    fn recovered(&self) -> bool {
        self.outcome.as_deref() == Some("UNSTABLE")
    }
    fn matches(&self, f: &Cases) -> bool {
        let failure = |list: &str| {
            list.is_empty() || list.split(',').any(|s| self.codes.iter().any(|v| v == s))
        };
        (f.status.is_empty()
            || self.state == f.status
            || self.outcome.as_deref() == Some(&f.status))
            && f.case_execution_id
                .is_none_or(|id| id.to_string() == self.public)
            && failure(&f.failure_code)
            && failure(&f.failure_codes)
            && (f.diagnostic_kinds.is_empty()
                || f.diagnostic_kinds.split(',').any(|k| match k {
                    "FAILURE" => !self.codes.is_empty(),
                    "RETRY_RECOVERY" => self.recovered(),
                    _ => false,
                }))
            && (f.q.trim().is_empty()
                || [
                    &self.public,
                    &self.version,
                    &self.state,
                    &self.title,
                    self.outcome.as_deref().unwrap_or(""),
                ]
                .iter()
                .any(|v| v.to_lowercase().contains(&f.q.trim().to_lowercase())))
    }
}

// Only public identifiers and ordinal dimensions from the frozen selection
// are report metadata. Never copy row values, overrides or credential handles.
async fn overview(db: &mut Db, w: i64, run: i64) -> Result<Vec<Case>> {
    let rows=query(&format!("SELECT j.id,j.public_id,j.created_at,j.fence,j.matrix_index,COALESCE(p.public_id,\
            tr.public_id) AS version,COALESCE(p.title,tr.title) AS title,
        {STATE} AS state,{OUTCOME} AS result,
        (SELECT x.outcome FROM veriq_attempts x WHERE x.job_id=j.id AND x.fence=1) AS first_result,
        (SELECT GROUP_CONCAT(DISTINCT x.outcome ORDER BY x.outcome) FROM veriq_attempts x WHERE x.job_id=j.id \
            AND x.outcome IN ('FAILED','ERROR','INCOMPLETE')) AS codes,
        JSON_OBJECT('matrixIndex',j.matrix_index,'debug',j.debug,'suiteEntryIndex',IF(b.id IS NULL,NULL,\
            CAST(j.payload->>'$.execution.suiteEntryIndex' AS SIGNED)),
        'rowKey',IF(b.id IS NULL,NULL,j.payload->>'$.execution.dataRow.key'),'roleKey',IF(b.id IS NULL,NULL,\
            j.payload->>'$.execution.roleKey'),
        'browser',IF(b.id IS NULL,NULL,j.payload->>'$.execution.browser')) AS provenance
        {FINAL_ATTEMPTS} LEFT JOIN veriq_publications p ON p.workspace_id=j.workspace_id AND p.id=j.publication_id
        LEFT JOIN veriq_execution_bindings b ON b.workspace_id=j.workspace_id AND b.job_id=j.id
        WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0
        GROUP BY j.id,p.id,tr.id,b.id,t.cancelled ORDER BY j.matrix_index")).bind(w).bind(run).fetch_all(db).await?;
    rows.into_iter()
        .map(|row| {
            let state: String = row.try_get("state")?;
            let outcome = if state == "FINISHED" {
                Some(row.try_get("result")?)
            } else {
                None
            };
            let codes = row
                .try_get::<Option<String>, _>("codes")?
                .unwrap_or_default()
                .split(',')
                .filter_map(code)
                .map(str::to_owned)
                .collect();
            Ok(Case {
                id: row.try_get("id")?,
                created: row.try_get("created_at")?,
                public: row.try_get("public_id")?,
                version: row.try_get("version")?,
                title: row.try_get("title")?,
                state,
                outcome,
                codes,
                provenance: row.try_get("provenance")?,
                first: row.try_get("first_result")?,
                count: row.try_get("fence")?,
            })
        })
        .collect()
}

async fn attempts(db: &mut Db, w: i64, ids: Vec<i64>) -> Result<BTreeMap<i64, Vec<Value>>> {
    let mut history: BTreeMap<i64, Vec<Value>> = BTreeMap::new();
    if ids.is_empty() {
        return Ok(history);
    }
    let rows=query("SELECT a.public_id,a.job_id,a.fence,a.phase,a.outcome,a.capacity,a.evidence,a.created_at,\
            a.closed_at,
        CAST(a.sequence_no+COALESCE((SELECT SUM(1+JSON_LENGTH(detail.assertions)) FROM veriq_execution_events result
            JOIN JSON_TABLE(result.payload,'$.result.steps[*]' COLUMNS(assertions JSON PATH '$.assertions')) detail
            WHERE result.attempt_id=a.id AND result.deleted=0 AND result.payload->>'$.type'='CASE_RESULT'),0)
            +COALESCE((SELECT SUM(1+JSON_LENGTH(detail.assertions)) FROM veriq_execution_events result
            JOIN JSON_TABLE(result.payload,'$.result.locations.steps[*].children[*]' COLUMNS(assertions JSON \
            PATH '$.assertions')) detail
            WHERE result.attempt_id=a.id AND result.deleted=0 AND result.payload->>'$.type'='CASE_RESULT'),0) \
            AS SIGNED) AS sequence_no,d.public_id AS device,
        (SELECT MIN(e.created_at) FROM veriq_audit_events e WHERE e.workspace_id=a.workspace_id AND \
            e.operation='activate' AND e.target=a.public_id) AS activated,
        (SELECT JSON_OBJECT('business',e.payload->>'$.result.businessOutcome','cleanup',\
            e.payload->>'$.result.cleanupStatus')
            FROM veriq_execution_events e WHERE e.attempt_id=a.id AND e.payload->>'$.type'='CASE_RESULT' ORDER \
            BY e.sequence_no DESC LIMIT 1) AS summary
        FROM veriq_attempts a JOIN veriq_runtimes d ON d.workspace_id=a.workspace_id AND d.id=a.runtime_id
        JOIN JSON_TABLE(?,'$[*]' COLUMNS(job BIGINT PATH '$')) selected ON selected.job=a.job_id
        WHERE a.workspace_id=? AND a.deleted=0 ORDER BY a.job_id,a.fence LIMIT 4097")
        .bind(json!(ids)).bind(w).fetch_all(db).await?;
    checked(rows.len() <= 4096, Fault(422, "REPORT_PAGE_TOO_LARGE"))?;
    for row in rows {
        let phase: &str = row.try_get("phase")?;
        let outcome = row.try_get::<Option<&str>, _>("outcome")?;
        let summary = row
            .try_get::<Option<Value>, _>("summary")?
            .unwrap_or_default();
        let evidence: &str = row.try_get("evidence")?;
        let proof = gate(outcome);
        let mut facts = json!({"business":summary["business"].as_str().or(outcome),"cleanup":summary["cleanup"],
            "evidence": if evidence=="ACKNOWLEDGED"{"COMPLETE"}else{evidence},
            "capacity": row.try_get::<&str,_>("capacity")?
        });
        if let Some(c) = outcome.and_then(code) {
            facts["errorCode"] = json!(c)
        }
        let fence: i64 = row.try_get("fence")?;
        let finished = if phase == "CLOSED" {
            row.try_get::<Option<PlainDateTime>, _>("closed_at")?
                .map(timestamp)
        } else {
            None
        };
        history
            .entry(row
            .try_get("job_id")?)
            .or_default()
            .push(json!({
            "id": row.try_get::<&str,_>("public_id")?,
            "attemptNo": fence,
            "runtimeId": row.try_get::<&str,_>("device")?,
            "phase":phase,"outcome":outcome,"facts":facts,"createdAt":timestamp(row.try_get("created_at")?),
            "activatedAt":row.try_get::<Option<PlainDateTime>,_>("activated")?.map(timestamp),"finishedAt":finished,
            "lastSequence":row.try_get::<i64,_>("sequence_no")?,"provenance":{"fence":fence.to_string()},
            "gateAtExecution":proof,"gateNow":proof,"compensations":[]}));
    }
    Ok(history)
}

async fn cases(db: &mut Db, w: i64, run: i64, raw: &str, full: bool) -> Result<Value> {
    let f: Cases = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (p, mut n) = pagination(f.page, f.size, &f.q)?;
    checked(
        f.status.is_empty()
            || STATES.contains(&f.status.as_str())
            || RESULTS[1..].contains(&f.status.as_str()),
        INVALID,
    )?;
    selection(&f.diagnostic_kinds, KINDS)?;
    selection(&f.failure_codes, CODES)?;
    checked(
        f.failure_code.is_empty() || code(&f.failure_code).is_some(),
        INVALID,
    )?;
    let mut rows = overview(db, w, run).await?;
    rows.retain(|case| case.matches(&f));
    if !f.sort.is_empty() {
        let mut seen = BTreeSet::new();
        for part in f.sort.split(',').rev() {
            let (key, direction) = part.split_once(':').ok_or(INVALID)?;
            checked(
                seen.insert(key)
                    && matches!(direction, "asc" | "desc")
                    && matches!(key, "createdAt" | "state" | "outcome"),
                INVALID,
            )?;
            rows.sort_by(|a, b| {
                let result = match key {
                    "state" => a.state.cmp(&b.state),
                    "outcome" => a.outcome.cmp(&b.outcome),
                    _ => a.created.cmp(&b.created),
                };
                if direction == "desc" {
                    result.reverse()
                } else {
                    result
                }
            });
        }
    }
    let total = rows.len() as i64;
    if full {
        checked(total <= 1000, Fault(422, "USE_PAGED_REPORT"))?;
        n = total.max(1)
    }
    let selected: Vec<_> = rows
        .into_iter()
        .skip(((p - 1) * n) as usize)
        .take(n as usize)
        .collect();
    let mut attempts = attempts(db, w, selected.iter().map(|c| c.id).collect()).await?;
    let mut items = Vec::with_capacity(selected.len());
    for case in selected {
        let history = attempts.remove(&case.id).unwrap_or_default();
        let mut item = json!({
            "id": case.public,
            "caseVersionId": case.version,
            "state": case.state,
            "outcome": case.outcome,
            "provenance": case.provenance,
            "attempts": history
        });
        if full || f.include_case_titles || f.include_diagnostics {
            item["title"] = json!(case.title);
        }
        if full || f.include_diagnostics {
            item["diagnostics"] =
                json!({"failureCodes":case.codes,"retryRecovered":case.recovered()});
        }
        items.push(item)
    }
    if full {
        Ok(Value::Array(items))
    } else {
        Ok(envelope(items, p, n, total))
    }
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Diagnostics {
    page: Option<i64>,
    size: Option<i64>,
    kind: String,
}
async fn diagnostics(db: &mut Db, w: i64, run: i64, raw: &str) -> Result<Value> {
    let f: Diagnostics = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (p, n) = pagination(f.page, f.size, "")?;
    checked(
        f.kind.is_empty() || KINDS.contains(&f.kind.as_str()),
        INVALID,
    )?;
    let mut failures = BTreeMap::<String, i64>::new();
    let mut recovered = vec![];
    for case in overview(db, w, run).await? {
        if case.recovered() && matches!(case.first.as_deref(), Some("FAILED" | "ERROR")) {
            recovered.push(json!({
                "kind": "RETRY_RECOVERY",
                "caseExecutionId": case.public,
                "firstOutcome": case.first,
                "attemptCount": case.count
            }));
        }
        for code in case.codes {
            *failures.entry(code).or_default() += 1;
        }
    }
    let mut rows = vec![];
    if f.kind != "RETRY_RECOVERY" {
        rows.extend(
            failures
                .into_iter()
                .map(|(code, n)| json!({"kind":"FAILURE","code":code,"occurrences":n})),
        );
    }
    if f.kind != "FAILURE" {
        rows.extend(recovered)
    }
    let total = rows.len() as i64;
    let items = rows
        .into_iter()
        .skip(((p - 1) * n) as usize)
        .take(n as usize)
        .collect();
    Ok(envelope(items, p, n, total))
}

pub(super) async fn read(db: &mut Db, w: i64, path: &[&str], raw: &str) -> Result<Response> {
    let Some((rid, tail)) = path.split_first() else {
        return Ok(response(history(db, w, raw).await?));
    };
    let (run, mut header) = header_view(db, w, rid).await?;
    Ok(response(match tail {
        ["report", "header"] if raw.is_empty() => header,
        ["report", "cases"] => cases(db, w, run, raw, false).await?,
        ["report"] if raw.is_empty() => {
            header
                .as_object_mut()
                .ok_or(BUSY)?
                .remove("finishedCaseCount");
            header["cases"] = cases(db, w, run, raw, true).await?;
            header
        }
        ["report", "artifacts"] => artifacts(db, w, run, None, raw).await?,
        ["attempts", aid, "display"] if raw.is_empty() => display(db, w, run, aid).await?,
        ["diagnostics"] => diagnostics(db, w, run, raw).await?,
        _ => return Err(MISSING),
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Subscribe {
    #[serde(default, deserialize_with = "required_when_present")]
    projection: Option<String>,
    #[serde(default, deserialize_with = "required_when_present")]
    cursor: Option<String>,
}

async fn snapshot(r: &Request<'_>, wid: &str, rid: &str, small: bool) -> Result<(i64, String)> {
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let a = auth::access(&mut tx, uid, wid).await?;
    let (pk, mut value) = header_view(&mut tx, a.w, rid).await?;
    if !small {
        value
            .as_object_mut()
            .ok_or(BUSY)?
            .remove("finishedCaseCount");
        value["cases"] = cases(&mut tx, a.w, pk, "", true).await?;
        value = json!({"report":value});
    }
    tx.commit().await?;
    let body = value.to_string();
    checked(
        body.len() < 16 * 1024 * 1024,
        Fault(422, "USE_PAGED_REPORT"),
    )?;
    Ok((uid, body))
}

pub(super) async fn stream(r: &Request<'_>, wid: &str, rid: &str) -> Result<Response> {
    use axum::response::sse::{Event, KeepAlive, Sse};
    let input: Subscribe = parse(r.body)?;
    checked(
        r.query.is_empty()
            && input.projection.as_deref().is_none_or(|s| s == "header")
            && input
                .cursor
                .as_deref()
                .is_none_or(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())),
        INVALID,
    )?;
    let small = input.projection.is_some();
    let kind = if small { "header" } else { "report" };
    let (owner, first) = snapshot(r, wid, rid, small).await?;
    let (app, headers, wid, rid) = (
        r.app.clone(),
        r.headers.clone(),
        wid.to_owned(),
        rid.to_owned(),
    );
    let stream = async_stream::stream! {
    let stream_lifetime=crate::traffic::Stream::open();
        let mut current=first;
        let mut previous=input.cursor.unwrap_or_default();
        loop{
            let revision=hex::encode(digest(current.as_bytes()));
            if previous!=revision{
                yield Ok::<_,std::convert::Infallible>(Event::default().event(kind).id(revision.clone()).data(current));
                previous=revision;
            }
            // The SQL transaction and its pooled connection have been released
            // before backpressure, sleep or a potentially remote OAuth recheck.
            tokio::select! { _=app.shutdown.wait()=>break, _=tokio::time::sleep(std::time::Duration::from_secs(2))=>{} }
            let mut req=Request{employee:None,app:&app,headers:&headers,rid:"report",method:"POST",query:"",body:b"{}"};
            // SSE bodies run after dispatch. Bind each authorization to the latest database generation.
            let Ok(ctx)=app.settings_context().await else{break};
            let result:Result<_>=ctx.run(async{
                req.verify_employee().await?;
                req.check_operation(&["workspaces",&wid,"runs",&rid,"events","stream"])?;
                let (uid,next)=snapshot(&req,&wid,&rid,small).await?;
                checked(uid==owner,FORBIDDEN)?;
                Ok(next)
            }).await;
            drop(ctx);
            match result{
                Ok(next)=>current=next,
                Err(Fault(status,_))=>{
                    if matches!(status,401|403|404){
                        let code=if status==401{"AUTHENTICATION_REQUIRED"}else{"REPORT_ACCESS_CHANGED"};
                        yield Ok(Event::default().event("authorization").data(json!({"code":code}).to_string()));
                    }
                    break
                }
            }
        }
    stream_lifetime.finish();
    };
    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response())
}
