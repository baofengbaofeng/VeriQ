use super::*;
use collection::{envelope, order, pagination, selection};
use time::Date;

const SOURCE:&str=" FROM veriq_defects d
    LEFT JOIN veriq_defect_details info ON info.workspace_id=d.workspace_id AND info.defect_id=d.id AND \
        info.deleted=0
    LEFT JOIN veriq_manual_tests m ON m.workspace_id=d.workspace_id AND m.id=d.manual_id
    LEFT JOIN veriq_attempts a ON a.workspace_id=d.workspace_id AND a.id=d.attempt_id
    LEFT JOIN veriq_jobs j ON j.workspace_id=d.workspace_id AND j.id=a.job_id
    LEFT JOIN veriq_runs r ON r.workspace_id=d.workspace_id AND r.id=j.run_id
    LEFT JOIN veriq_retests t ON t.workspace_id=d.workspace_id AND t.defect_id=d.id AND t.deleted=0
        AND t.id=IF(info.id IS NULL,(SELECT MAX(tx.id) FROM veriq_retests tx WHERE tx.defect_id=d.id AND \
        tx.deleted=0),info.selected_retest)
    LEFT JOIN veriq_manual_tests rm ON rm.workspace_id=d.workspace_id AND rm.id=t.manual_id
    LEFT JOIN veriq_attempts ra ON ra.workspace_id=d.workspace_id AND ra.id=t.attempt_id
    LEFT JOIN veriq_jobs rj ON rj.workspace_id=d.workspace_id AND rj.id=ra.job_id";
const FIELDS:&str="d.id,d.public_id,d.title,d.revision,d.created_at,d.state,COALESCE(info.issue_key,'') AS issue_key,
    COALESCE(info.description,'') AS description,m.public_id AS source_manual,j.public_id AS job,r.public_id AS run,
    rm.public_id AS retest_manual,rj.public_id AS retest_job";
fn project(row: &MySqlRow) -> Result<Value> {
    let mut value = json!({"id":row.try_get::<String,_>("public_id")?,"title":row.try_get::<String,_>("title")?,
        "revision":row.try_get::<i64,_>("revision")?,"state":row.try_get::<String,_>("state")?,
        "createdAt":timestamp(row.try_get("created_at")?),"description":row.try_get::<String,_>("description")?,
        "issueKey":row.try_get::<String,_>("issue_key")?});
    for (field, column) in [
        ("manualExecutionId", "source_manual"),
        ("caseExecutionId", "job"),
        ("runId", "run"),
        ("retestExecutionId", "retest_manual"),
        ("retestCaseExecutionId", "retest_job"),
    ] {
        if let Some(s) = row.try_get::<Option<String>, _>(column)? {
            value[field] = json!(s);
        }
    }
    Ok(value)
}
pub(super) async fn detail(db: &mut Db, w: i64, id: &str) -> Result<Value> {
    let row = query(&format!(
        "SELECT {FIELDS} {SOURCE} WHERE d.workspace_id=? AND d.public_id=? AND d.deleted=0"
    ))
    .bind(w)
    .bind(id)
    .fetch_one(&mut *db)
    .await?;
    let mut value = project(&row)?;
    value["attachments"] = Value::Array(
        query_scalar(
            "SELECT JSON_OBJECT('id',public_id,'name',filename,'sizeBytes',OCTET_LENGTH(content))
        FROM veriq_defect_attachments WHERE workspace_id=? AND defect_id=? AND deleted=0 ORDER BY id",
        )
        .bind(w)
        .bind(row.try_get::<i64, _>("id")?)
        .fetch_all(&mut *db)
        .await?,
    );
    Ok(value)
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Filter {
    page: Option<i64>,
    size: Option<i64>,
    sort: String,
    q: String,
    state: String,
    source: String,
    from: Option<Date>,
    to: Option<Date>,
    #[serde(default, with = "veriq_clock::option")]
    from_at: Option<time::OffsetDateTime>,
    #[serde(default, with = "veriq_clock::option")]
    to_at: Option<time::OffsetDateTime>,
}
pub(super) async fn list(db: &mut Db, w: i64, raw: &str) -> Result<Value> {
    let f: Filter = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (p, n) = pagination(f.page, f.size, &f.q)?;
    let sort = order(
        &f.sort,
        &[("createdAt", "created_at"), ("state", "state")],
        "id DESC",
    )?;
    selection(
        &f.state,
        &["OPEN", "IN_PROGRESS", "READY_FOR_RETEST", "CLOSED"],
    )?;
    selection(&f.source, &["MANUAL", "AUTOMATED"])?;
    let (from, to) = collection::date_range(f.from, f.to, f.from_at, f.to_at)?;
    let rows=query(&format!("WITH entries AS (
        SELECT d.id,d.created_at,d.state FROM veriq_defects d LEFT JOIN veriq_defect_details s ON \
            s.workspace_id=d.workspace_id AND s.defect_id=d.id
        WHERE d.workspace_id=? AND d.deleted=0 AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',d.public_id,d.title,\
            s.issue_key)))>0
        AND (?='' OR FIND_IN_SET(d.state,?)>0) AND (?='' OR FIND_IN_SET(IF(d.manual_id IS NULL,'AUTOMATED',\
            'MANUAL'),?)>0)
        AND (? IS NULL OR d.created_at>=?) AND (? IS NULL OR d.created_at<?)),
        selected AS (SELECT id, ROW_NUMBER() OVER(ORDER BY {sort}) AS pos FROM entries ORDER BY {sort} LIMIT ? \
            OFFSET ?),
        details AS (SELECT x.pos,{FIELDS} {SOURCE} JOIN selected x ON x.id=d.id)
        SELECT counts.n,details.* FROM (SELECT COUNT(*) n FROM entries) counts LEFT JOIN details ON TRUE ORDER \
            BY details.pos"))
        .bind(w).bind(f.q).bind(&f.state).bind(&f.state).bind(&f.source).bind(&f.source)
        .bind(from).bind(from).bind(to).bind(to).bind(n).bind((p-1)*n).fetch_all(&mut *db).await?;
    let count = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = vec![];
    for row in rows {
        if row.try_get::<Option<String>, _>("public_id")?.is_some() {
            items.push(project(&row)?);
        }
    }
    Ok(envelope(items, p, n, count))
}

// An unstable run still contains a real failure. Never attribute that failure
// to its final, passing attempt. Conversely only a clean pass can close a defect.
const AUTOMATED: &str =
    " FROM veriq_jobs j JOIN veriq_attempts a ON a.job_id=j.id AND a.workspace_id=j.workspace_id
    JOIN veriq_publications p ON p.workspace_id=j.workspace_id AND p.id=j.publication_id
    WHERE j.workspace_id=? AND j.deleted=0 AND j.debug=0 AND j.state='CLOSED' AND a.deleted=0
    AND a.evidence NOT IN ('RETIRING','RETIRED')";
const FAILED: &str =
    " AND a.outcome IN ('FAILED','ERROR') AND a.fence=(SELECT MAX(z.fence) FROM veriq_attempts z
    WHERE z.job_id=j.id AND z.deleted=0 AND z.outcome IN ('FAILED','ERROR'))";
const RETEST: &str = " AND a.fence=j.fence AND (a.outcome IN ('FAILED','ERROR') OR (j.fence=1 AND a.outcome='PASSED'))";
pub(super) async fn attempt(
    db: &mut Db,
    w: i64,
    id: Option<Uuid>,
    failure: bool,
) -> Result<Option<Uuid>> {
    let Some(id) = id else { return Ok(None) };
    let predicate = if failure { FAILED } else { RETEST };
    let value: String = query_scalar(&format!(
        "SELECT a.public_id {AUTOMATED} {predicate} AND j.public_id=? FOR SHARE"
    ))
    .bind(w)
    .bind(id.to_string())
    .fetch_one(db)
    .await?;
    Ok(Some(Uuid::parse_str(&value).map_err(|_| BUSY)?))
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Options {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    source: Option<String>,
    defect_id: Option<Uuid>,
    execution_id: Option<Uuid>,
}
pub(super) async fn options(db: &mut Db, w: i64, raw: &str) -> Result<Value> {
    let f: Options = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (p, n) = pagination(f.page, f.size, &f.q)?;
    let (sql, parent) = match (f.source.as_deref(), f.defect_id) {
        (Some("MANUAL"), None) => (
            "SELECT m.id,m.public_id,m.title,m.outcome FROM veriq_manual_tests m WHERE m.workspace_id=?
            AND m.deleted=0 AND m.outcome IN ('FAILED','BLOCKED')"
                .to_owned(),
            None,
        ),
        (Some("AUTOMATED"), None) => (
            format!("SELECT j.id,j.public_id,p.title,a.outcome {AUTOMATED} {FAILED}"),
            None,
        ),
        (None, Some(id)) => {
            let row=query("SELECT manual_id,attempt_id FROM veriq_defects WHERE workspace_id=? AND public_id=? \
                    AND deleted=0")
                .bind(w).bind(id.to_string()).fetch_one(&mut *db).await?;
            if let Some(parent) = row.try_get::<Option<i64>, _>("manual_id")? {
                ("SELECT m.id,m.public_id,m.title,m.outcome FROM veriq_manual_tests m JOIN veriq_manual_tests \
                        orig ON orig.workspace_id=m.workspace_id
                    AND orig.publication_id<=>m.publication_id AND m.id>orig.id LEFT JOIN veriq_manual_sources \
                        links ON links.workspace_id=m.workspace_id AND links.manual_id=m.id
                    WHERE m.workspace_id=? AND orig.id=? AND m.deleted=0 AND m.outcome IS NOT NULL AND
                    (links.parent_id=orig.id OR NOT EXISTS(SELECT 1 FROM veriq_manual_sources so WHERE \
                        so.workspace_id=m.workspace_id AND so.manual_id=orig.id))".to_owned(),Some(parent))
            } else {
                (format!("SELECT j.id,j.public_id,p.title,a.outcome {AUTOMATED} {RETEST} AND EXISTS(
                    SELECT 1 FROM veriq_attempts orig JOIN veriq_jobs first_job ON first_job.id=orig.job_id AND \
                        first_job.workspace_id=orig.workspace_id
                    WHERE orig.id=? AND orig.workspace_id=j.workspace_id AND \
                        first_job.publication_id=j.publication_id
                    AND j.id>first_job.id AND a.id>orig.id)"),Some(row.try_get("attempt_id")?))
            }
        }
        _ => return Err(INVALID),
    };
    let only = f.execution_id.map(|id| id.to_string());
    let sql=format!("WITH eligible AS ({sql}),matches AS (SELECT * FROM eligible
        WHERE (? IS NULL OR public_id=?) AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',public_id,title)))>0),
        selected AS (SELECT * FROM matches ORDER BY id DESC LIMIT ? OFFSET ?)
        SELECT counts.n,x.public_id,x.title,x.outcome FROM (SELECT COUNT(*) n FROM matches) counts LEFT JOIN \
            selected x ON TRUE ORDER BY x.id DESC");
    let mut statement = query(&sql).bind(w);
    if let Some(pk) = parent {
        statement = statement.bind(pk);
    }
    let rows = statement
        .bind(&only)
        .bind(&only)
        .bind(f.q)
        .bind(n)
        .bind((p - 1) * n)
        .fetch_all(db)
        .await?;
    let count = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = vec![];
    for row in rows {
        if let Some(id) = row.try_get::<Option<String>, _>("public_id")? {
            items.push(json!({
                "id": id,
                "title": row.try_get::<String,_>("title")?,
                "outcome": row.try_get::<String,_>("outcome")?
            }));
        }
    }
    Ok(envelope(items, p, n, count))
}

pub(crate) async fn repair(db: &mut Db, a: &Access, id: &str) -> Result<Value> {
    let row=query("SELECT d.id,d.attempt_id,r.public_id AS run FROM veriq_defects d LEFT JOIN veriq_attempts t \
            ON t.id=d.attempt_id
        LEFT JOIN veriq_jobs j ON j.id=t.job_id LEFT JOIN veriq_runs r ON r.id=j.run_id AND \
            r.workspace_id=d.workspace_id
        WHERE d.workspace_id=? AND d.public_id=? AND d.deleted=0")
        .bind(a.w).bind(id).fetch_one(&mut *db).await?;
    let run = row.try_get::<Option<String>, _>("run")?;
    let mut actions = vec!["COMPARE_FAILED_STEP"];
    let mut count = 0i64;
    // A captured commit is evidence only. It does not grant repository browsing
    // or authorize sending source material to an assistant.
    if a.download
        && query(
            "SELECT id FROM veriq_effective_memberships WHERE workspace_id=? AND account_id=?
        AND JSON_CONTAINS(permissions,JSON_QUOTE('view_database_evidence')) FOR SHARE",
        )
        .bind(a.w)
        .bind(a.uid)
        .fetch_optional(&mut *db)
        .await?
        .is_some()
    {
        count=query_scalar("SELECT CAST(COALESCE(SUM(IF(payload->>'$.kind'='LOG',JSON_LENGTH(payload,\
                '$.records'),0)),0) AS SIGNED)
            FROM (SELECT CAST(CONVERT(f.content USING utf8mb4) AS JSON) AS payload FROM veriq_defect_attachments f
            JOIN veriq_source_receipts r ON r.workspace_id=f.workspace_id AND r.attachment_id=f.id
            WHERE f.workspace_id=? AND f.defect_id=? AND r.deleted=0 AND f.deleted=0 AND UNHEX(SHA2(f.content,\
                256))=r.content_hash) captures")
            .bind(a.w).bind(row.try_get::<i64,_>("id")?).fetch_one(&mut *db).await?;
        let captured:i64=query_scalar("SELECT CAST(COALESCE(SUM(JSON_LENGTH(s.evidence,'$.records')),0) AS SIGNED)
            FROM veriq_attempt_sources s JOIN veriq_evidence_connections c ON c.workspace_id=s.workspace_id AND \
                c.id=s.connection_id
            JOIN veriq_attempts t ON t.workspace_id=s.workspace_id AND t.id=s.attempt_id
            WHERE s.workspace_id=? AND s.attempt_id=? AND c.kind IN ('LOCAL','SSH','ELK') AND \
                s.connection_revision=c.revision
            AND c.enabled=1 AND c.deleted=0 AND t.deleted=0 AND t.evidence NOT IN ('RETIRED','RETIRING')
           ")
            .bind(a.w).bind(row.try_get::<Option<i64>,_>("attempt_id")?).fetch_one(&mut *db).await?;
        count += captured;
        if count > 0 {
            actions.push("INSPECT_CORRELATED_LOGS")
        } else if a.database_query {
            actions.push("COLLECT_SYSTEM_LOGS")
        }
    }
    actions.push("VERIFY_WITH_RETEST");
    Ok(
        json!({"defectId":id,"runId":run,"logCount":count,"sourceRepository":null,
        "knowledgeRepository":null,"repositoryEvidence":[],"repositoryConfigured":false,"suggestedActions":actions}),
    )
}
