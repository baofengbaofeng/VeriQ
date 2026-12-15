use super::*;
use auth::Access;
use axum::response::sse::{Event, KeepAlive, Sse};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Publication {
    engine_id: Option<String>,
    title: String,
    source: String,
    timeout_ms: Option<i32>,
    resource_key: Option<String>,
    #[serde(default)]
    dependencies: Vec<Uuid>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Run {
    request_id: Uuid,
    publication_id: Uuid,
    matrix: Vec<serde_json::Map<String, Value>>,
    #[serde(default)]
    debug: bool,
}
pub(super) async fn workspace(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    p: &[&str],
) -> Result<Response> {
    let w = a.w;
    let actor = a.uid.to_string();
    checked(r.method == "GET" || a.edit, FORBIDDEN)?;
    match (r.method, p) {
        ("POST", ["publications"]) => {
            let input: Publication = parse(r.body)?;
            let engine = input.engine_id.as_deref().unwrap_or(ENGINE);
            checked(platform(engine).is_some(), INVALID)?;
            let timeout = input.timeout_ms.unwrap_or(60000);
            checked(
                (1000..=3600000).contains(&timeout)
                    && !input.title.trim().is_empty()
                    && input.title.len() <= 200
                    && !input.source.trim().is_empty()
                    && input.source.len() <= 262144
                    && input.dependencies.len() <= 128
                    && input
                        .resource_key
                        .as_ref()
                        .is_none_or(|k| !k.trim().is_empty() && k.trim() == k && k.len() <= 200),
                INVALID,
            )?;
            let cid = id();
            query("INSERT INTO compilations(workspace_id,public_id,title,source,dependencies,resource_key,timeout_ms,state,engine,created_by) VALUES(?,?,?,?,?,?,?,'QUEUED',?,?)")
 .bind(w).bind(&cid).bind(input.title).bind(input.source).bind(json!(input.dependencies)).bind(input.resource_key).bind(timeout).bind(engine).bind(a.uid).execute(&mut *db).await?;
            audit(db, w, &actor, "compile.submit", &cid, r.rid).await?;
            Ok((StatusCode::ACCEPTED, Json(json!({"compilationId":cid}))).into_response())
        }
        ("GET", ["compilations", cid]) => {
            let row=query("SELECT c.state,c.diagnostics,p.public_id,p.digest,p.inventory FROM compilations c LEFT JOIN publications p ON p.compilation_id=c.id WHERE c.workspace_id=? AND c.public_id=?").bind(w).bind(cid).fetch_one(db).await?;
            Ok(response(
                json!({"state":row.get::<String,_>("state"),"diagnostics":row.get::<Option<String>,_>("diagnostics"),"publicationId":row.get::<Option<String>,_>("public_id"),"sha256":row.get::<Option<Vec<u8>>,_>("digest").map(hex::encode),"inventory":row.get::<Option<Value>,_>("inventory")}),
            ))
        }
        ("POST", ["runs"]) => {
            let input: Run = parse(r.body)?;
            checked(
                !input.matrix.is_empty()
                    && input.matrix.len() <= 100
                    && input
                        .matrix
                        .iter()
                        .all(|v| json!(v).to_string().len() <= 131072),
                INVALID,
            )?;
            let request = input.request_id.to_string();
            let hash = digest(veriq_crypto::canonical_json(parse::<Value>(r.body)?));
            let pub_id:i64=query_scalar("SELECT id FROM publications WHERE workspace_id=? AND public_id=? AND deleted=0 FOR SHARE").bind(w).bind(input.publication_id.to_string()).fetch_one(&mut *db).await?;
            let rid = id();
            query("INSERT INTO runs(workspace_id,public_id,request_key,digest,publication_id,created_by) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id").bind(w).bind(&rid).bind(&request).bind(&hash).bind(pub_id).bind(a.uid).execute(&mut *db).await?;
            let row=query("SELECT id,public_id,digest FROM runs WHERE workspace_id=? AND created_by=? AND request_key=? FOR UPDATE").bind(w).bind(a.uid).bind(&request).fetch_one(&mut *db).await?;
            checked(row.get::<Vec<u8>, _>("digest") == hash, CONFLICT)?;
            let original: String = row.get("public_id");
            if original == rid {
                for (index, data) in input.matrix.into_iter().enumerate() {
                    query("INSERT INTO jobs(workspace_id,public_id,run_id,publication_id,matrix_index,payload,state,debug,created_by) VALUES(?,?,?,?,?,?,'QUEUED',?,?)").bind(w).bind(id()).bind(row.get::<i64,_>("id")).bind(pub_id).bind(index as i32).bind(Value::Object(data)).bind(input.debug).bind(a.uid).execute(&mut *db).await?;
                }
                audit(db, w, &actor, "run.create", &rid, &request).await?;
            }
            Ok(response(json!({"runId":original})))
        }
        ("GET", ["runs", rid]) => {
            let (page, size) = r.page()?;
            let run: i64 = query_scalar("SELECT id FROM runs WHERE workspace_id=? AND public_id=?")
                .bind(w)
                .bind(rid)
                .fetch_one(&mut *db)
                .await?;
            let total:i64=query_scalar("SELECT COUNT(*) FROM jobs j LEFT JOIN attempts a ON a.job_id=j.id WHERE j.run_id=?").bind(run).fetch_one(&mut *db).await?;
            let list=query("SELECT j.public_id AS job,j.state,j.debug,j.matrix_index,a.public_id AS attempt,a.phase,a.capacity,a.outcome,a.evidence,a.fence FROM jobs j LEFT JOIN attempts a ON a.job_id=j.id WHERE j.run_id=? ORDER BY j.matrix_index,a.fence LIMIT ? OFFSET ?").bind(run).bind(size).bind((page-1)*size).fetch_all(db).await?;
            let items:Vec<_>=list.iter().map(|row| json!({"debug":row.get::<bool,_>("debug"),"jobId":row.get::<String,_>("job"),"state":row.get::<String,_>("state"),"matrixIndex":row.get::<i32,_>("matrix_index"),"attemptId":row.get::<Option<String>,_>("attempt"),"fencingToken":row.get::<Option<i64>,_>("fence").map(|x|x.to_string()),"phase":row.get::<Option<String>,_>("phase"),"capacity":row.get::<Option<String>,_>("capacity"),"outcome":row.get::<Option<String>,_>("outcome"),"evidence":row.get::<Option<String>,_>("evidence")})).collect();
            Ok(response(
                json!({"items":items,"page":page,"size":size,"total":total}),
            ))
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
            let row=query("SELECT a.id,a.job_id,a.fence,a.phase,a.capacity,j.fence AS current_fence,j.state FROM jobs j JOIN attempts a ON a.job_id=j.id WHERE a.workspace_id=? AND a.public_id=? FOR UPDATE").bind(w).bind(aid).fetch_one(&mut *db).await?;
            checked(
                row.get::<i64, _>("fence") == row.get::<i64, _>("current_fence")
                    && body.fencing_token == row.get::<i64, _>("fence").to_string(),
                CONFLICT,
            )?;
            let phase: String = row.get("phase");
            if *op == "cancel" {
                checked(
                    matches!(phase.as_str(), "CLAIMED" | "ACTIVATED" | "RUNNING"),
                    CONFLICT,
                )?;
                query("UPDATE attempts SET cancel=1 WHERE id=?")
                    .bind(row.get::<i64, _>("id"))
                    .execute(&mut *db)
                    .await?;
            } else {
                checked(
                    phase == "CLOSED"
                        && row.get::<String, _>("capacity") == "RELEASED"
                        && row.get::<String, _>("state") == "CLOSED",
                    CONFLICT,
                )?;
                query("UPDATE jobs SET state='QUEUED' WHERE id=?")
                    .bind(row.get::<i64, _>("job_id"))
                    .execute(&mut *db)
                    .await?;
            }
            audit(db, w, &actor, op, aid, r.rid).await?;
            Ok(response(json!({"accepted":true})))
        }
        _ => Err(MISSING),
    }
}
pub(super) async fn report(db: &mut Db, uid: i64, aid: &str) -> Result<Response> {
    let row=query("SELECT a.*,j.debug,j.public_id AS job,r.public_id AS run,p.public_id AS publication,c.public_id AS receipt,c.manifest,s.proof FROM attempts a JOIN jobs j ON j.id=a.job_id JOIN runs r ON r.id=j.run_id JOIN publications p ON p.id=j.publication_id JOIN memberships m ON m.workspace_id=a.workspace_id JOIN workspaces w ON w.id=m.workspace_id LEFT JOIN completion_receipts c ON c.attempt_id=a.id LEFT JOIN stop_receipts s ON s.attempt_id=a.id WHERE a.public_id=? AND m.account_id=? AND m.deleted=0 AND w.deleted=0 FOR SHARE").bind(aid).bind(uid).fetch_one(&mut *db).await?;
    let events: Vec<Value> = query_scalar(
        "SELECT payload FROM execution_events WHERE attempt_id=? ORDER BY sequence_no LIMIT 100",
    )
    .bind(row.get::<i64, _>("id"))
    .fetch_all(db)
    .await?;
    Ok(response(
        json!({"attemptId":aid,"debug":row.get::<bool,_>("debug"),"jobId":row.get::<String,_>("job"),"runId":row.get::<String,_>("run"),"publicationId":row.get::<String,_>("publication"),"phase":row.get::<String,_>("phase"),"outcome":row.get::<Option<String>,_>("outcome"),"capacity":row.get::<String,_>("capacity"),"evidence":row.get::<String,_>("evidence"),"manifest":row.get::<Option<Value>,_>("manifest"),"proof":row.get::<Option<Value>,_>("proof"),"receipt":row.get::<Option<String>,_>("receipt"),"events":events,"eventCount":row.get::<i64,_>("sequence_no")}),
    ))
}
pub(super) async fn stream(r: &Request<'_>) -> Result<Response> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct Filter {
        workspace_id: Uuid,
        after: Option<String>,
    }
    let f: Filter = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    let mut cursor: i64 = header(r.headers, "last-event-id")
        .or(f.after.as_deref())
        .unwrap_or("0")
        .parse()
        .map_err(|_| INVALID)?;
    checked(cursor >= 0, INVALID)?;
    let app = r.app.clone();
    let headers = r.headers.clone();
    let wid = f.workspace_id.to_string();
    checked(r.scope().is_none_or(|s| s == wid), FORBIDDEN)?;
    let mut tx = app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    auth::access(&mut tx, uid, &wid).await?;
    tx.commit().await?;
    let stream = async_stream::stream! {
    loop{
    let mut request=Request{employee:None,app:&app,headers:&headers,rid:"stream",query:"",method:"GET",body:&[]};
    let result:Result<Vec<MySqlRow>>=async{
    request.verify_employee().await?;
    let mut tx=app.pool.begin().await?;
    let current=auth::actor(&mut tx,&request).await?;
    checked(uid==current,FORBIDDEN)?;
    let a=auth::access(&mut tx,uid,&wid).await?;
    let events=query("SELECT i.id,e.operation,e.target FROM inbox i JOIN audit_events e ON i.event_id=e.id WHERE i.workspace_id=? AND i.account_id=? AND i.deleted=0 AND i.id>? ORDER BY i.id LIMIT 50").bind(a.w).bind(uid).bind(cursor).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(events)
    }.await;
    let Ok(events)=result else{break};
    for row in events{
    cursor=row.get("id");
    yield Ok::<_,std::convert::Infallible>(Event::default().id(cursor.to_string()).data(json!({"operation":row.get::<String,_>("operation"),"target":row.get::<String,_>("target")}).to_string()));
    }
    tokio::time::sleep(Duration::from_secs(1)).await;
    }
    };
    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response())
}
