use super::*;
use auth::Access;
use axum::response::sse::{Event, KeepAlive, Sse};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Run {
    request_id: Uuid,
    publication_id: Uuid,
    matrix: Vec<serde_json::Map<String, Value>>,
    #[serde(default)]
    minimum_isolation: Minimum,

    #[serde(default)]
    debug: bool,
}
#[derive(Default, Deserialize)]
enum Minimum {
    #[default]
    L1 = 1,
    L2,
    L3,
    L4,
}

pub(super) async fn workspace(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    p: &[&str],
) -> Result<Response> {
    let w = a.w;
    let actor = a.uid.to_string();
    checked(
        r.method == "GET"
            || match p {
                ["runs"] | ["attempts", _, "cancel" | "retry"] => a.execute,
                ["attempts", _, "verify-shutdown"] => a.environment,
                ["compilations", _, "review"] => a.publish,
                _ => a.edit,
            },
        FORBIDDEN,
    )?;
    match (r.method, p) {
        ("POST", ["publications"]) => reviews::submit(db, r, a).await,
        ("GET", ["compilations"]) => reviews::pending(db, r, a).await,
        ("GET", ["compilations", cid]) => reviews::detail(db, a, cid).await,
        ("POST", ["compilations", cid, "review"]) => reviews::decide(db, r, a, cid).await,
        ("POST", ["runs"]) => {
            let input: Run = parse(r.body)?;
            checked(
                (!input.debug || a.edit)
                    && !input.request_id.is_nil()
                    && !input.publication_id.is_nil()
                    && !input.matrix.is_empty()
                    && input.matrix.len() <= 100
                    && input
                        .matrix
                        .iter()
                        .all(|v| json!(v).to_string().len() <= 131072),
                INVALID,
            )?;
            let request = input.request_id.to_string();
            let hash = digest(veriq_crypto::canonical_json(parse::<Value>(r.body)?));
            let pub_id: i64 = query_scalar(
                "SELECT id FROM veriq_publications WHERE workspace_id=? AND public_id=? \
                    AND deleted=0 FOR SHARE",
            )
            .bind(w)
            .bind(input.publication_id.to_string())
            .fetch_one(&mut *db)
            .await?;
            let rid = id();
            query("INSERT INTO veriq_runs(workspace_id,public_id,request_key,digest,publication_id,created_by) \
                    VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id")
                .bind(w)
                .bind(&rid)
                .bind(&request)
                .bind(&hash)
                .bind(pub_id)
                .bind(a
                        .uid)
                .execute(&mut *db).await?;
            let row=query("SELECT id,public_id,digest FROM veriq_runs WHERE workspace_id=? AND created_by=? AND \
                    request_key=? FOR UPDATE").bind(w).bind(a.uid).bind(&request).fetch_one(&mut *db).await?;
            checked(row.get::<Vec<u8>, _>("digest") == hash, CONFLICT)?;
            let original: String = row.get("public_id");
            if original == rid {
                let rows =
                    veriq_assets::execution::prepare(db, w, pub_id, &rid, &json!(input.matrix))
                        .await?;
                let minimum = input.minimum_isolation as i8;
                for (index, job) in rows.into_iter().enumerate() {
                    let pk=query("INSERT INTO veriq_jobs(workspace_id,public_id,run_id,publication_id,\
                            matrix_index,payload,state,debug,minimum_isolation,created_by) VALUES(?,?,?,?,?,?,\
                            'QUEUED',?,?,?)")
                        .bind(w)
                        .bind(&job
                                .id)
                        .bind(row
                                .get::<i64,_>("id"))
                        .bind(job
                                .publication)
                        .bind(index as i32)
                        .bind(job
                                .payload())
                        .bind(input
                                .debug)
                        .bind(minimum)
                        .bind(a
                                .uid)
                        .execute(&mut *db).await?
                        .last_insert_id() as i64;
                    job.persist(db, w, a.uid, pk).await?;
                }
                audit(db, w, &actor, "run.create", &rid, &request).await?;
            }
            Ok(response(json!({"runId":original})))
        }
        ("GET", ["runs", rid]) => {
            let (page, size) = r.page()?;
            let run: i64 =
                query_scalar("SELECT id FROM veriq_runs WHERE workspace_id=? AND public_id=?")
                    .bind(w)
                    .bind(rid)
                    .fetch_one(&mut *db)
                    .await?;
            let mut status = reports::status(db, w, run).await?;
            let total: i64 = query_scalar(
                "SELECT COUNT(*) FROM veriq_jobs j LEFT JOIN veriq_attempts a ON \
                    a.job_id=j.id WHERE j.run_id=?",
            )
            .bind(run)
            .fetch_one(&mut *db)
            .await?;
            let list=query("SELECT j.public_id AS job,j.state,j.debug,j.matrix_index,j.minimum_isolation,\
                    a.isolation_level,
            JSON_OBJECT('entry',IF(b.id IS NULL,NULL,CAST(j.payload->>'$.execution.suiteEntryIndex' AS SIGNED)),
                'row',IF(b.id IS NULL,NULL,j.payload->>'$.execution.dataRow.key')) AS axes,a.public_id AS \
                    attempt,a.phase,a.capacity,a.outcome,a.evidence,a.fence FROM veriq_jobs j LEFT JOIN \
                    veriq_execution_bindings b ON b.workspace_id=j.workspace_id AND b.job_id=j.id LEFT JOIN \
                    veriq_attempts a ON a.job_id=j.id WHERE j.run_id=? ORDER BY j.matrix_index,a.fence LIMIT ? \
                    OFFSET ?").bind(run).bind(size).bind((page-1)*size).fetch_all(db).await?;
            let items = list
                .iter()
                .map(|row| -> Result<Value> {
                    let axes: Value = row.try_get("axes")?;
                    Ok(json!({
                        "suiteEntryIndex":axes["entry"],"rowKey":axes["row"],
                        "debug":row.try_get::<bool,_>("debug")?,
                        "jobId":row.try_get::<String,_>("job")?,
                        "state":row.try_get::<String,_>("state")?,
                        "minimumIsolation":format!("L{}",row.try_get::<i8,_>("minimum_isolation")?),
                        "isolation":row.try_get::<Option<i8>,_>("isolation_level")?.map(|level|format!("L{level}")),
                        "matrixIndex":row.try_get::<i32,_>("matrix_index")?,
                        "attemptId":row.try_get::<Option<String>,_>("attempt")?,
                        "phase":row.try_get::<Option<String>,_>("phase")?,
                        "capacity":row.try_get::<Option<String>,_>("capacity")?,
                        "outcome":row.try_get::<Option<String>,_>("outcome")?,
                        "evidence":row.try_get::<Option<String>,_>("evidence")?,
                        "fencingToken":row.try_get::<Option<i64>,_>("fence")?.map(|x|x.to_string())
                    }))
                })
                .collect::<Result<Vec<_>>>()?;
            status["items"] = json!(items);
            status["page"] = json!(page);
            status["size"] = json!(size);
            status["total"] = json!(total);
            Ok(response(status))
        }
        ("POST", ["attempts", aid, "verify-shutdown"]) => {
            runtime::verify_shutdown(db, r, a, aid).await
        }
        ("POST", ["attempts", aid, op @ ("cancel" | "retry")]) => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields, rename_all = "camelCase")]
            struct Target {
                fencing_token: String,
            }
            let body: Target = parse(r.body)?;
            if *op == "retry" {
                veriq_plans::retry(db, w, aid, &body.fencing_token)
                    .await
                    .map_err(|e| Fault(e.status, e.code))?;
            } else {
                let row=query("SELECT a.id,a.job_id,a.fence,a.phase,a.capacity,j.fence AS current_fence,j.state \
                        FROM veriq_jobs j JOIN veriq_attempts a ON a.job_id=j.id WHERE a.workspace_id=? AND \
                        a.public_id=? FOR UPDATE").bind(w).bind(aid).fetch_one(&mut *db).await?;
                checked(
                    row.get::<i64, _>("fence") == row.get::<i64, _>("current_fence")
                        && body.fencing_token == row.get::<i64, _>("fence").to_string(),
                    CONFLICT,
                )?;
                let phase: String = row.get("phase");
                checked(
                    matches!(phase.as_str(), "CLAIMED" | "ACTIVATED" | "RUNNING"),
                    CONFLICT,
                )?;
                query("UPDATE veriq_attempts SET cancel=1 WHERE id=?")
                    .bind(row.get::<i64, _>("id"))
                    .execute(&mut *db)
                    .await?;
            }
            audit(db, w, &actor, op, aid, r.rid).await?;
            Ok(response(json!({"accepted":true})))
        }
        _ => Err(MISSING),
    }
}
pub(super) async fn report(
    db: &mut Db,
    uid: i64,
    aid: &str,
    query_string: &str,
) -> Result<Response> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Cursor {
        after: Option<i64>,
        limit: Option<i64>,
    }
    let cursor: Cursor = serde_urlencoded::from_str(query_string).map_err(|_| INVALID)?;
    let after = cursor.after.unwrap_or(0);
    let limit = cursor.limit.unwrap_or(100);
    checked(after >= 0 && (1..=100).contains(&limit), INVALID)?;
    let row=query("SELECT a.*,j.debug,j.public_id AS job,r.public_id AS run,COALESCE(p.public_id,tr.public_id) \
            AS publication,c.public_id AS receipt,c.manifest,s.proof FROM veriq_attempts a JOIN veriq_jobs j ON \
            j.id=a.job_id JOIN veriq_runs r ON r.id=j.run_id LEFT JOIN veriq_publications p ON \
            p.workspace_id=j.workspace_id AND p.id=j.publication_id LEFT JOIN veriq_draft_trials tr ON \
            tr.workspace_id=j.workspace_id AND tr.run_id=j.run_id AND j.debug=1 AND j.publication_id IS NULL \
            AND tr.deleted=0 JOIN veriq_effective_memberships m ON m.workspace_id=a.workspace_id JOIN \
            veriq_workspaces w ON w.id=m.workspace_id LEFT JOIN veriq_completion_receipts c ON \
            c.attempt_id=a.id LEFT JOIN veriq_stop_receipts s ON s.attempt_id=a.id WHERE a.public_id=? AND \
            m.account_id=? AND a.deleted=0 AND j.deleted=0 AND m.deleted=0 AND w.deleted=0 FOR \
            SHARE").bind(aid).bind(uid).fetch_one(&mut *db).await?;
    let count: i64 = row.get("sequence_no");
    let pk: i64 = row.get("id");
    checked(after <= count, INVALID)?;
    // The attempt lock fixes the high-water mark. Size the page before reading the
    // JSON so a hundred near-maximum log events never fill one API allocation.
    let sizes:Vec<(i64,i64)>=sqlx::query_as("SELECT sequence_no,CAST(OCTET_LENGTH(CAST(payload AS CHAR \
            CHARACTER SET utf8mb4)) AS SIGNED)
        FROM veriq_execution_events WHERE attempt_id=? AND sequence_no>? AND sequence_no<=? ORDER BY \
            sequence_no LIMIT ?")
        .bind(pk).bind(after).bind(count).bind(limit).fetch_all(&mut *db).await?;
    let mut next = after;
    let mut bytes = 0;
    for (seq, size) in sizes {
        checked(seq == next + 1, BUSY)?;
        if next != after && bytes + size > 4 * 1024 * 1024 {
            break;
        }
        bytes += size;
        next = seq;
    }
    checked(next == count || next > after, BUSY)?;
    let events: Vec<Value> = query_scalar(
        "SELECT payload FROM veriq_execution_events WHERE attempt_id=? AND sequence_no>? AND sequence_no<=? \
                ORDER BY sequence_no",
    ).bind(pk).bind(after).bind(next).fetch_all(&mut *db).await?;
    checked(events.len() as i64 == next - after, BUSY)?;
    let reads:Vec<Value>=query_scalar("SELECT JSON_OBJECT('requestId',request_key,'sourceVersionId',\
            dataset_version,'policy',policy,
        'responseSha256',LOWER(HEX(response_hash)),'rowCount',row_count,'pageCount',page_count,
        'fetchedAt',DATE_FORMAT(observed_at,'%Y-%m-%dT%H:%i:%s.%fZ'),'replayable',CAST('false' AS JSON))
        FROM veriq_dataset_reads WHERE attempt_id=? AND deleted=0 ORDER BY id LIMIT 256")
        .bind(pk).fetch_all(&mut *db).await?;
    let artifacts: Vec<Value> = query_scalar(
        "SELECT JSON_OBJECT('id',public_id,'sha256',LOWER(HEX(digest)),'size',size_bytes)
        FROM veriq_artifacts WHERE attempt_id=? AND deleted=0 ORDER BY id",
    )
    .bind(pk)
    .fetch_all(db)
    .await?;
    Ok(response(json!({
        "attemptId": aid,
        "debug": row.get::<bool,_>("debug"),
        "jobId": row.get::<String,_>("job"),
        "runId": row.get::<String,_>("run"),
        "publicationId": row.get::<String,_>("publication"),
        "phase": row.get::<String,_>("phase"),
        "outcome": row.get::<Option<String>,_>("outcome"),
        "capacity": row.get::<String,_>("capacity"),
        "evidence": row.get::<String,_>("evidence"),
        "manifest": row.get::<Option<Value>,_>("manifest"),
        "proof": row.get::<Option<Value>,_>("proof"),
        "receipt": row.get::<Option<String>,_>("receipt"),
        "events": events,
        "eventCount": count,
        "nextCursor": next,
        "hasMore": next<count,
        "artifacts": artifacts,
        "datasetReads": reads
    })))
}
fn stream_number(s: &str) -> Result<i64> {
    checked(
        s.len() <= 19 && s.bytes().all(|c| c.is_ascii_digit()),
        INVALID,
    )?;
    s.parse().map_err(|_| INVALID)
}

pub(super) async fn stream(r: &Request<'_>) -> Result<Response> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct Filter {
        workspace_id: Uuid,
        after: Option<String>,
    }
    let f: Filter = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    let resume = header(r.headers, "last-event-id")
        .or(f.after.as_deref())
        .unwrap_or("0");
    let app = r.app.clone();
    let headers = r.headers.clone();
    let wid = f.workspace_id.to_string();
    checked(r.scope().is_none_or(|s| s == wid), FORBIDDEN)?;
    let mut tx = app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let grant = auth::access(&mut tx, uid, &wid).await?;
    let prefix = format!("v2.{:x}.", Sha256::digest(format!("{wid}/{uid}")));
    let mut cursor = if let Some(seq) = resume.strip_prefix(&prefix) {
        let seq = stream_number(seq)?;
        let head: Option<i64> = query_scalar(
            "SELECT last_seq FROM veriq_inbox_stream_heads WHERE workspace_id=? AND account_id=?",
        )
        .bind(grant.w)
        .bind(uid)
        .fetch_optional(&mut *tx)
        .await?;
        checked(seq <= head.unwrap_or(0), INVALID)?;
        seq
    } else {
        // Numeric cursors tracked allocation order and cannot prove a contiguous prefix.
        stream_number(resume)?;
        0
    };
    tx.commit().await?;
    let stream = async_stream::stream! {
    let stream_lifetime=crate::traffic::Stream::open();
    loop{
    let mut request=Request{employee:None,app:&app,headers:&headers,rid:"stream",query:"",method:"GET",body:&[]};
    // SSE bodies run after dispatch. Bind each authorization to the latest database generation.
    let Ok(ctx)=app.settings_context().await else{break};
    let result:Result<Vec<MySqlRow>>=ctx.run(async{
    request.verify_employee().await?;
    request.check_operation(&["events"])?;
    checked(request.scope().is_none_or(|s| s==wid),FORBIDDEN)?;
    let mut tx=app.pool.begin().await?;
    let current=auth::actor(&mut tx,&request).await?;
    checked(uid==current,FORBIDDEN)?;
    let a=auth::access(&mut tx,uid,&wid).await?;
    let events=query("SELECT s.seq,e.operation,e.target FROM veriq_inbox_stream_items s
        JOIN veriq_inbox i ON i.id=s.inbox_id AND i.workspace_id=s.workspace_id AND i.account_id=s.account_id
        JOIN veriq_audit_events e ON i.event_id=e.id
        WHERE s.workspace_id=? AND s.account_id=? AND i.deleted=0 AND s.seq>? ORDER BY s.seq LIMIT \
            50").bind(a.w).bind(uid).bind(cursor).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(events)
    }).await;
    drop(ctx);
    let Ok(events)=result else{break};
    for row in events{
    cursor=row.get("seq");
    yield Ok::<_,std::convert::Infallible>(Event::default().id(format!("{prefix}{cursor}")).data(json!({
        "operation": row.get::<String,_>("operation"),
        "target": row.get::<String,_>("target")
    }).to_string()));
    }
    tokio::select! { _=app.shutdown.wait()=>break, _=tokio::time::sleep(Duration::from_secs(1))=>{} }
    }
    stream_lifetime.finish();
    };
    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response())
}
