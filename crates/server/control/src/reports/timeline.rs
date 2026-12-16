use super::*;
// The console exposes a redacted, contiguous timeline. Each typed step or
// assertion becomes a distinct entry. No URL, log message, variable, response,
// raw Worker error or asserted value enters this read model.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    after: Option<i64>,
}

pub(crate) async fn events(db: &mut Db, pk: i64, aid: &str, raw: &str) -> Result<Value> {
    let cursor: Cursor = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let after = cursor.after.unwrap_or(0);
    checked(after >= 0, INVALID)?;
    let rows=query("WITH frames AS (
        SELECT e.sequence_no AS seq,e.created_at,e.payload->>'$.type' AS kind,
        CASE WHEN e.payload->>'$.outcome' IN ('PASSED','FAILED','INCOMPLETE','ERROR','CANCELLED','SKIPPED') THEN e.payload->>'$.outcome' END AS outcome,
        IF(e.payload->>'$.type'='CASE_RESULT',e.payload->'$.result',NULL) AS summary
        FROM execution_events e WHERE e.attempt_id=? AND e.deleted=0),
        steps AS (SELECT f.seq,f.created_at,s.* FROM frames f JOIN JSON_TABLE(CAST(f.summary AS JSON),'$.steps[*]' COLUMNS(
            idx FOR ORDINALITY,status VARCHAR(32) PATH '$.status',duration_ms BIGINT PATH '$.durationMs',checks JSON PATH '$.assertions')) s
            WHERE f.kind='CASE_RESULT'),
        timeline AS (
            SELECT seq,created_at,0 AS idx,0 AS ordinal,kind,COALESCE(outcome,summary->>'$.businessOutcome') AS status,
                NULL AS duration_ms,summary->>'$.cleanupStatus' AS cleanup FROM frames
            UNION ALL SELECT seq,created_at,idx,0,'STEP_FINISHED',status,duration_ms,NULL FROM steps
            UNION ALL SELECT s.seq,s.created_at,s.idx,c.ordinal,'ASSERTION_RESULT',c.status,NULL,NULL
            FROM steps s JOIN JSON_TABLE(CAST(s.checks AS JSON),'$[*]' COLUMNS(ordinal FOR ORDINALITY,status VARCHAR(32) PATH '$')) c),
        numbered AS (SELECT *,CAST(ROW_NUMBER() OVER(ORDER BY seq,idx,ordinal) AS SIGNED) AS position_no FROM timeline)
        SELECT n.position_no,n.created_at,CAST(n.idx AS SIGNED) AS idx,CAST(n.ordinal AS SIGNED) AS ordinal,CAST(n.kind AS CHAR(32) CHARACTER SET utf8mb4) AS kind,CAST(n.status AS CHAR(32) CHARACTER SET utf8mb4) AS status,
            CAST(n.duration_ms AS SIGNED) AS duration_ms,CAST(n.cleanup AS CHAR(32) CHARACTER SET utf8mb4) AS cleanup,totals.total,
        (SELECT JSON_OBJECT('sourceVersionId',d.dataset_version,'policy',d.policy,'responseSha256',LOWER(HEX(d.response_hash)),
            'fetchedAt',DATE_FORMAT(d.observed_at,'%Y-%m-%dT%H:%i:%s.%fZ'),'replayable',CAST('false' AS JSON))
         FROM execution_events e JOIN dataset_reads d ON d.attempt_id=e.attempt_id AND d.deleted=0
          AND d.request_key=e.payload->>'$.datasetRequestId' WHERE e.attempt_id=? AND e.sequence_no=n.seq AND n.kind='LOG') AS sample
        FROM (SELECT COUNT(*) AS total FROM numbered) totals LEFT JOIN numbered n ON n.position_no>? ORDER BY n.position_no LIMIT 100")
        .bind(pk).bind(pk).bind(after).fetch_all(db).await?;
    let total: i64 = rows.first().ok_or(BUSY)?.try_get("total")?;
    checked(after <= total, INVALID)?;
    let mut items = Vec::new();
    let mut next = after;
    for row in rows {
        let Some(seq) = row.try_get::<Option<i64>, _>("position_no")? else {
            continue;
        };
        let (step, assertion): (i64, i64) = (row.try_get("idx")?, row.try_get("ordinal")?);
        let mut payload = json!({"withheld":true});
        if let Some(sample) = row.try_get::<Option<Value>, _>("sample")? {
            payload["sample"] = sample;
        }
        if let Some(status) = row.try_get::<Option<&str>, _>("status")? {
            payload["status"] = json!(status);
        }
        if let Some(cleanup) = row.try_get::<Option<&str>, _>("cleanup")? {
            payload["cleanupStatus"] = json!(cleanup);
        }
        if let Some(ms) = row.try_get::<Option<i64>, _>("duration_ms")? {
            payload["durationMs"] = json!(ms);
        }
        let mut event = json!({"schemaVersion":"1.0","sequence":seq,"attemptId":aid,"timestamp":timestamp(row.try_get("created_at")?),
            "type":row.try_get::<&str,_>("kind")?,"payload":payload,"valuesAvailable":false});
        if step > 0 {
            event["stepId"] = json!(format!("step_{step}"));
        }
        if assertion > 0 {
            event["assertionId"] = json!(format!("assertion_{assertion}"));
        }
        items.push(event);
        next = seq;
    }
    Ok(json!({"items":items,"nextSequence":next,"hasMore":next<total}))
}

pub(super) async fn display(db: &mut Db, w: i64, run: i64, attempt: &str) -> Result<Value> {
    let row=query("SELECT COALESCE(p.public_id,tr.public_id) AS public_id,COALESCE(p.title,tr.title) AS title,d.content->'$.document' AS doc
        FROM jobs j JOIN attempts a ON a.workspace_id=j.workspace_id AND a.job_id=j.id AND a.deleted=0
        LEFT JOIN publications p ON p.workspace_id=j.workspace_id AND p.id=j.publication_id LEFT JOIN draft_trials tr ON tr.workspace_id=j.workspace_id AND tr.run_id=j.run_id AND j.debug=1 AND j.publication_id IS NULL AND tr.deleted=0
        LEFT JOIN execution_bindings b ON b.job_id=j.id AND b.workspace_id=j.workspace_id AND b.deleted=0
        LEFT JOIN resource_versions v ON v.workspace_id=j.workspace_id AND v.id=b.case_version
        LEFT JOIN draft_validations q ON q.workspace_id=j.workspace_id AND q.id=COALESCE(v.validation_id,tr.validation_id)
        LEFT JOIN authoring_drafts d ON d.workspace_id=j.workspace_id AND d.id=q.draft_id
        WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0 AND a.public_id=?")
        .bind(w).bind(run).bind(attempt).fetch_one(db).await?;
    let Some(doc) = row.try_get::<Option<Value>, _>("doc")? else {
        return Ok(json!({"display":null,"metadataStatus":"ABSENT","environment":{}}));
    };
    let mut steps = vec![];
    for (i, step) in doc["steps"]
        .as_array()
        .ok_or(CONFLICT)?
        .iter()
        .take(1024)
        .enumerate()
    {
        let id = format!("step_{}", i + 1);
        let assertions=step["assertions"].as_array().into_iter().flatten().take(4096).enumerate().map(|(j,a)|{
            let key=format!("assertion_{}",j+1);
            json!({"id":key,"sourceId":a["id"].as_str().unwrap_or(&key),"sourcePath":format!("/steps/{i}/assertions/{j}"),
                "type":a["type"].as_str().unwrap_or("assertion"),"severity":a["severity"].as_str().unwrap_or("BLOCK"),"expectedSource":"REDACTED"})
        }).collect::<Vec<_>>();
        steps.push(json!({"id":id,"sourceId":step["id"].as_str().unwrap_or(&id),"sourcePath":format!("/steps/{i}"),"action":step["action"],
            "order":i+1,"assertions":assertions,"observers":[]}));
    }
    Ok(
        json!({"display":{"caseVersionId":row.try_get::<&str,_>("public_id")?,"caseKey":doc["caseKey"],
        "title":row.try_get::<&str,_>("title")?,"steps":steps},"metadataStatus":"REDACTED","environment":{}}),
    )
}

pub(crate) async fn attempt(
    db: &mut Db,
    w: i64,
    aid: &str,
    action: &str,
    raw: &str,
) -> Result<Response> {
    let (pk,run):(i64,i64)=sqlx::query_as("SELECT a.id,j.run_id FROM attempts a JOIN jobs j ON a.workspace_id=j.workspace_id AND a.job_id=j.id
        WHERE a.workspace_id=? AND a.public_id=? AND a.deleted=0 AND j.deleted=0")
        .bind(w).bind(aid).fetch_one(&mut *db).await?;
    Ok(response(match action {
        "history" => events(db, pk, aid, raw).await?,
        "artifacts" => artifacts(db, w, run, Some(pk), raw).await?,
        _ => return Err(MISSING),
    }))
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Artifacts {
    case_execution_id: Option<Uuid>,
    page: Option<i64>,
    size: Option<i64>,
    sort: String,
    q: String,
    include_labels: bool,
    states: String,
    kinds: String,
}

pub(crate) async fn artifacts(
    db: &mut Db,
    w: i64,
    run: i64,
    attempt: Option<i64>,
    raw: &str,
) -> Result<Value> {
    let f: Artifacts = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (p, n) = pagination(f.page, f.size, &f.q)?;
    selection(&f.states, &["AVAILABLE", "EXPIRED"])?;
    selection(
        &f.kinds,
        &[
            "TRACE",
            "SCREENSHOT",
            "VIDEO",
            "HTML",
            "JUNIT",
            "LOG",
            "SOURCE",
            "MANIFEST",
            "DOWNLOAD",
            "BINARY",
        ],
    )?;
    let sort = order(
        &f.sort,
        &[
            ("attempt", "fence"),
            ("kind", "kind"),
            ("sizeBytes", "size_bytes"),
            ("createdAt", "created_at"),
        ],
        "id DESC",
    )?;
    let case = f.case_execution_id.map(|v| v.to_string());
    // The Supervisor records files in event order. Only trust this mapping
    // if all announced files reached the immutable completion manifest.
    let rows=query(&format!("WITH records AS (
        SELECT f.id,f.public_id,f.size_bytes,f.created_at,LOWER(HEX(f.digest)) AS sha256,
        a.id AS aid,a.fence,a.public_id AS attempt,j.public_id AS job,COALESCE(p.title,tr.title) AS title,
        IF(f.deleted=1 OR a.evidence IN ('RETIRING','RETIRED'),'EXPIRED','AVAILABLE') AS state,
        JSON_LENGTH(c.manifest,'$.artifacts') AS declared,
        JSON_UNQUOTE(JSON_SEARCH(c.manifest,'one',LOWER(HEX(f.digest)),NULL,'$.artifacts[*]')) AS position_path
        FROM artifacts f JOIN attempts a ON a.workspace_id=f.workspace_id AND a.id=f.attempt_id
        JOIN jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id
        LEFT JOIN publications p ON p.workspace_id=j.workspace_id AND p.id=j.publication_id LEFT JOIN draft_trials tr ON tr.workspace_id=j.workspace_id AND tr.run_id=j.run_id AND j.debug=1 AND j.publication_id IS NULL AND tr.deleted=0
        JOIN completion_receipts c ON c.attempt_id=a.id AND c.workspace_id=a.workspace_id AND c.deleted=0
        WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0 AND a.deleted=0
        AND (? IS NULL OR a.id=?) AND (? IS NULL OR j.public_id=?)),
        names AS (SELECT e.attempt_id,e.payload->>'$.name' AS filename,
            ROW_NUMBER() OVER(PARTITION BY e.attempt_id ORDER BY e.sequence_no)-1 AS idx,
            COUNT(*) OVER(PARTITION BY e.attempt_id) AS announced
            FROM execution_events e JOIN (SELECT DISTINCT aid FROM records) ids ON ids.aid=e.attempt_id
            WHERE e.payload->>'$.type'='ARTIFACT' AND e.deleted=0),
        files AS (SELECT r.*,CASE b.filename WHEN 'trace.zip' THEN 'TRACE' WHEN 'screenshot.png' THEN 'SCREENSHOT' WHEN 'video.webm' THEN 'VIDEO'
            WHEN 'downloads.tar' THEN 'DOWNLOAD' ELSE 'BINARY' END AS kind
            FROM records r LEFT JOIN names b ON b.attempt_id=r.aid AND b.announced=r.declared AND CONCAT('$.artifacts[',b.idx,']')=r.position_path),
        matching AS (SELECT * FROM files WHERE (?='' OR FIND_IN_SET(state,?)) AND (?='' OR FIND_IN_SET(kind,?))
            AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',public_id,sha256,kind,title,attempt)))>0),
        selected AS (SELECT *,ROW_NUMBER() OVER(ORDER BY {sort}) AS pos FROM matching ORDER BY {sort} LIMIT ? OFFSET ?)
        SELECT totals.n,x.* FROM (SELECT COUNT(*) AS n FROM matching) totals LEFT JOIN selected x ON TRUE ORDER BY x.pos"))
        .bind(w).bind(run).bind(attempt).bind(attempt).bind(&case).bind(&case)
        .bind(&f.states).bind(&f.states).bind(&f.kinds).bind(&f.kinds).bind(f.q.trim()).bind(n).bind((p-1)*n).fetch_all(db).await?;
    let total = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = vec![];
    for row in rows {
        if row.try_get::<Option<i64>, _>("id")?.is_none() {
            continue;
        }
        let mut item = json!({"id":row.try_get::<&str,_>("public_id")?,"attemptId":row.try_get::<&str,_>("attempt")?,
            "kind":row.try_get::<&str,_>("kind")?,"sha256":row.try_get::<&str,_>("sha256")?,"sizeBytes":row.try_get::<i64,_>("size_bytes")?,
            "state":row.try_get::<&str,_>("state")?,"sensitivity":"CREDENTIAL_RESTRICTED"});
        if attempt.is_none() {
            item["attemptNo"] = json!(row.try_get::<i64, _>("fence")?);
            item["caseExecutionId"] = json!(row.try_get::<&str, _>("job")?);
            if f.include_labels {
                item["caseTitle"] = json!(row.try_get::<&str, _>("title")?);
            }
        }
        items.push(item)
    }
    Ok(envelope(items, p, n, total))
}
