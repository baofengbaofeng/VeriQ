use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Test {
    request_id: Uuid,
}

pub(super) async fn expire(db: &mut Db, w: i64, p: i64) -> Result<()> {
    // No proof of non-delivery after a crash. Keep the hold and never resend.
    query("UPDATE workspace_generations SET state='FAILED',result=JSON_OBJECT('errorCode','AI_GENERATION_EXPIRED') WHERE workspace_id=? AND provider_id=? AND state='RUNNING' AND deadline<=UTC_TIMESTAMP(6)").bind(w).bind(p).execute(db).await?;
    Ok(())
}

pub(super) fn receipt(row: &MySqlRow, pid: &str) -> Result<Value> {
    let cost: Option<i64> = row.try_get("cost_micros")?;
    let mut dto = json!({"id":row.get::<String,_>("public_id"),"providerId":pid,"requestId":row.get::<String,_>("request_key"),"createdAt":timestamp(row.get("created_at")),
 "status":row.get::<String,_>("state"),"purpose":row.get::<String,_>("purpose"),"reservedUsd":usd(row.get("reserved_micros")),"costState":if cost.is_some(){"ESTIMATED"}else{"UNKNOWN"},
 "pricing":row.try_get::<Value,_>("pricing")?});
    if let Some(value) = cost {
        dto["costUsd"] = json!(usd(value));
    }
    for (key, col) in [
        ("inputTokens", "input_tokens"),
        ("outputTokens", "output_tokens"),
    ] {
        if let Some(v) = row.try_get::<Option<i64>, _>(col)? {
            dto[key] = json!(v);
        }
    }
    if let Some(v) = row.try_get::<Option<Value>, _>("result")? {
        for field in ["errorCode", "output", "diagnostics"] {
            if !v[field].is_null() {
                dto[field] = v[field].clone()
            }
        }
    }
    Ok(dto)
}

fn priced(cfg: &Value, input: i64, output: i64) -> Result<i64> {
    let rate = |k: &str| cfg[k].as_f64().ok_or(BUSY);
    Ok(
        (input as f64 * rate("inputUsdPerMillion")? + output as f64 * rate("outputUsdPerMillion")?)
            .ceil() as i64,
    )
}

fn valid_advice(value: &Value) -> bool {
    value.as_object().is_some_and(|obj| obj.len() == 2)
        && value["basis"]
            .as_str()
            .is_some_and(|s| s.chars().count() <= 4000)
        && value["suggestions"].as_array().is_some_and(|items| {
            items.len() <= 30
                && items
                    .iter()
                    .all(|item| item.as_str().is_some_and(|s| s.chars().count() <= 2000))
        })
}

pub(super) async fn test(r: &Request<'_>, a: &Access, wid: &str, pid: &str) -> Result<Response> {
    checked(a.workspace, FORBIDDEN)?;
    let req: Test = parse(r.body)?;
    let request = req.request_id.to_string();
    let hash = digest(format!("CONNECTION_TEST/{pid}/{request}"));
    let (w, u) = (a.w, a.uid);
    let mut tx = r.app.pool.begin().await?;
    verify(&mut tx, r, a, wid, true).await?;
    // Lock before any snapshot reads so independent APIs contend for the same monthly balance.
    let row=query("SELECT id,settings,enabled,revision,sealed_key FROM workspace_providers WHERE workspace_id=? AND public_id=? AND deleted=0 FOR UPDATE").bind(w).bind(pid).fetch_one(&mut *tx).await?;
    let p: i64 = row.get("id");
    let revision: i64 = row.get("revision");
    let cfg: Value = row.try_get("settings")?;
    expire(&mut tx, w, p).await?;
    if let Some(old)=query("SELECT * FROM workspace_generations WHERE workspace_id=? AND created_by=? AND request_key=? FOR UPDATE").bind(w).bind(u).bind(&request).fetch_optional(&mut *tx).await?{
 checked(old.get::<Vec<u8>,_>("request_hash")==hash,Fault(409,"IDEMPOTENCY_CONFLICT"))?;
 let dto=receipt(&old,pid)?;
 tx.commit().await?;
 return Ok(response(dto))
 }
    checked(
        row.get::<i8, _>("enabled") == 1,
        Fault(409, "AI_PROVIDER_DISABLED"),
    )?;
    let target = transport::approved(wid, &cfg)?;
    let key = veriq_assets::model_key(w, pid, &row.try_get::<Vec<u8>, _>("sealed_key")?)?;
    let output = cfg["maxOutputTokens"].as_i64().ok_or(BUSY)?.min(128);
    let body = json!({"model":cfg["model"],"max_tokens":output,"messages":[{"role":"user","content":r#"Connection test. Return only {"suggestions":[],"basis":"connection test"}."#}]});
    let input = body.to_string().len() as i64 + 1024;
    let reserve = priced(&cfg, input, output)?;
    checked(
        reserve <= micros(&cfg["maxRequestUsd"])?,
        Fault(422, "AI_REQUEST_LIMIT"),
    )?;
    let b = budget(&mut tx, w, p).await?;
    checked(
        b.available(&cfg)? >= reserve,
        Fault(409, "AI_BUDGET_EXCEEDED"),
    )?;
    let lease = target.acquire()?;
    let gid = id();
    let pricing = json!({"inputUsdPerMillion":cfg["inputUsdPerMillion"],"outputUsdPerMillion":cfg["outputUsdPerMillion"],"inputTokenBound":input,"outputTokenBound":output,"providerRevision":revision});
    query("INSERT INTO workspace_generations(workspace_id,public_id,provider_id,provider_revision,request_key,request_hash,purpose,state,budget_month,reserved_micros,deadline,pricing,context_json,created_by,updated_by) VALUES(?,?,?,?,?,?,'CONNECTION_TEST','RUNNING',?,?,UTC_TIMESTAMP(6)+INTERVAL 90 SECOND,?,JSON_OBJECT(),?,?)")
 .bind(w).bind(&gid).bind(p).bind(revision).bind(request).bind(hash).bind(b.month).bind(reserve).bind(pricing).bind(u).bind(u).execute(&mut *tx).await?;
    audit(
        &mut tx,
        w,
        &u.to_string(),
        "ai.request_reserved",
        &gid,
        r.rid,
    )
    .await?;
    tx.commit().await?;

    // The lease holds only HTTP capacity. Even an unresponsive model cannot
    // exhaust SQL connections or block revocation of the original session.
    let reply = lease.invoke(&key, body).await;
    let auth = r.recheck().await;
    let mut tx = r.app.pool.begin().await?;
    let access = if auth.is_ok() {
        verify(&mut tx, r, a, wid, true).await
    } else {
        auth
    };
    let current=query("SELECT id FROM workspace_providers WHERE workspace_id=? AND id=? AND revision=? AND enabled=1 AND deleted=0 FOR UPDATE").bind(w).bind(p).bind(revision).fetch_optional(&mut *tx).await?.is_some();
    let mut state = "FAILED";
    let mut result = json!({"errorCode":"AI_PROVIDER_ERROR"});
    let mut usage = None;
    if let Some(reply) =
        reply.filter(|v| (0..=input).contains(&v.input) && (0..=output).contains(&v.output))
    {
        usage = Some((
            reply.input,
            reply.output,
            priced(&cfg, reply.input, reply.output)?,
        ));
        if access.is_err() || !current {
            result = json!({"errorCode":"AI_OUTPUT_WITHHELD"});
        } else if parse::<Value>(reply.text.as_bytes()).is_ok_and(|v| valid_advice(&v)) {
            // The test result never echoes arbitrary provider strings.
            state = "SUCCEEDED";
            result = json!({});
        } else {
            result = json!({"errorCode":"AI_OUTPUT_INVALID"});
        }
    }
    let updated=query("UPDATE workspace_generations SET state=?,result=?,input_tokens=?,output_tokens=?,cost_micros=? WHERE workspace_id=? AND public_id=? AND created_by=? AND state='RUNNING'")
 .bind(state).bind(result).bind(usage.map(|v|v.0)).bind(usage.map(|v|v.1)).bind(usage.map(|v|v.2)).bind(w).bind(&gid).bind(u).execute(&mut *tx).await?;
    if updated.rows_affected() == 1 {
        audit(
            &mut tx,
            w,
            &u.to_string(),
            "ai.request_settled",
            &gid,
            r.rid,
        )
        .await?;
    }
    let row = query(
        "SELECT * FROM workspace_generations WHERE workspace_id=? AND public_id=? AND created_by=?",
    )
    .bind(w)
    .bind(&gid)
    .bind(u)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    access?;
    checked(current, Fault(409, "AI_PROVIDER_CHANGED"))?;
    Ok(response(receipt(&row, pid)?))
}
