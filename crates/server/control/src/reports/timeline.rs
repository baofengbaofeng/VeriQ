pub(crate) mod metadata;
pub(crate) mod query;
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
    let page = query::events(db, pk, aid, after, 100).await?;
    Ok(json!({"items":page.items,"nextSequence":page.next,"hasMore":page.more}))
}

pub(super) async fn display(db: &mut Db, w: i64, run: i64, attempt: &str) -> Result<Value> {
    let rows=query("SELECT j.id,e.payload->'$.result' AS summary
        FROM veriq_jobs j JOIN veriq_attempts a ON a.workspace_id=j.workspace_id AND a.job_id=j.id AND a.deleted=0
        LEFT JOIN veriq_execution_events e ON e.attempt_id=a.id AND e.deleted=0 AND e.payload->>'$.type'='CASE_RESULT'
        WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0 AND a.public_id=? LIMIT 2")
        .bind(w).bind(run).bind(attempt).fetch_all(&mut *db).await?;
    // Missing attempts are out of scope. Missing results are valid for an in-flight attempt.
    checked(!rows.is_empty(), MISSING)?;
    let display = if let [row] = rows.as_slice()
        && let Some(result) = row.try_get::<Option<Value>, _>("summary")?
        && let Ok(summary) = serde_json::from_value(result)
    {
        metadata::project(db, w, row.try_get("id")?, &summary).await?
    } else {
        None
    };
    Ok(
        json!({"display":display,"metadataStatus":if display.is_some() {"REDACTED"} else {"ABSENT"},"environment":{}}),
    )
}

pub(crate) async fn attempt(
    db: &mut Db,
    w: i64,
    aid: &str,
    action: &str,
    raw: &str,
) -> Result<Response> {
    let (pk, run): (i64, i64) = sqlx::query_as(
        "SELECT a.id,j.run_id FROM veriq_attempts a JOIN veriq_jobs j ON \
            a.workspace_id=j.workspace_id AND a.job_id=j.id
        WHERE a.workspace_id=? AND a.public_id=? AND a.deleted=0 AND j.deleted=0",
    )
    .bind(w)
    .bind(aid)
    .fetch_one(&mut *db)
    .await?;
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
    let filter = query::Files {
        attempt,
        case,
        states: &f.states,
        kinds: &f.kinds,
        search: f.q.trim(),
        sort: &sort,
        limit: n,
        offset: (p - 1) * n,
    };
    let rows = query::artifacts(db, w, run, filter, query::Projection::Page).await?;
    let total = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = vec![];
    for row in rows {
        if row.try_get::<Option<i64>, _>("id")?.is_none() {
            continue;
        }
        let mut item = json!({"id":row.try_get::<&str,_>("public_id")?,"attemptId":row.try_get::<&str,_>("attempt")?,
            "kind": row.try_get::<&str,_>("kind")?,
            "sha256":row.try_get::<&str,_>("sha256")?,
            "sizeBytes": row.try_get::<i64,_>("size_bytes")?,
            "state":row.try_get::<&str,_>("state")?,"sensitivity":"CREDENTIAL_RESTRICTED"});
        if attempt.is_none() {
            item["attemptNo"] = json!(row.try_get::<i64, _>("fence")?);
            item["caseExecutionId"] = json!(row.try_get::<&str, _>("job")?);
            if f.include_labels {
                item["caseTitle"] = json!(row.try_get::<&str, _>("title")?);
            }
        }
        if f.include_labels
            && let Some(filename) = row.try_get::<Option<&str>, _>("filename")?
            && !filename.trim().is_empty()
        {
            item["filename"] = json!(filename);
        }
        items.push(item)
    }
    Ok(envelope(items, p, n, total))
}
