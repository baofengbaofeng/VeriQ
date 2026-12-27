//! Read only the redacted projection of an already authorized attempt.
//! Limits belong to the consumer, independent of URL and page defaults.
use super::*;

const SAMPLE_SIZE: usize = 30;

pub(crate) struct Events {
    pub items: Vec<Value>,
    pub next: i64,
    pub more: bool,
}

/// On a resumed read the first row must be the cursor itself. Only the
/// trailing row beyond the limit indicates that another page exists.
fn page_rows<T>(rows: &[T], after: i64, limit: usize) -> Result<(&[T], bool)> {
    let page = rows.get(usize::from(after > 0)..).ok_or(INVALID)?;
    Ok((&page[..limit.min(page.len())], page.len() > limit))
}

/// Fetch one independently numbered sample per authorized attempt.
pub(crate) async fn sample(db: &mut Db, pk: i64, aid: &str) -> Result<Events> {
    events(db, pk, aid, 0, SAMPLE_SIZE).await
}

/// Both consumers share the same event shape, redaction and sequence.
pub(super) async fn events(
    db: &mut Db,
    pk: i64,
    aid: &str,
    after: i64,
    limit: usize,
) -> Result<Events> {
    // A unique frame sequence plus step, child and assertion ordinals define
    // the same contiguous positions as ROW_NUMBER. Read the preceding row to
    // reject out-of-range cursors without counting the expanded history.
    let overlap = i64::from(after > 0);
    let rows = query(
        "WITH frames AS (
        SELECT e.sequence_no AS seq,e.created_at,e.payload->>'$.type' AS kind,
        CASE WHEN e.payload->>'$.outcome' IN ('PASSED','FAILED','INCOMPLETE','ERROR','CANCELLED','SKIPPED')
            THEN e.payload->>'$.outcome' END AS outcome,
        IF(e.payload->>'$.type'='CASE_RESULT',e.payload->'$.result',NULL) AS summary
        FROM veriq_execution_events e WHERE e.attempt_id=? AND e.deleted=0),
        steps AS (
            SELECT f.seq,f.created_at,s.idx,0 AS child_idx,s.status,s.duration_ms,s.checks
            FROM frames f JOIN JSON_TABLE(CAST(f.summary AS JSON),'$.steps[*]' COLUMNS(
                idx FOR ORDINALITY,status VARCHAR(32) PATH '$.status',
                duration_ms BIGINT PATH '$.durationMs',checks JSON PATH '$.assertions')) s
            WHERE f.kind='CASE_RESULT'
            UNION ALL
            SELECT f.seq,f.created_at,s.idx,s.child_idx,s.status,s.duration_ms,s.checks
            FROM frames f JOIN JSON_TABLE(CAST(f.summary AS JSON),'$.locations.steps[*]' COLUMNS(
                idx FOR ORDINALITY,NESTED PATH '$.children[*]' COLUMNS(
                    child_idx FOR ORDINALITY,status VARCHAR(32) PATH '$.status',
                    duration_ms BIGINT PATH '$.durationMs',checks JSON PATH '$.assertions'))) s
            WHERE f.kind='CASE_RESULT' AND s.child_idx IS NOT NULL),
        timeline AS (
            SELECT seq,created_at,0 AS idx,0 AS child_idx,0 AS ordinal,kind,
                COALESCE(outcome,summary->>'$.businessOutcome') AS status,
                NULL AS duration_ms,summary->>'$.cleanupStatus' AS cleanup FROM frames
            UNION ALL SELECT seq,created_at,idx,child_idx,0,'STEP_FINISHED',status,duration_ms,NULL FROM steps
            UNION ALL SELECT s.seq,s.created_at,s.idx,s.child_idx,c.ordinal,'ASSERTION_RESULT',c.status,NULL,NULL
            FROM steps s JOIN JSON_TABLE(CAST(s.checks AS JSON),'$[*]' COLUMNS(
                ordinal FOR ORDINALITY,status VARCHAR(32) PATH '$')) c),
        selected AS (SELECT * FROM timeline ORDER BY seq,idx,child_idx,ordinal LIMIT ? OFFSET ?)
        SELECT n.created_at,CAST(n.idx AS SIGNED) AS idx,CAST(n.child_idx AS SIGNED) AS child_idx,
            CAST(n.ordinal AS SIGNED) AS ordinal,CAST(n.kind AS CHAR(32) CHARACTER SET utf8mb4) AS kind,
            CAST(n.status AS CHAR(32) CHARACTER SET utf8mb4) AS status,
            CAST(n.duration_ms AS SIGNED) AS duration_ms,CAST(n.cleanup AS CHAR(32) CHARACTER SET utf8mb4) AS cleanup,
        (SELECT JSON_OBJECT('sourceVersionId',d.dataset_version,'policy',d.policy,
            'responseSha256',LOWER(HEX(d.response_hash)),
            'fetchedAt',DATE_FORMAT(d.observed_at,'%Y-%m-%dT%H:%i:%s.%fZ'),'replayable',CAST('false' AS JSON))
         FROM veriq_execution_events e JOIN veriq_dataset_reads d ON d.attempt_id=e.attempt_id AND d.deleted=0
          AND d.request_key=e.payload->>'$.datasetRequestId'
          WHERE e.attempt_id=? AND e.sequence_no=n.seq AND n.kind='LOG') AS sample
        FROM selected n ORDER BY n.seq,n.idx,n.child_idx,n.ordinal",
    )
    .bind(pk)
    .bind(limit as i64 + overlap + 1)
    .bind(after - overlap)
    .bind(pk)
    .fetch_all(db)
    .await?;
    // Drop both sentinels before projecting samples or advancing the public
    // cursor. The last valid cursor therefore yields an empty terminal page.
    let (page, more) = page_rows(&rows, after, limit)?;
    let mut items = Vec::with_capacity(page.len());
    let mut next = after;
    for row in page {
        next += 1;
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
        let mut event = json!({
            "schemaVersion":"1.0","sequence":next,"attemptId":aid,
            "timestamp":timestamp(row.try_get("created_at")?),
            "type":row.try_get::<&str,_>("kind")?,"payload":payload,"valuesAvailable":false
        });
        if step > 0 {
            let child: i64 = row.try_get("child_idx")?;
            event["stepId"] = if child > 0 {
                json!(format!("step_{step}_{child}"))
            } else {
                json!(format!("step_{step}"))
            };
        }
        if assertion > 0 {
            event["assertionId"] = json!(format!("assertion_{assertion}"));
        }
        items.push(event);
    }

    Ok(Events { items, next, more })
}

/// Sort and filter before policy checks. Excluding a sensitive or oversized
/// candidate must never reveal a third trace through a replacement query.
pub(crate) async fn trace_ids(db: &mut Db, w: i64, run: i64) -> Result<Vec<String>> {
    let filter = Files {
        attempt: None,
        case: None,
        states: "AVAILABLE",
        kinds: "TRACE",
        search: "",
        sort: "id DESC",
        limit: 2,
        offset: 0,
    };
    let rows = artifacts(db, w, run, filter, Projection::Ids).await?;
    rows.iter()
        .filter_map(|r| r.try_get::<Option<String>, _>("public_id").transpose())
        .collect::<sqlx::Result<_>>()
        .map_err(Into::into)
}

pub(super) enum Projection {
    Page,
    Ids,
}

pub(super) struct Files<'a> {
    pub attempt: Option<i64>,
    pub case: Option<String>,
    pub states: &'a str,
    pub kinds: &'a str,
    pub search: &'a str,
    pub sort: &'a str,
    pub limit: i64,
    pub offset: i64,
}

pub(super) async fn artifacts(
    db: &mut Db,
    w: i64,
    run: i64,
    f: Files<'_>,
    projection: Projection,
) -> Result<Vec<MySqlRow>> {
    let Files {
        attempt,
        case,
        sort,
        limit,
        offset,
        ..
    } = f;
    let select = match projection {
        Projection::Page => format!(
            ", selected AS (SELECT *,ROW_NUMBER() OVER(ORDER BY {sort}) AS pos
                FROM matching ORDER BY {sort} LIMIT ? OFFSET ?)
            SELECT totals.n,x.* FROM (SELECT COUNT(*) AS n FROM matching) totals
            LEFT JOIN selected x ON TRUE ORDER BY x.pos"
        ),
        Projection::Ids => {
            format!("SELECT public_id FROM matching ORDER BY {sort} LIMIT ? OFFSET ?")
        }
    };
    // The Supervisor records files in event order. Only trust this mapping
    // if all announced files reached the immutable completion manifest.
    let rows=query(&format!("WITH records AS (
        SELECT f.id,f.public_id,f.size_bytes,f.created_at,LOWER(HEX(f.digest)) AS sha256,
        a.id AS aid,a.fence,a.public_id AS attempt,j.public_id AS job,COALESCE(p.title,tr.title) AS title,
        IF(f.deleted=1 OR a.evidence IN ('RETIRING','RETIRED'),'EXPIRED','AVAILABLE') AS state,
        JSON_LENGTH(c.manifest,'$.artifacts') AS declared,
        JSON_UNQUOTE(JSON_SEARCH(c.manifest,'one',LOWER(HEX(f.digest)),NULL,'$.artifacts[*]')) AS position_path
        FROM veriq_artifacts f JOIN veriq_attempts a ON a.workspace_id=f.workspace_id AND a.id=f.attempt_id
        JOIN veriq_jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id
        LEFT JOIN veriq_publications p ON p.workspace_id=j.workspace_id AND p.id=j.publication_id
        LEFT JOIN veriq_draft_trials tr ON tr.workspace_id=j.workspace_id AND tr.run_id=j.run_id
            AND j.debug=1 AND j.publication_id IS NULL AND tr.deleted=0
        JOIN veriq_completion_receipts c ON c.attempt_id=a.id AND c.workspace_id=a.workspace_id AND c.deleted=0
        WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0 AND a.deleted=0
        AND (? IS NULL OR a.id=?) AND (? IS NULL OR j.public_id=?)),
        names AS (SELECT e.attempt_id,IF(JSON_TYPE(e.payload->'$.name')='STRING',e.payload->>'$.name',NULL) AS filename,
            ROW_NUMBER() OVER(PARTITION BY e.attempt_id ORDER BY e.sequence_no)-1 AS idx,
            COUNT(*) OVER(PARTITION BY e.attempt_id) AS announced
            FROM veriq_execution_events e JOIN (SELECT DISTINCT aid FROM records) ids ON ids.aid=e.attempt_id
            WHERE e.payload->>'$.type'='ARTIFACT' AND e.deleted=0),
        files AS (SELECT r.*,b.filename COLLATE utf8mb4_0900_as_cs AS filename,
            CASE b.filename WHEN 'trace.zip' THEN 'TRACE' WHEN 'screenshot.png' THEN 'SCREENSHOT'
            WHEN 'video.webm' THEN 'VIDEO'
            WHEN 'downloads.tar' THEN 'DOWNLOAD' ELSE 'BINARY' END AS kind
            FROM records r LEFT JOIN names b ON b.attempt_id=r.aid AND b.announced=r.declared
                AND CONCAT('$.artifacts[',b.idx,']')=r.position_path),
        matching AS (SELECT * FROM files WHERE (?='' OR FIND_IN_SET(state,?)) AND (?='' OR FIND_IN_SET(kind,?))
            AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',public_id,sha256,kind,title,attempt)))>0)
        {select}"))
        .bind(w).bind(run).bind(attempt).bind(attempt).bind(&case).bind(&case)
        .bind(f.states).bind(f.states).bind(f.kinds).bind(f.kinds).bind(f.search)
        .bind(limit).bind(offset).fetch_all(db).await?;

    Ok(rows)
}

#[cfg(test)]
mod tests;
