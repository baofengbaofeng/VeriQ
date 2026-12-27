//! Freeze source revisions at activation. The API owns private Git directories.
//! A background worker reads log exports after the controlled stop.
use super::*;
use collectors::Snapshot;
#[cfg(unix)]
pub(crate) use collectors::reap;

pub(crate) struct Source {
    pk: i64,
    revision: i64,
    wid: String,
    key: String,
    kind: String,
    settings: Value,
    sealed: Option<Vec<u8>>,
    data: Option<Value>,
}
pub(crate) async fn snapshot(db: &mut Db, w: i64) -> Result<Vec<Source>> {
    let rows=query("SELECT c.id,c.revision,c.public_id,c.kind,c.settings,c.sealed_secret,w.public_id AS wid
        FROM veriq_evidence_connections c JOIN veriq_workspaces w ON c.workspace_id=w.id AND w.deleted=0
        WHERE c.workspace_id=? AND c.deleted=0 AND c.enabled=1 AND c.kind<>'DATABASE' ORDER BY c.id FOR SHARE")
        .bind(w).fetch_all(db).await?;
    Ok(rows
        .iter()
        .map(|r| Source {
            pk: r.get("id"),
            revision: r.get("revision"),
            wid: r.get("wid"),
            key: r.get("public_id"),
            kind: r.get("kind"),
            settings: r.get("settings"),
            sealed: r.get("sealed_secret"),
            data: None,
        })
        .collect())
}
pub(crate) async fn prepare(w: i64, sources: &mut [Source]) -> Result<Vec<Snapshot>> {
    let mut dirs = Vec::new();
    for s in sources {
        if s.kind == "GIT" {
            let result = collectors::capture(
                w,
                &s.wid,
                &s.key,
                &s.kind,
                &s.settings,
                s.sealed.as_deref(),
                None,
            )
            .await?;
            s.data = Some(result.data);
            let checkout = result.checkout.ok_or(BUSY)?;
            dirs.push(
                tokio::task::spawn_blocking(move || checkout.freeze())
                    .await
                    .map_err(|_| BUSY)??,
            );
        }
    }
    Ok(dirs)
}
pub(crate) async fn attach(
    db: &mut Db,
    w: i64,
    pk: i64,
    sources: Vec<Source>,
    dirs: &[Snapshot],
) -> Result<()> {
    let now = snapshot(db, w).await?;
    checked(
        now.len() == sources.len()
            && now
                .iter()
                .zip(&sources)
                .all(|(a, b)| a.pk == b.pk && a.revision == b.revision),
        CONFLICT,
    )?;
    let mut retained = dirs.iter();
    for s in sources {
        let source = query(
            "INSERT INTO veriq_attempt_sources(workspace_id,attempt_id,connection_id,\
                connection_revision,state,evidence) VALUES(?,?,?,?,?,?)",
        )
        .bind(w)
        .bind(pk)
        .bind(s.pk)
        .bind(s.revision)
        .bind(if s.data.is_some() { "READY" } else { "WAITING" })
        .bind(s.data)
        .execute(&mut *db)
        .await?
        .last_insert_id();
        if s.kind == "GIT" {
            let snap = retained.next().ok_or(BUSY)?;
            query("INSERT INTO veriq_repository_snapshots(source_id,storage_key,size_bytes,node_name) VALUES(?,?,?,?)")
              .bind(source)
                .bind(&snap
                  .key)
                .bind(snap
                  .bytes)
                .bind(std::env::var("VERIQ_NODE_NAME")
                  .unwrap_or_else(|_|"local"
                  .into()))
                .execute(&mut *db).await?;
        }
    }
    Ok(())
}
pub(crate) async fn collect(pool: &MySqlPool) -> Result<()> {
    collect_one(pool, None).await.map(|_| ())
}
pub(super) async fn collect_one(pool: &MySqlPool, target: Option<i64>) -> Result<Option<usize>> {
    let mut tx = pool.begin().await?;
    let Some(row)=query("SELECT s.id,s.workspace_id,s.connection_revision,w.public_id AS wid,a.public_id AS aid,
        c.public_id,c.kind,c.settings,c.sealed_secret,c.revision,c.enabled,c.deleted,p.is_sensitive
        FROM veriq_attempt_sources s JOIN veriq_attempts a ON a.workspace_id=s.workspace_id AND a.id=s.attempt_id
        JOIN veriq_workspaces w ON w.id=a.workspace_id AND w.deleted=0
        JOIN veriq_evidence_connections c ON c.workspace_id=s.workspace_id AND c.id=s.connection_id
        LEFT JOIN veriq_attempt_evidence_policies p ON p.workspace_id=s.workspace_id AND p.attempt_id=s.attempt_id
        WHERE c.kind IN ('LOCAL','SSH','ELK') AND ((? IS NULL AND (s.state='WAITING' OR (s.state='READING' AND \
            s.updated_at<UTC_TIMESTAMP(6)-INTERVAL 60 SECOND)))
        OR (s.id=? AND s.state IN ('WAITING','FAILED','READY')))
        AND a.capacity='RELEASED' AND a.phase IN ('SETTLING','CLOSED') ORDER BY s.id LIMIT 1 FOR UPDATE SKIP \
            LOCKED")
        .bind(target).bind(target).fetch_optional(&mut *tx).await? else{return Ok(None)};
    let pk = row.get::<i64, _>("id");
    let lease = id();
    query("UPDATE veriq_attempt_sources SET state='READING',lease_key=? WHERE id=?")
        .bind(&lease)
        .bind(pk)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let data = if row.get::<i64, _>("connection_revision") == row.get::<i64, _>("revision")
        && row.get::<i8, _>("enabled") == 1
        && row.get::<i8, _>("deleted") == 0
    {
        let result = tokio::time::timeout(
            Duration::from_secs(15),
            collectors::capture(
                row.get("workspace_id"),
                &row.get::<String, _>("wid"),
                &row.get::<String, _>("public_id"),
                &row.get::<String, _>("kind"),
                &row.get("settings"),
                row.get::<Option<Vec<u8>>, _>("sealed_secret").as_deref(),
                Some((
                    &row.get::<String, _>("aid"),
                    row.get::<Option<i8>, _>("is_sensitive") != Some(0),
                )),
            ),
        )
        .await;
        result.ok().and_then(|r| r.ok()).map(|v| v.data)
    } else {
        None
    };
    let mut tx = pool.begin().await?;
    let data = if veriq_settings::lock_current(&mut tx).await {
        data
    } else {
        None
    };
    let count = data
        .as_ref()
        .and_then(|v| v["records"].as_array())
        .map(Vec::len);
    let changed=query("UPDATE veriq_attempt_sources s JOIN veriq_evidence_connections c ON \
            c.workspace_id=s.workspace_id AND c.id=s.connection_id
        JOIN veriq_workspaces w ON w.id=s.workspace_id
        SET s.evidence=IF(c.revision=s.connection_revision AND c.enabled=1 AND c.deleted=0 AND w.deleted=0,\
            COALESCE(?,s.evidence),NULL),
        s.state=IF(c.revision=s.connection_revision AND c.enabled=1 AND c.deleted=0 AND w.deleted=0,?,'FAILED'),\
            s.lease_key=NULL
        WHERE s.id=? AND s.state='READING' AND s.lease_key=?")
        .bind(&data).bind(if data.is_some(){"READY"}else{"FAILED"}).bind(pk).bind(lease).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(count.filter(|_| changed.rows_affected() == 1))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    page: Option<i64>,
    size: Option<i64>,
}
pub(crate) async fn list(db: &mut Db, w: i64, aid: &str, raw: &str) -> Result<Response> {
    let p: Page = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (page, size) = collection::pagination(p.page, p.size.or(Some(25)), "")?;
    let pk:i64=query_scalar("SELECT a.id FROM veriq_attempts a JOIN veriq_jobs j ON \
            j.workspace_id=a.workspace_id AND j.id=a.job_id
        JOIN veriq_runs r ON r.workspace_id=j.workspace_id AND r.id=j.run_id WHERE a.workspace_id=? AND \
            a.public_id=? AND a.deleted=0 AND j.deleted=0 AND r.deleted=0
        AND a.evidence NOT IN ('RETIRING','RETIRED') FOR SHARE")
        .bind(w).bind(aid).fetch_one(&mut *db).await?;
    let filter="FROM veriq_attempt_sources s JOIN veriq_evidence_connections c ON s.workspace_id=c.workspace_id \
            AND s.connection_id=c.id AND s.connection_revision=c.revision
        WHERE s.workspace_id=? AND s.attempt_id=? AND c.enabled=1 AND c.deleted=0";
    let total: i64 = query_scalar(&format!("SELECT COUNT(*) {filter}"))
        .bind(w)
        .bind(pk)
        .fetch_one(&mut *db)
        .await?;
    let rows = query(&format!(
        "SELECT c.name,c.kind,s.state,JSON_REMOVE(s.evidence,'$.display') AS evidence \
            {filter} ORDER BY s.id DESC LIMIT ? OFFSET ? FOR SHARE"
    ))
    .bind(w)
    .bind(pk)
    .bind(size)
    .bind((page - 1) * size)
    .fetch_all(db)
    .await?;
    Ok(response(collection::envelope(
        rows.iter()
            .map(|r| {
                json!({
                    "name": r.get::<String,_>("name"),
                    "kind": r.get::<String,_>("kind"),
                    "state": r.get::<String,_>("state"),
                    "evidence": r.get::<Option<Value>,_>("evidence")
                })
            })
            .collect(),
        page,
        size,
        total,
    )))
}
