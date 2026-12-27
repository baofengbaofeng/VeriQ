//! Offline reports only. The signed package id is the local run id. A receipt
//! confirms transport, never a passing regression gate or release authorization.
use crate::{executor, profile, uploads};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sqlx::{Row, SqlitePool};
use std::path::Path;
use uuid::Uuid;
use veriq_desktop_contract::{Operation::*, Query, Read};

fn page(q: &Query, items: Vec<Value>, total: i64) -> Value {
    let size = q.size.unwrap_or(25);
    json!({
        "page": q.page.unwrap_or(1),
        "size": size,
        "total": total,
        "totalPages": (total+size as i64-1)/size as i64,
        "items": items
    })
}
fn offset(q: &Query) -> i64 {
    i64::from(q.page.unwrap_or(1) - 1) * i64::from(q.size.unwrap_or(25))
}
fn blocked() -> Value {
    json!({"passed":false,"reasons":["OFFLINE_IMPORT","REVOCATION_UNKNOWN","RESULT_AUTHENTICITY_UNVERIFIED"]})
}
fn run(workspace: Uuid, id: &str, created: &str, hash: &str, outcome: Option<&str>) -> Value {
    let mut result = json!({"id":id,"workspaceId":workspace,"source":"OFFLINE_IMPORT","triggerKind":"OFFLINE_IMPORT",
        "snapshotHash":hash,"createdAt":created,"state":if outcome.is_some(){"FINISHED"}else{"RUNNING"},
        "gateAtExecution":false,"gateNow":false});
    if let Some(v) = outcome {
        result["outcome"] = json!(v);
    }
    result
}
async fn directory(db: &SqlitePool, workspace: Uuid, history: bool, q: &Query) -> Result<Value> {
    let mut order = vec![];
    for (key, desc) in q
        .order(if history { HistoryPage } else { RunPage })
        .context("invalid order")?
    {
        let column = match key {
            "createdAt" => "started",
            "state" => "state",
            "uploadState" => "upload",
            "outcome" => "outcome",
            "source" => continue,
            _ => anyhow::bail!("unsupported sort"),
        };
        order.push(format!("{column} {}", if desc { "DESC" } else { "ASC" }));
    }
    order.push("started DESC,package DESC".into());
    let order = order.join(",");
    let sql=format!("WITH local AS (
        SELECT o.package,j.started,o.digest,j.phase,j.released,
        CASE WHEN j.phase='QUARANTINED' AND ? THEN 'QUARANTINED' WHEN o.report IS NULL THEN 'RUNNING' ELSE \
            'FINISHED' END AS state,
        CASE WHEN o.receipt IS NULL THEN 'PENDING' ELSE 'COMPLETE' END AS upload,
        json_extract(o.report,'$.outcome') AS outcome
        FROM veriq_offline_queue o JOIN veriq_attempt_journal j ON o.attempt=j.attempt WHERE o.deleted=0 AND \
            j.deleted=0),
        matching AS (SELECT * FROM local WHERE
          (?1=0 OR (?2 IS NULL OR state=?2) AND (?3 IS NULL OR upload=?3))
          AND (?4 IS NULL OR instr(','||?4||',',','||state||',')>0)
          AND (?5 IS NULL OR instr(','||?5||',',','||outcome||',')>0)
          AND (?6 IS NULL OR instr(','||?6||',',',OFFLINE_IMPORT,')>0)
          AND (?7 IS NULL OR julianday(started)>=julianday(?7))
          AND (?8 IS NULL OR julianday(started)<=julianday(?8))
          AND instr(lower(package||' '||state||' '||upload||' '||coalesce(outcome,'')||' OFFLINE_IMPORT \
            '||started),lower(?9))>0),
        selected AS (SELECT * FROM matching ORDER BY {order} LIMIT ?10 OFFSET ?11)
        SELECT totals.n,x.* FROM (SELECT count(*) n FROM matching) totals LEFT JOIN selected x ON TRUE ORDER BY \
            {order}");
    let rows = sqlx::query(&sql)
        .bind(history)
        .bind(&q.state)
        .bind(&q.upload_state)
        .bind(&q.states)
        .bind(&q.outcomes)
        .bind(&q.sources)
        .bind(q.from.map(veriq_clock::stamp))
        .bind(q.to.map(veriq_clock::stamp))
        .bind(q.q.as_deref().unwrap_or("").trim())
        .bind(q.size.unwrap_or(25))
        .bind(offset(q))
        .fetch_all(db)
        .await?;
    let total = rows.first().context("no total")?.try_get("n")?;
    let mut items = vec![];
    for row in rows {
        let Some(id) = row.try_get::<Option<&str>, _>("package")? else {
            continue;
        };
        let started = row.try_get::<&str, _>("started")?;
        items.push(if history {
            let state = row.try_get::<&str, _>("state")?;
            let allows_cancel = state == "RUNNING"
                && crate::journal::phase_allows_cancel(
                    row.try_get("phase")?,
                    row.try_get("released")?,
                );
            json!({"id":id,"createdAt":started,"state":state,"phaseAllowsCancel":allows_cancel,
          "uploadState":row.try_get::<&str,_>("upload")?,"uploadError":null})
        } else {
            run(
                workspace,
                id,
                started,
                row.try_get("digest")?,
                row.try_get("outcome")?,
            )
        });
    }
    Ok(page(q, items, total))
}

pub async fn read(db: &SqlitePool, root: &Path, request: Read, device: Uuid) -> Result<Value> {
    let workspace = request.workspace_id;
    let q = request.query.unwrap_or_default();
    match request.operation {
        AuditPage => return Ok(page(&q, vec![], 0)),
        HistoryPage | RunPage => {
            return directory(db, workspace, request.operation == HistoryPage, &q).await;
        }
        _ => {}
    }
    let id = request.run_id.context("missing run")?.to_string();
    let row=sqlx::query("SELECT j.attempt,j.started,j.phase,j.assignment,j.terminal,o.digest,
         strftime('%Y-%m-%dT%H:%M:%SZ',j.updated_at) finished,json_extract(o.report,'$.outcome') outcome
         FROM veriq_offline_queue o JOIN veriq_attempt_journal j ON j.attempt=o.attempt
         WHERE o.package=? AND o.deleted=0 AND j.deleted=0")
         .bind(&id).fetch_one(db).await?;
    let attempt = Uuid::parse_str(row.try_get("attempt")?)?;
    ensure!(
        request.attempt_id.is_none_or(|v| v == attempt),
        "attempt mismatch"
    );
    let started = row.try_get::<&str, _>("started")?;
    let outcome = row.try_get::<Option<&str>, _>("outcome")?;
    let assignment: Value = serde_json::from_str(row.try_get("assignment")?)?;
    let terminal: Value = serde_json::from_str(
        row.try_get::<Option<&str>, _>("terminal")?
            .unwrap_or("null"),
    )?;
    let dir = profile::dir(root, attempt);
    match request.operation {
        ReportHeader => Ok(
            json!({"run":run(workspace,&id,started,row.try_get("digest")?,outcome),
           "finishedCaseCount":u8::from(outcome.is_some()),"gateAtExecution":blocked(),"gateNow":blocked(),
           "statistics":{"caseCount":1,"firstPassCount":u8::from(outcome==Some("PASSED")),"retryPassCount":0,
            "infrastructureErrorCount":u8::from(outcome==Some("ERROR"))}}),
        ),
        ReportDisplay => Ok(json!({"display":null,"metadataStatus":"ABSENT","environment":{}})),
        CasesPage => {
            let state = if outcome.is_some() {
                "FINISHED"
            } else {
                "RUNNING"
            };
            let title = assignment["title"].as_str().context("title")?;
            let publication = assignment["publicationId"].as_str();
            let version = publication.unwrap_or(&id);
            let text = format!(
                "{attempt} {version} {title} {state} {}",
                outcome.unwrap_or("")
            );
            let found = q.case_execution_id.is_none_or(|uuid| uuid == attempt)
                && q.status
                    .as_deref()
                    .is_none_or(|s| s == state || Some(s) == outcome)
                && text
                    .to_lowercase()
                    .contains(&q.q.as_deref().unwrap_or("").trim().to_lowercase());
            if !found || offset(&q) > 0 {
                return Ok(page(&q, vec![], i64::from(found)));
            }
            // Older signed packages had no upstream version. Their only immutable version is the package itself.
            let provenance = json!({"source":"OFFLINE_IMPORT","deviceId":device,"revocationStatus":"UNKNOWN",
                "packageId":id,"publicationId":publication});
            let finished = outcome.map(|_| row.get::<&str, _>("finished"));
            let facts = json!({
                "processStopped": terminal["proof"]["drained"]==true,
                "processStopScope": terminal["proof"]["scope"],
                "outcome": outcome
            });
            let trial = json!({
                "id": attempt,
                "attemptNo": 1,
                "runtimeId": device,
                "phase": row.try_get::<&str,_>("phase")?,
                "outcome": outcome,
                "facts": facts,
                "createdAt": started,
                "activatedAt": null,
                "finishedAt": finished,
                "lastSequence": 0,
                "provenance": provenance,
                "gateAtExecution":blocked(),"gateNow":blocked(),"compensations":[]});
            let item = json!({
                "id": attempt,
                "caseVersionId": version,
                "state": state,
                "outcome": outcome,
                "title": title,
                "provenance": provenance,
                "attempts": [trial]
            });
            Ok(page(&q, vec![item], 1))
        }
        ReportEvents => {
            events(
                &dir,
                attempt,
                started,
                request.after_sequence.context("missing cursor")?,
            )
            .await
        }
        ArtifactPage => {
            if terminal.is_null() {
                return Ok(page(&q, vec![], 0));
            }
            uploads::plan(&terminal)?;
            let mut items = vec![];
            for entry in terminal["artifacts"].as_array().context("artifacts")? {
                let name = entry["name"].as_str().context("name")?;
                let hash = entry["sha256"].as_str().context("digest")?;
                let kind = match name {
                    "screenshot.png" => "SCREENSHOT",
                    "trace.zip" => "TRACE",
                    "video.webm" => "VIDEO",
                    _ => "DOWNLOAD",
                };
                let key = artifact_id(attempt, hash);
                if !format!("{key} {kind} {hash}")
                    .to_lowercase()
                    .contains(&q.q.as_deref().unwrap_or("").trim().to_lowercase())
                {
                    continue;
                }
                let meta = tokio::fs::symlink_metadata(dir.join("evidence").join(name)).await;
                let available = meta.is_ok_and(|m| m.is_file() && entry["size"] == m.len());
                items.push(json!({"id":key,"attemptId":attempt,"sha256":hash,"sizeBytes":entry["size"],"kind":kind,
                  "state":if available{"AVAILABLE"}else{"EXPIRED"},"sensitivity":"CREDENTIAL_RESTRICTED"}));
            }
            for (key, desc) in q
                .order(ArtifactPage)
                .context("invalid sort")?
                .into_iter()
                .rev()
            {
                items.sort_by(|a, b| {
                    let cmp = if key == "sizeBytes" {
                        a[key].as_u64().cmp(&b[key].as_u64())
                    } else {
                        a[key].as_str().cmp(&b[key].as_str())
                    };
                    if desc { cmp.reverse() } else { cmp }
                });
            }
            let total = items.len() as i64;
            Ok(page(
                &q,
                items
                    .into_iter()
                    .skip(offset(&q) as usize)
                    .take(q.size.unwrap_or(25) as usize)
                    .collect(),
                total,
            ))
        }
        _ => unreachable!(),
    }
}
fn artifact_id(attempt: Uuid, hash: &str) -> Uuid {
    use sha2::{Digest, Sha256};
    let bytes = Sha256::digest(format!("offline:{attempt}:{hash}"));
    let mut id = [0; 16];
    id.copy_from_slice(&bytes[..16]);
    uuid::Builder::from_custom_bytes(id).into_uuid()
}

// Raw frames can include worker identity or values. Only typed outcomes and
// ordinals are projected. Older frames have no clock, so identify the fallback.
async fn events(dir: &Path, attempt: Uuid, started: &str, after: u64) -> Result<Value> {
    let file = dir.join("events.jsonl");
    let mut items = vec![];
    let mut total = 0;
    let mut next = after;
    let mut emit = |kind: &str, state: &Value, step: &str, check: usize, ms: Option<u64>| {
        total += 1;
        if total <= after || items.len() >= 100 {
            return;
        }
        let mut payload = json!({"withheld":true,"timestampSource":"ATTEMPT_START"});
        if let Some(
            value @ ("PASSED" | "FAILED" | "WARN" | "ERROR" | "SKIPPED" | "CANCELLED"
            | "INCOMPLETE"),
        ) = state.as_str()
        {
            payload["status"] = json!(value);
        }
        if let Some(ms) = ms {
            payload["durationMs"] = json!(ms);
        }
        let mut event = json!({"schemaVersion":"1.0","attemptId":attempt,"timestamp":started,
            "type":kind,"sequence":total,"payload":payload,"valuesAvailable":false});
        if !step.is_empty() {
            event["stepId"] = json!(step);
        }
        if check > 0 {
            event["assertionId"] = json!(format!("assertion_{check}"));
        }
        items.push(event);
        next = total;
    };
    if file.try_exists()? {
        let bytes = executor::read(&file, 1024 * 1024).await?;
        for (index, line) in bytes.split_inclusive(|b| *b == b'\n').enumerate() {
            if line.last() != Some(&b'\n') {
                break;
            }
            let event: Value = serde_json::from_slice(line)?;
            ensure!(event["seq"] == index + 1, "event gap");
            let kind = event["type"]
                .as_str()
                .filter(|kind| {
                    matches!(
                        *kind,
                        "READY"
                            | "STEP_STARTED"
                            | "STEP_FINISHED"
                            | "ARTIFACT"
                            | "ARTIFACT_MISSING"
                            | "CASE_RESULT"
                            | "COMPLETED"
                            | "ERROR"
                            | "CANCEL_ACK"
                    )
                })
                .unwrap_or("LOG");
            if kind != "CASE_RESULT" {
                emit(kind, &event["outcome"], "", 0, None);
                continue;
            }
            let result = &event["result"];
            emit(kind, &result["businessOutcome"], "", 0, None);
            for (idx, step) in result["steps"]
                .as_array()
                .context("steps")?
                .iter()
                .enumerate()
            {
                let mut emit_step = |id: &str, observed: &Value| -> Result<()> {
                    emit(
                        "STEP_FINISHED",
                        &observed["status"],
                        id,
                        0,
                        observed["durationMs"].as_u64(),
                    );
                    for (check, value) in observed["assertions"]
                        .as_array()
                        .context("assertions")?
                        .iter()
                        .enumerate()
                    {
                        emit("ASSERTION_RESULT", value, id, check + 1, None);
                    }
                    Ok(())
                };
                let id = format!("step_{}", idx + 1);
                emit_step(&id, step)?;
                for (i, child) in result["locations"]["steps"][idx]["children"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .enumerate()
                {
                    emit_step(&format!("{id}_{}", i + 1), child)?;
                }
            }
        }
    }
    ensure!(after <= total, "invalid cursor");
    Ok(json!({"items":items,"nextSequence":next,"hasMore":next<total}))
}
