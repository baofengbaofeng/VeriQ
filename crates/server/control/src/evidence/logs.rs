use super::*;
use auth::Access;

const SCOPE:&str=" FROM veriq_attempt_sources s
 JOIN veriq_evidence_connections c ON c.workspace_id=s.workspace_id AND c.id=s.connection_id AND \
        c.revision=s.connection_revision AND c.enabled=1 AND c.deleted=0 AND c.kind IN ('SSH','LOCAL','ELK')
 JOIN veriq_attempts a ON a.workspace_id=s.workspace_id AND a.id=s.attempt_id AND a.deleted=0 AND a.evidence \
        NOT IN ('RETIRING','RETIRED')
 JOIN veriq_jobs j ON j.workspace_id=a.workspace_id AND j.id=a.job_id AND j.deleted=0 ";
const RECORDS:&str=" JOIN JSON_TABLE(s.evidence,'$.display[*]' COLUMNS(
 uid VARCHAR(45) PATH '$.id', severity VARCHAR(16) PATH '$.level', at_utc VARCHAR(35) PATH '$.eventAt',
 service_name VARCHAR(200) PATH '$.service', summary VARCHAR(4096) PATH '$.message')) l
 WHERE s.workspace_id=? AND j.run_id=?";
const FILTER: &str = " AND (JSON_LENGTH(?)=0 OR JSON_CONTAINS(?,JSON_QUOTE(l.severity)))
 AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',l.summary,l.service_name,l.severity,c.name)))>0";

pub(super) fn display(v: &Value) -> Value {
    let time = ["eventAt", "timestamp", "@timestamp"]
        .iter()
        .find_map(|k| {
            v[*k].as_str().and_then(|text| {
                time::OffsetDateTime::parse(text, &time::format_description::well_known::Rfc3339)
                    .ok()
            })
        })
        .unwrap_or_else(time::OffsetDateTime::now_utc);
    let field = |key: &str, n| {
        v[key]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(n)
            .collect::<String>()
    };
    let level = field("level", 16);
    json!({
        "id": id(),
        "eventAt": veriq_clock::stamp(time.to_offset(time::UtcOffset::UTC)),
        "level": if level.trim().is_empty(){"INFO"}else{&level},
        "service":field("service",200),"message":field("message",4096)})
}
pub(crate) async fn list(db: &mut Db, a: &Access, run: &str, raw: &str) -> Result<Response> {
    let mut levels = Vec::<String>::new();
    let mut page = None;
    let mut size = None;
    let mut q = None;
    let mut sort = None;
    let pairs: Vec<(String, String)> = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    for (k, v) in pairs {
        match k.as_str() {
            "levels"
                if levels.len() < 100
                    && !v.trim().is_empty()
                    && v.chars().count() <= 16
                    && !levels.contains(&v) =>
            {
                levels.push(v)
            }
            "page" if page.is_none() => page = Some(v.parse().map_err(|_| INVALID)?),
            "size" if size.is_none() => size = Some(v.parse().map_err(|_| INVALID)?),
            "q" if q.is_none() => q = Some(v),
            "sort" if sort.is_none() => sort = Some(v),
            _ => return Err(INVALID),
        }
    }
    let q = q.unwrap_or_default();
    let (p, n) = collection::pagination(page, size.or(Some(25)), &q)?;
    let order = collection::order(
        &sort.unwrap_or_default(),
        &[
            ("eventAt", "l.at_utc"),
            ("level", "l.severity"),
            ("createdAt", "s.created_at"),
        ],
        "s.id DESC,l.uid DESC",
    )?;
    let pk = observations::run_pk(db, a.w, run).await?;
    let configured = a.download
        && query(
            "SELECT id FROM veriq_evidence_connections WHERE workspace_id=? AND kind \
            IN ('LOCAL','SSH','ELK') AND enabled=1 AND deleted=0 LIMIT 1",
        )
        .bind(a.w)
        .fetch_optional(&mut *db)
        .await?
        .is_some();
    let mut result = collection::envelope(vec![], p, n, 0);
    let mut available = Vec::<String>::new();
    if configured {
        available = query_scalar(&format!(
            "SELECT DISTINCT l.severity {SCOPE}{RECORDS} ORDER BY l.severity"
        ))
        .bind(a.w)
        .bind(pk)
        .fetch_all(&mut *db)
        .await?;
        let levels = json!(levels);
        let total: i64 = query_scalar(&format!("SELECT COUNT(*) {SCOPE}{RECORDS}{FILTER}"))
            .bind(a.w)
            .bind(pk)
            .bind(&levels)
            .bind(&levels)
            .bind(q.trim())
            .fetch_one(&mut *db)
            .await?;
        let rows = query(&format!(
            "SELECT l.*,c.name {SCOPE}{RECORDS}{FILTER} ORDER BY {order} LIMIT ? OFFSET ?"
        ))
        .bind(a.w)
        .bind(pk)
        .bind(&levels)
        .bind(&levels)
        .bind(q.trim())
        .bind(n)
        .bind((p - 1) * n)
        .fetch_all(db)
        .await?;
        result = collection::envelope(
            rows.iter()
                .map(|r| {
                    json!({
                        "id": r.get::<String,_>("uid"),
                        "eventAt": r.get::<String,_>("at_utc"),
                        "level": r.get::<String,_>("severity"),
                        "service": r.get::<String,_>("service_name"),
                        "sourceName": r.get::<String,_>("name"),
                        "message": r.get::<String,_>("summary")
                    })
                })
                .collect(),
            p,
            n,
            total,
        );
    }
    result["sourceConfigured"] = json!(configured);
    result["availableLevels"] = json!(available);
    Ok(response(result))
}
pub(crate) async fn targets(db: &mut Db, a: &Access, run: &str) -> Result<Vec<i64>> {
    checked(a.execute && a.download, FORBIDDEN)?;
    let pk = observations::run_pk(db, a.w, run).await?;
    Ok(query_scalar(&format!(
        "SELECT s.id {SCOPE} WHERE s.workspace_id=? AND j.run_id=? AND \
            a.capacity='RELEASED' ORDER BY s.id"
    ))
    .bind(a.w)
    .bind(pk)
    .fetch_all(db)
    .await?)
}
pub(crate) async fn refresh(
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    run: &str,
    ids: Vec<i64>,
) -> Result<Response> {
    let mut saved = 0;
    let mut failed = 0;
    for pk in &ids {
        let mut tx = r.app.pool.begin().await?;
        let now = connections::refresh(&mut tx, r, a, wid).await?;
        checked(now.execute && now.download, FORBIDDEN)?;
        tx.commit().await?;
        if let Some(n) = attempts::collect_one(&r.app.pool, Some(*pk)).await? {
            saved += n
        } else {
            failed += 1
        }
    }
    let mut tx = r.app.pool.begin().await?;
    let now = connections::refresh(&mut tx, r, a, wid).await?;
    checked(ids == targets(&mut tx, &now, run).await?, CONFLICT)?;
    audit(
        &mut tx,
        a.w,
        &a.uid.to_string(),
        "evidence.logs.collect",
        run,
        r.rid,
    )
    .await?;
    tx.commit().await?;
    Ok(response(
        json!({"matched":saved,"saved":saved,"failedSources":failed}),
    ))
}
