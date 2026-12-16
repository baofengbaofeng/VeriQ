//! Stable reporting over the full run, including skipped jobs and every retry.
//! Only public diagnostic references go into the persistent document.
use super::*;
use auth::Access;
const WEIGHTS: [i64; 6] = [20, 20, 20, 15, 15, 10];
fn score(counts: [(i64, i64); 6]) -> Value {
    let mut weights = 0;
    let mut points = 0.;
    let mut axes = Vec::new();
    for ((hits, total), weight) in counts.into_iter().zip(WEIGHTS) {
        let mut value = None;
        if total > 0 {
            weights += weight;
            let percent = 100. * hits.min(total) as f64 / total as f64;
            value = Some(percent.round() as i64);
            points += percent * weight as f64;
        }
        axes.push(json!({"hits":hits,"total":total,"weight":weight,"value":value}));
    }
    let result = if weights >= 50 && counts[1].0 > 0 {
        let raw = points / weights as f64;
        let limit = if counts[2].0 == 0 || counts[5].0 == 0 {
            59.99
        } else if weights < 85 {
            79.99
        } else {
            100.
        };
        Some((raw.min(limit) * 100.).round() / 100.)
    } else {
        None
    };
    json!({"algorithm":"VQ-1","axes":axes,"score":result,"availableWeight":weights})
}
async fn build(db: &mut Db, w: i64, rid: &str) -> Result<Value> {
    let (run, mut doc) = header_view(db, w, rid).await?;
    checked(doc["run"]["state"] == "FINISHED", CONFLICT)?;
    let rows=query("SELECT j.public_id job,j.state,a.public_id aid,a.outcome,a.evidence,a.fence,
      b.headless,p.is_sensitive,v.public_id case_version,e.public_id env,
      CAST(TIMESTAMPDIFF(MICROSECOND,a.created_at,a.updated_at) DIV 1000 AS SIGNED) elapsed,
      CAST(EXISTS(SELECT 1 FROM execution_events x WHERE x.attempt_id=a.id AND x.deleted=0) AS SIGNED) events,
      CAST(EXISTS(SELECT 1 FROM execution_events x WHERE x.attempt_id=a.id AND x.deleted=0 AND x.payload->>'$.type'='ARTIFACT' AND x.payload->>'$.name'='trace.zip') AS SIGNED) trace,
      (SELECT COUNT(*) FROM attempt_sources x WHERE x.attempt_id=a.id) expected,
      (SELECT COUNT(*) FROM attempt_sources x WHERE x.attempt_id=a.id AND x.state='READY' AND (x.evidence->>'$.kind'='GIT' OR JSON_LENGTH(x.evidence,'$.records')>0)) found,
      (SELECT COUNT(*) FROM execution_events x WHERE x.attempt_id=a.id AND x.deleted=0 AND x.payload->>'$.type'='CASE_RESULT' AND x.payload->>'$.result.businessOutcome'=a.outcome) agrees,
      (SELECT COUNT(*) FROM execution_events x WHERE x.attempt_id=a.id AND x.deleted=0 AND x.payload->>'$.type'='CASE_RESULT' AND x.payload->>'$.result.businessOutcome' IS NOT NULL) comparisons
      FROM jobs j LEFT JOIN attempts a ON a.workspace_id=j.workspace_id AND a.job_id=j.id AND a.deleted=0
      LEFT JOIN attempt_browsers b ON b.attempt_id=a.id LEFT JOIN attempt_evidence_policies p ON p.attempt_id=a.id
      LEFT JOIN execution_bindings eb ON eb.job_id=j.id AND eb.workspace_id=j.workspace_id AND eb.deleted=0
      LEFT JOIN resource_versions v ON v.id=eb.case_version LEFT JOIN resource_versions e ON e.id=eb.environment_version
      WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0 ORDER BY j.id,a.fence").bind(w).bind(run).fetch_all(&mut *db).await?;
    let mut cases = BTreeMap::new();
    let mut refs = vec![];
    let mut counts = [(0, 0); 6];
    for row in &rows {
        let n = |k: &str| row.try_get::<i64, _>(k);
        let job = row.get::<String, _>("job");
        let Some(aid) = row.try_get::<Option<String>, _>("aid")? else {
            cases.insert(job, "SKIPPED".to_string());
            continue;
        };
        let result = row
            .try_get::<Option<String>, _>("outcome")?
            .unwrap_or_else(|| "INCOMPLETE".into());
        let acknowledged = row.get::<&str, _>("evidence") == "ACKNOWLEDGED";
        let trace = row.get::<Option<i8>, _>("is_sensitive") == Some(0);
        let recorded = n("events")?;
        counts[2].0 +=
            n("found")? + recorded + i64::from(trace && acknowledged && n("trace")? == 1);
        counts[2].1 += n("expected")? + 1 + i64::from(trace);
        counts[3].0 += n("agrees")?;
        counts[3].1 += n("comparisons")?;
        if let Some(previous) = cases.insert(job.clone(), result.clone()) {
            counts[4].0 += i64::from(previous == result);
            counts[4].1 += 1;
        }
        counts[5].0 += i64::from(acknowledged && recorded > 0);
        counts[5].1 += 1;
        refs.push(json!({"job":job,"attempt":aid,"outcome":result,"elapsedMs":n("elapsed")?,"headless":row.get::<Option<i8>,_>("headless").map(|n|n==1),"caseVersion":row.get::<Option<String>,_>("case_version"),"environment":row.get::<Option<String>,_>("env"),"evidence":row.get::<&str,_>("evidence")}));
    }
    // The declared scope is the distinct, versioned requirements linked to scheduled publications.
    // Unmapped runs have unknown coverage. A skipped case cannot supply coverage.
    counts[0]=sqlx::query_as("SELECT COUNT(DISTINCT IF(j.state='CLOSED' AND EXISTS(SELECT 1 FROM attempts a WHERE a.job_id=j.id AND a.workspace_id=j.workspace_id AND a.deleted=0 AND a.outcome IN ('PASSED','FAILED')),v.id,NULL)),COUNT(DISTINCT v.id)
     FROM jobs j JOIN case_links l ON l.publication_id=j.publication_id AND l.workspace_id=j.workspace_id AND l.deleted=0
     JOIN asset_versions v ON v.id=l.version_id AND v.workspace_id=j.workspace_id AND v.kind='REQUIREMENT' AND v.deleted=0
     WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0").bind(w).bind(run).fetch_one(&mut *db).await?;

    counts[1] = (
        cases
            .values()
            .filter(|v| matches!(v.as_str(), "FAILED" | "PASSED"))
            .count() as i64,
        cases.len() as i64,
    );
    let mut totals = BTreeMap::<String, i64>::new();
    for v in cases.values() {
        *totals.entry(v.clone()).or_default() += 1;
    }
    let defects=query("SELECT d.public_id,d.title,d.state,a.public_id aid,a.outcome FROM defects d JOIN attempts a ON a.id=d.attempt_id AND a.workspace_id=d.workspace_id JOIN jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id WHERE d.workspace_id=? AND j.run_id=? AND d.deleted=0 AND a.deleted=0 ORDER BY d.id")
        .bind(w).bind(run).fetch_all(&mut *db).await?;
    doc["defects"]=Value::Array(defects.iter().map(|d|json!({"id":d.get::<String,_>("public_id"),"title":d.get::<String,_>("title"),"attempt":d.get::<String,_>("aid"),"state":d.get::<String,_>("state"),"plan":if d.get::<Option<String>,_>("outcome").as_deref()==Some("ERROR"){"ENVIRONMENT"}else{"ASSERTION"}})).collect());
    doc["totals"] = json!(totals);
    doc["attempts"] = json!(refs);
    doc["confidence"] = score(counts);
    let now: PlainDateTime = query_scalar("SELECT UTC_TIMESTAMP(6)")
        .fetch_one(db)
        .await?;
    doc["generatedAt"] = json!(timestamp(now));
    Ok(doc)
}

async fn save(db: &mut Db, w: i64, run: i64, rid: &str, uid: i64, rev: i64) -> Result<Value> {
    let mut doc = build(db, w, rid).await?;
    doc["revision"] = json!(rev);
    query("INSERT INTO run_documents(workspace_id,run_id,revision,document,created_by,updated_by) VALUES(?,?,?,?,?,?)")
        .bind(w).bind(run).bind(rev).bind(&doc).bind(uid).bind(uid).execute(db).await?;
    Ok(doc)
}
const SETTLED: &str = "EXISTS(SELECT 1 FROM jobs j WHERE j.run_id=r.id AND j.deleted=0) AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.run_id=r.id AND j.deleted=0 AND j.state NOT IN ('CLOSED','SKIPPED')) AND NOT EXISTS(SELECT 1 FROM jobs j JOIN attempts a ON a.job_id=j.id LEFT JOIN attempt_sources s ON s.attempt_id=a.id WHERE j.run_id=r.id AND (a.capacity<>'RELEASED' OR a.phase<>'CLOSED' OR a.evidence NOT IN ('ACKNOWLEDGED','RETIRED') OR s.state IN ('WAITING','READING')))";
async fn queue_archive(db: &mut Db, w: i64, run: i64, uid: i64) -> Result<()> {
    query(&format!("SELECT r.id FROM runs r WHERE r.id=? AND r.workspace_id=? AND {SETTLED} AND NOT EXISTS(SELECT 1 FROM assistant_tasks t WHERE t.run_id=r.id AND t.state IN ('QUEUED','ANALYZING','FOLLOWING') AND t.deleted=0) FOR UPDATE"))
      .bind(run).bind(w).fetch_optional(&mut *db).await?.ok_or(CONFLICT)?;
    query("INSERT INTO run_archives(workspace_id,run_id,state,created_by,updated_by) VALUES(?,?,'QUEUED',?,?) ON DUPLICATE KEY UPDATE state=IF(state='FAILED','QUEUED',state)").bind(w).bind(run).bind(uid).bind(uid).execute(db).await?;
    Ok(())
}
pub(crate) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    rid: &str,
    action: &str,
) -> Result<Response> {
    checked(r.scope().is_none(), FORBIDDEN)?;
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Archive {
        confirm: bool,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct New {
        revision: i64,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct View {
        revision: Option<i64>,
    }
    let lock = if r.method == "POST" {
        "FOR UPDATE"
    } else {
        "FOR SHARE"
    };
    let run: i64 = query_scalar(&format!(
        "SELECT id FROM runs WHERE workspace_id=? AND public_id=? AND deleted=0 {lock}"
    ))
    .bind(a.w)
    .bind(rid)
    .fetch_one(&mut *db)
    .await?;
    if action == "archive" {
        checked(a.workspace, FORBIDDEN)?;
        checked(
            r.method == "POST" && r.query.is_empty() && parse::<Archive>(r.body)?.confirm,
            INVALID,
        )?;
        queue_archive(db, a.w, run, a.uid).await?;
        audit(db, a.w, &a.uid.to_string(), "run.archive", rid, r.rid).await?;
        return Ok(response(json!({"accepted":true})));
    }
    let latest: i64 = query_scalar(
        "SELECT COALESCE(MAX(revision),0) FROM run_documents WHERE workspace_id=? AND run_id=?",
    )
    .bind(a.w)
    .bind(run)
    .fetch_one(&mut *db)
    .await?;
    let mut doc = if r.method == "POST" {
        checked(a.execute && r.query.is_empty(), FORBIDDEN)?;
        let input: New = parse(r.body)?;
        checked(input.revision == latest, CONFLICT)?;
        let doc = save(db, a.w, run, rid, a.uid, latest + 1).await?;
        audit(
            db,
            a.w,
            &a.uid.to_string(),
            "run.report.generate",
            rid,
            r.rid,
        )
        .await?;
        doc
    } else {
        checked(r.body.is_empty(), INVALID)?;
        let view: View = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
        if latest == 0 && view.revision.is_none() {
            json!({"revision":0})
        } else {
            let rev = view.revision.unwrap_or(latest);
            checked(rev >= 1, INVALID)?;
            query_scalar::<_,Value>("SELECT document FROM run_documents WHERE workspace_id=? AND run_id=? AND revision=?").bind(a.w).bind(run).bind(rev).fetch_one(&mut *db).await?
        }
    };
    doc["latest"] = json!(latest + i64::from(r.method == "POST"));
    let archive=query("SELECT z.state,z.finished_at,u.public_id actor FROM run_archives z LEFT JOIN accounts u ON u.id=z.created_by WHERE z.workspace_id=? AND z.run_id=?").bind(a.w).bind(run).fetch_optional(&mut *db).await?;
    if let Some(row) = archive {
        doc["archive"] = json!({"state":row.get::<&str,_>("state"),"actor":row.get::<Option<String>,_>("actor"),"at":row.get::<Option<PlainDateTime>,_>("finished_at").map(timestamp)});
    }
    let bytes:i64=query_scalar("SELECT CAST(COALESCE(SUM(x.size_bytes),0) AS SIGNED) FROM jobs j JOIN attempts a ON a.job_id=j.id JOIN attempt_sources s ON s.attempt_id=a.id JOIN repository_snapshots x ON x.source_id=s.id WHERE j.workspace_id=? AND j.run_id=? AND x.cleaned_at IS NULL").bind(a.w).bind(run).fetch_one(&mut *db).await?;
    doc["repositoryBytes"] = json!(bytes);
    if a.download && a.database_view && a.edit && !evidence::policy::sensitive(db,a.w).await? && doc["revision"].as_i64()==Some(latest) &&
    let Some(analysis)=query_scalar::<_,Value>("SELECT analysis FROM assistant_tasks WHERE workspace_id=? AND run_id=? AND created_by=? AND state='COMPLETED' AND analysis IS NOT NULL AND deleted=0 ORDER BY id DESC LIMIT 1 FOR SHARE").bind(a.w).bind(run).bind(a.uid).fetch_optional(&mut *db).await?{
    doc["analysis"]=analysis;
    }
    doc["manage"] = json!(a.workspace);
    doc["execute"] = json!(a.execute);
    Ok(response(doc))
}

async fn retire(pool: &MySqlPool) -> Result<()> {
    let mut tx = pool.begin().await?;
    let next=query("SELECT id,workspace_id,run_id FROM run_archives WHERE state='QUEUED' OR (state='CLEANING' AND lease_until<UTC_TIMESTAMP(6)) ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED").fetch_optional(&mut *tx).await?;
    let Some(row) = next else { return Ok(()) };
    let pk: i64 = row.get("id");
    let keys:Vec<(i64,String)>=sqlx::query_as("SELECT x.id,x.storage_key FROM repository_snapshots x JOIN attempt_sources s ON x.source_id=s.id JOIN attempts a ON s.attempt_id=a.id JOIN jobs j ON j.id=a.job_id WHERE j.workspace_id=? AND j.run_id=? AND x.cleaned_at IS NULL").bind(row.get::<i64,_>("workspace_id")).bind(row.get::<i64,_>("run_id")).fetch_all(&mut *tx).await?;
    query("UPDATE run_archives SET state='CLEANING',lease_until=UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE WHERE id=?").bind(pk).execute(&mut *tx).await?;
    tx.commit().await?;
    let mut ok = true;
    for (key, storage) in keys {
        let path = evidence::collectors::snapshot_path(&storage)?;
        if let Err(err) = tokio::fs::remove_dir_all(&path).await
            && err.kind() != std::io::ErrorKind::NotFound
        {
            ok = false;
            continue;
        }
        query("UPDATE repository_snapshots SET cleaned_at=UTC_TIMESTAMP(6) WHERE id=?")
            .bind(key)
            .execute(pool)
            .await?;
    }
    query("UPDATE run_archives SET state=?,finished_at=IF(?,UTC_TIMESTAMP(6),NULL),lease_until=NULL WHERE id=? AND state='CLEANING'").bind(if ok{"ARCHIVED"}else{"FAILED"}).bind(ok).bind(pk).execute(pool).await?;
    Ok(())
}
pub(crate) async fn poll(pool: &MySqlPool) -> Result<()> {
    retire(pool).await?;
    let mut tx = pool.begin().await?;
    if let Some(days) = std::env::var("VERIQ_AUTO_ARCHIVE_DAYS")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|d| (1..=3650).contains(d))
    {
        let sql = format!(
            "SELECT r.workspace_id,r.id FROM runs r JOIN run_documents d ON d.run_id=r.id AND d.revision=1 WHERE r.deleted=0 AND d.created_at<UTC_TIMESTAMP(6)-INTERVAL ? DAY AND NOT EXISTS(SELECT 1 FROM run_archives z WHERE z.run_id=r.id) AND {SETTLED} ORDER BY r.id LIMIT 1 FOR UPDATE SKIP LOCKED"
        );
        if let Some((w, run)) = sqlx::query_as(&sql)
            .bind(days)
            .fetch_optional(&mut *tx)
            .await?
        {
            queue_archive(&mut tx, w, run, 0).await?;
        }
    }
    // An incomplete upload is visible in a report but still blocks destructive archiving.
    let reportable = SETTLED.replace(
        "'ACKNOWLEDGED','RETIRED'",
        "'ACKNOWLEDGED','RETIRED','INCOMPLETE'",
    );
    let sql = format!(
        "SELECT r.id,r.workspace_id,w.public_id wid,r.public_id,r.created_by FROM runs r JOIN workspaces w ON w.id=r.workspace_id AND w.deleted=0 LEFT JOIN agent_profiles p ON p.workspace_id=r.workspace_id WHERE r.deleted=0 AND COALESCE(p.settings->>'$.autoReport','true')='true' AND NOT EXISTS(SELECT 1 FROM run_documents d WHERE d.workspace_id=r.workspace_id AND d.run_id=r.id) AND {reportable} ORDER BY r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED"
    );
    if let Some(row) = query(&sql).fetch_optional(&mut *tx).await? {
        let run: i64 = row.get("id");
        let w: i64 = row.get("workspace_id");
        let user: i64 = row.get("created_by");
        let rid: &str = row.get("public_id");
        let doc = save(&mut tx, w, run, rid, 0, 1).await?;
        let profile = skills::current(&mut tx, w).await?;
        if matches!(doc["run"]["outcome"].as_str(),Some("FAILED"|"ERROR"|"UNSTABLE"))
            && profile["autoAnalyze"]==true && user>0
            && auth::access(&mut tx,user,row.get("wid")).await.is_ok_and(|a|a.edit)
            && query("SELECT s.id FROM assistant_settings s JOIN workspace_providers p ON s.workspace_id=p.workspace_id AND p.public_id=COALESCE(s.agent_provider,s.default_provider) WHERE s.workspace_id=? AND p.enabled=1 AND p.deleted=0 AND s.deleted=0").bind(w).fetch_optional(&mut *tx).await?.is_some(){
            let cid=query("INSERT INTO conversations(workspace_id,public_id,title,created_by,updated_by) VALUES(?,?,?,?,?)").bind(w).bind(id()).bind(format!("VeriQ · {rid}")).bind(user).bind(user).execute(&mut *tx).await?.last_insert_id();
            query("INSERT INTO conversation_profiles(conversation_id,settings,created_by,updated_by) VALUES(?,?,?,?)").bind(cid).bind(profile).bind(user).bind(user).execute(&mut *tx).await?;
            query("INSERT INTO assistant_tasks(workspace_id,public_id,conversation_id,request_key,run_id,analysis_requested,mode,state,next_at,created_by,updated_by) VALUES(?,?,?,?,?,1,'MANUAL','QUEUED',UTC_TIMESTAMP(6),?,?)").bind(w).bind(id()).bind(cid).bind(id()).bind(run).bind(user).bind(user).execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn evidence_not_pass_rate() {
        assert!(score([(0, 0); 6])["score"].is_null());
        assert_eq!(score([(1, 1); 6])["score"], 100.0);
        assert_eq!(
            score([(0, 0), (1, 1), (1, 1), (1, 1), (0, 0), (1, 1)])["score"],
            79.99
        );
        assert_eq!(
            score([(1, 1), (1, 1), (0, 1), (1, 1), (1, 1), (1, 1)])["score"],
            59.99
        );
    }
}
