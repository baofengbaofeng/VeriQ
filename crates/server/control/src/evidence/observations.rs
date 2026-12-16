//! Verify one immutable execution against one revision of an approved database.
//! A reservation fences late replies without keeping a control connection open.
use super::*;
use auth::Access;
use veriq_assets::DatabasePolicy;

const STALE: Fault = Fault(409, "DATABASE_REQUEST_CONFLICT");
const EXPIRED: Fault = Fault(410, "REPORT_EXPIRED");

pub(crate) fn retention() -> Result<i64> {
    let days = std::env::var("VERIQ_METADATA_RETENTION_DAYS")
        .unwrap_or_else(|_| "90".into())
        .parse()
        .map_err(|_| BUSY)?;
    checked((1..=3650).contains(&days), BUSY)?;
    Ok(days)
}
pub(crate) async fn expire_sources(pool: &MySqlPool) -> Result<()> {
    let days = retention()?;
    let eligible = " FROM attempt_sources s
        JOIN attempts a ON a.workspace_id=s.workspace_id AND a.id=s.attempt_id
        LEFT JOIN repository_snapshots x ON x.source_id=s.id
        WHERE s.created_at<UTC_TIMESTAMP(6)-INTERVAL ? DAY AND s.state IN ('READY','FAILED')
        AND a.phase='CLOSED' AND a.capacity='RELEASED' AND a.evidence IN ('ACKNOWLEDGED','RETIRED')
        AND (x.id IS NULL OR (x.cleaned_at IS NOT NULL AND s.evidence IS NOT NULL))";
    let ids: Vec<i64> = query_scalar(&format!(
        "SELECT s.id {eligible} ORDER BY s.created_at,s.id LIMIT 32"
    ))
    .bind(days)
    .fetch_all(pool)
    .await?;
    if ids.is_empty() {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    let lock = format!("SELECT x.id {eligible} AND s.id=? FOR UPDATE SKIP LOCKED");
    for source in ids {
        let snapshot: Option<Option<i64>> = query_scalar(&lock)
            .bind(days)
            .bind(source)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(snapshot) = snapshot else { continue };
        // Preserve the archived snapshot's audit link and expected-source count.
        let statement = if snapshot.is_some() {
            "UPDATE attempt_sources SET evidence=NULL,updated_by=0 WHERE id=?"
        } else {
            "DELETE FROM attempt_sources WHERE id=?"
        };
        query(statement).bind(source).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

pub(crate) async fn expire(pool: &MySqlPool) -> Result<()> {
    let days = retention()?;
    let mut tx = pool.begin().await?;
    query("DELETE FROM dataset_reads WHERE created_at<UTC_TIMESTAMP(6)-INTERVAL ? DAY ORDER BY created_at,id LIMIT 32").bind(days).execute(&mut *tx).await?;
    query("DELETE FROM database_observations WHERE created_at<UTC_TIMESTAMP(6)-INTERVAL ? DAY ORDER BY created_at,id LIMIT 32").bind(days).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Filter {
    attempt_id: Option<Uuid>,
    case_execution_id: Option<Uuid>,
    #[serde(default)]
    include_observed_at: bool,
}
pub(super) async fn run_pk(db: &mut Db, w: i64, run: &str) -> Result<i64> {
    let (pk,retained):(i64,i64)=sqlx::query_as("SELECT id,CAST(created_at>=UTC_TIMESTAMP(6)-INTERVAL ? DAY AS SIGNED) FROM runs WHERE workspace_id=? AND public_id=? AND deleted=0 FOR SHARE")
  .bind(retention()?).bind(w).bind(run).fetch_one(db).await?;
    checked(retained == 1, EXPIRED)?;
    Ok(pk)
}
const BINDING:&str="FROM jobs j
 JOIN attempts a ON a.workspace_id=j.workspace_id AND a.job_id=j.id AND a.deleted=0
 JOIN attempt_evidence_policies safe ON safe.workspace_id=a.workspace_id AND safe.attempt_id=a.id AND safe.is_sensitive=0
 JOIN execution_bindings b ON b.workspace_id=j.workspace_id AND b.job_id=j.id AND b.deleted=0
 JOIN resource_versions v ON v.workspace_id=b.workspace_id AND v.id=b.environment_version AND v.deleted=0
 JOIN authoring_resources e ON e.workspace_id=v.workspace_id AND e.id=v.resource_id AND e.archived=0 AND e.deleted=0 AND e.kind='ENVIRONMENT'
 JOIN evidence_connections c ON c.workspace_id=j.workspace_id AND c.kind='DATABASE' AND c.enabled=1 AND c.deleted=0
 AND c.settings->>'$.environmentId'=e.public_id";
const FILTER: &str = " WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0 AND (? IS NULL OR a.public_id=?) AND (? IS NULL OR j.public_id=?)";

/// Reuse only verdict fields, never model inputs from observed business rows.
pub(crate) async fn verdicts(db: &mut Db, a: &Access, run: i64) -> Result<Vec<Value>> {
    if !a.database_view || policy::sensitive(db, a.w).await? {
        return Ok(vec![]);
    }
    let wid: String =
        query_scalar("SELECT public_id FROM workspaces WHERE id=? AND deleted=0 FOR SHARE")
            .bind(a.w)
            .fetch_one(&mut *db)
            .await?;
    let sql=format!("SELECT c.settings,JSON_OBJECT('attemptId',a.public_id,'object',o.result->>'$.object','outcome',o.result->>'$.outcome','truncated',o.result->'$.truncated') verdict {BINDING}
 JOIN database_observations o ON o.workspace_id=c.workspace_id AND o.run_id=j.run_id AND o.attempt_id=a.id AND o.connection_id=c.id AND o.revision=c.revision
 WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0 AND o.deleted=0 AND o.result IS NOT NULL AND o.created_at>=UTC_TIMESTAMP(6)-INTERVAL ? DAY ORDER BY o.id DESC LIMIT 12 FOR SHARE");
    let mut results = vec![];
    for row in query(&sql)
        .bind(a.w)
        .bind(run)
        .bind(retention()?)
        .fetch_all(db)
        .await?
    {
        if DatabasePolicy::parse(&row.get("settings"))?
            .approved(&wid)
            .is_ok()
        {
            results.push(row.try_get("verdict")?);
        }
    }
    Ok(results)
}
pub(crate) async fn list(
    db: &mut Db,
    a: &Access,
    wid: &str,
    run: &str,
    raw: &str,
) -> Result<Response> {
    let f: Filter = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let pk = run_pk(db, a.w, run).await?;
    if policy::sensitive(db, a.w).await? {
        return Ok(response(json!({"items":[],"plans":[]})));
    }
    let attempt = f.attempt_id.map(|v| v.to_string());
    let case = f.case_execution_id.map(|v| v.to_string());
    let read = |sql| {
        query(sql)
            .bind(a.w)
            .bind(pk)
            .bind(attempt.clone())
            .bind(attempt.clone())
            .bind(case.clone())
            .bind(case.clone())
    };
    let mut items = vec![];
    let mut plans = vec![];
    let history=format!("SELECT o.result,c.settings {BINDING}
 JOIN database_observations o ON o.workspace_id=c.workspace_id AND o.run_id=j.run_id AND o.attempt_id=a.id AND o.connection_id=c.id AND o.revision=c.revision
 {FILTER} AND o.deleted=0 AND o.result IS NOT NULL AND o.created_at>=UTC_TIMESTAMP(6)-INTERVAL ? DAY ORDER BY o.id DESC LIMIT 25 FOR SHARE");
    for row in read(&history)
        .bind(retention()?)
        .fetch_all(&mut *db)
        .await?
    {
        if DatabasePolicy::parse(&row.get("settings"))?
            .approved(wid)
            .is_err()
        {
            continue;
        }
        let mut item: Value = row.try_get("result")?;
        if !f.include_observed_at {
            item.as_object_mut().ok_or(BUSY)?.remove("observedAt");
        }
        items.push(item)
    }
    if a.database_query {
        let sql = format!(
            "SELECT a.public_id AS attempt,c.public_id,c.settings,c.revision {BINDING} {FILTER} ORDER BY a.id DESC,c.id LIMIT 64 FOR SHARE"
        );
        'outer: for row in read(&sql).fetch_all(db).await? {
            let p = DatabasePolicy::parse(&row.get("settings"))?;
            if p.approved(wid).is_err() {
                continue;
            }
            for obj in &p.objects {
                let rules: Vec<_> = p
                    .rules
                    .iter()
                    .filter(|r| r.object == obj.name)
                    .map(|r| &r.name)
                    .collect();
                if !rules.is_empty() || p.allow_exploration {
                    plans.push(json!({"attemptId":row.get::<String,_>("attempt"),"connectionId":row.get::<String,_>("public_id"),"connectionRevision":row.get::<i64,_>("revision"),"object":obj.name,"rules":rules,"allowExploration":p.allow_exploration}));
                    if plans.len() == 64 {
                        break 'outer;
                    }
                }
            }
        }
    }
    Ok(response(json!({"items":items,"plans":plans})))
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Verify {
    attempt_id: Uuid,
    connection_id: Uuid,
    connection_revision: i64,
    object: String,
    request_id: Uuid,
    #[serde(default, deserialize_with = "required_when_present")]
    rule: Option<String>,
}
fn correlate(key: &str, run: &str, attempt: &str, case: &str, frozen: &Value) -> Option<String> {
    match key.to_ascii_lowercase().as_str() {
        "run_id" | "runid" => return Some(run.into()),
        "caseexecutionid" | "case_execution_id" => return Some(case.into()),
        "attempt_id" | "attemptid" => return Some(attempt.into()),
        _ => {}
    }
    let mut value = None;
    for v in [&frozen["variables"], &frozen["dataRow"]["values"]]
        .into_iter()
        .filter_map(|v| v.get(key))
    {
        let next = match v {
            Value::String(s) => s.clone(),
            Value::Number(n) if n.is_i64() || n.is_u64() => n.to_string(),
            _ => return None,
        };
        if next.trim().is_empty()
            || next.len() > 256
            || value.as_ref().is_some_and(|old| old != &next)
        {
            return None;
        }
        value = Some(next);
    }
    value
}
struct Target {
    run: i64,
    attempt: i64,
    connection: i64,
    policy: DatabasePolicy,
    sealed: Vec<u8>,
    key: Option<String>,
    hash: Vec<u8>,
}
struct Scope<'a> {
    a: &'a Access,
    r: &'a Request<'a>,
    wid: &'a str,
    run: &'a str,
    input: Verify,
}
impl Scope<'_> {
    async fn target(&self, db: &mut Db) -> Result<Target> {
        let now = connections::refresh(db, self.r, self.a, self.wid).await?;
        checked(
            now.database_view && now.database_query && !policy::sensitive(db, now.w).await?,
            FORBIDDEN,
        )?;
        let run = run_pk(db, now.w, self.run).await?;
        let i = &self.input;
        let sql=format!("SELECT j.public_id,j.payload,a.id AS attempt,b.context_hash,c.id AS connection_pk,c.settings,c.sealed_secret,c.revision,v.public_id AS env {BINDING}
       WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0 AND a.public_id=? AND c.public_id=? FOR SHARE");
        let row = query(&sql)
            .bind(now.w)
            .bind(run)
            .bind(i.attempt_id.to_string())
            .bind(i.connection_id.to_string())
            .fetch_one(db)
            .await?;
        checked(
            row.get::<i64, _>("revision") == i.connection_revision,
            STALE,
        )?;
        let policy = DatabasePolicy::parse(&row.get("settings"))?;
        policy.approved(self.wid)?;
        let obj = policy.accepts(&i.object, i.rule.as_deref())?;
        let payload: Value = row.try_get("payload")?;
        let hash: Vec<u8> = row.try_get("context_hash")?;
        let case: String = row.try_get("public_id")?;
        let exec = &payload["execution"];
        checked(
            hash == veriq_assets::editor_hash(&payload)
                && exec["workspaceId"] == self.wid
                && exec["runId"] == self.run
                && exec["caseExecutionId"] == case
                && exec["environmentVersionId"] == row.get::<String, _>("env"),
            CONFLICT,
        )?;
        let key = correlate(&obj.key, self.run, &i.attempt_id.to_string(), &case, exec);
        Ok(Target {
            run,
            attempt: row.try_get("attempt")?,
            connection: row.try_get("connection_pk")?,
            policy,
            sealed: row.try_get("sealed_secret")?,
            key,
            hash,
        })
    }
}
struct Ticket {
    pk: i64,
    snapshot: String,
    fence: String,
    created: PlainDateTime,
}
enum Reserved {
    Replay(Value),
    Pending(Ticket),
}
impl Scope<'_> {
    async fn reserve(&self, db: &mut Db, t: &Target) -> Result<Reserved> {
        let a = self.a;
        let fence = id();
        let key = self.input.request_id.to_string();
        let hash = veriq_assets::editor_hash(
            &json!({"runId":self.run,"request":self.input,"context":hex::encode(&t.hash)}),
        );
        query("INSERT INTO database_observations(workspace_id,public_id,run_id,attempt_id,connection_id,revision,request_key,request_hash,fence,deadline,created_by,updated_by)
    VALUES(?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 30 SECOND,?,?) ON DUPLICATE KEY UPDATE id=id")
    .bind(a.w).bind(id()).bind(t.run).bind(t.attempt).bind(t.connection).bind(self.input.connection_revision).bind(&key).bind(&hash).bind(&fence).bind(a.uid).bind(a.uid).execute(&mut *db).await?;
        let row=query("SELECT id,public_id,created_at,request_hash,fence,result,CAST(deadline<=UTC_TIMESTAMP(6) AS SIGNED) AS available FROM database_observations WHERE workspace_id=? AND created_by=? AND request_key=? AND deleted=0 FOR UPDATE")
     .bind(a.w).bind(a.uid).bind(key).fetch_one(&mut *db).await?;
        checked(row.get::<Vec<u8>, _>("request_hash") == hash, STALE)?;
        if let Some(value) = row.try_get::<Option<Value>, _>("result")? {
            return Ok(Reserved::Replay(value));
        }
        let pk: i64 = row.try_get("id")?;
        if row.get::<String, _>("fence") != fence {
            checked(
                row.get::<i64, _>("available") == 1,
                Fault(409, "DATABASE_REQUEST_PENDING"),
            )?;
            query("UPDATE database_observations SET fence=?,deadline=UTC_TIMESTAMP(6)+INTERVAL 30 SECOND WHERE id=?").bind(&fence).bind(pk).execute(&mut *db).await?;
        }
        let snapshot: String = row.try_get("public_id")?;
        audit(
            db,
            a.w,
            &a.uid.to_string(),
            "evidence.database.reserve",
            &snapshot,
            self.r.rid,
        )
        .await?;
        Ok(Reserved::Pending(Ticket {
            pk,
            snapshot,
            fence,
            created: row.try_get("created_at")?,
        }))
    }
    async fn observe(&self, t: &Target) -> Result<Value> {
        let Some(value) = t.key.as_deref() else {
            return Ok(json!({"outcome":"UNVERIFIABLE","rows":[],"truncated":false}));
        };
        let i = &self.input;
        let identifier = i.connection_id.to_string();
        let future = t.policy.read(
            self.a.w,
            self.wid,
            &identifier,
            &t.sealed,
            Some((&i.object, i.rule.as_deref(), value)),
        );
        Ok(tokio::time::timeout(Duration::from_secs(8), future)
            .await
            .map_err(|_| BUSY)??)
    }
}
pub(crate) async fn verify(r: &Request<'_>, a: &Access, wid: &str, run: &str) -> Result<Response> {
    checked(r.query.is_empty(), INVALID)?;
    let i: Verify = parse(r.body)?;
    checked(
        (1..=9007199254740991).contains(&i.connection_revision)
            && i.object.len() <= 63
            && i.rule
                .as_ref()
                .is_none_or(|s| !s.trim().is_empty() && s.chars().count() <= 100),
        INVALID,
    )?;
    let scope = Scope {
        r,
        a,
        wid,
        run,
        input: i,
    };
    let mut tx = r.app.pool.begin().await?;
    let t = scope.target(&mut tx).await?;
    let reservation = scope.reserve(&mut tx, &t).await?;
    tx.commit().await?;
    let ticket = match reservation {
        Reserved::Replay(v) => return Ok(response(v)),
        Reserved::Pending(ticket) => ticket,
    };
    let result = scope.observe(&t).await;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    let current = scope.target(&mut tx).await?;
    checked(
        (t.run, t.attempt, t.connection, t.hash)
            == (
                current.run,
                current.attempt,
                current.connection,
                current.hash,
            ),
        STALE,
    )?;
    let mut snapshot = match result {
        Ok(v) => v,
        Err(err) => {
            query("UPDATE database_observations SET deadline=UTC_TIMESTAMP(6) WHERE id=? AND fence=? AND result IS NULL").bind(ticket.pk).bind(&ticket.fence).execute(&mut *tx).await?;
            tx.commit().await?;
            return Err(err);
        }
    };
    let observed: PlainDateTime = query_scalar("SELECT UTC_TIMESTAMP(6)")
        .fetch_one(&mut *tx)
        .await?;
    let i = &scope.input;
    let output = snapshot.as_object_mut().ok_or(BUSY)?;
    for (k, v) in [
        ("snapshotId", json!(ticket.snapshot)),
        ("runId", json!(run)),
        ("attemptId", json!(i.attempt_id)),
        ("connectionId", json!(i.connection_id)),
        ("connectionRevision", json!(i.connection_revision)),
        ("rule", json!(i.rule)),
        ("object", json!(i.object)),
        ("createdAt", json!(timestamp(ticket.created))),
        ("observedAt", json!(timestamp(observed))),
    ] {
        output.insert(k.into(), v);
    }
    let n=query("UPDATE database_observations SET observed_at=?,result=? WHERE workspace_id=? AND id=? AND fence=? AND result IS NULL AND deleted=0 AND deadline>UTC_TIMESTAMP(6)")
    .bind(observed).bind(&snapshot).bind(a.w).bind(ticket.pk).bind(ticket.fence).execute(&mut *tx).await?.rows_affected();
    checked(n == 1, STALE)?;
    audit(
        &mut tx,
        a.w,
        &a.uid.to_string(),
        "evidence.database.observe",
        &ticket.snapshot,
        r.rid,
    )
    .await?;
    tx.commit().await?;
    Ok(response(snapshot))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ambiguous_correlation_is_never_used() {
        let value = json!({"variables":{"key":123,"runId":"untrusted","mixed":1},"dataRow":{"values":{"key":"123","mixed":"2","invalid":true}}});
        let lookup = |k| correlate(k, "run", "at", "case", &value);
        assert_eq!(lookup("runId").as_deref(), Some("run"));
        assert_eq!(lookup("key").as_deref(), Some("123"));
        for k in ["mixed", "missing", "invalid"] {
            assert!(lookup(k).is_none())
        }
    }
}
