//! Machine-readable projection. Never fetch titles, request payloads, logs or
//! evidence bodies. The caller already checked the run's owning principal.
use super::*;
use std::fmt::Write;

struct Item {
    id: Uuid,
    state: String,
    outcome: Option<String>,
    confirmed: bool,
}

fn safe_result(value: &str) -> Result<&str> {
    checked(RESULTS[1..].contains(&value), BUSY)?;
    Ok(value)
}

fn junit(run: Uuid, items: &[Item], outcome: &str, passed: bool) -> Result<Response> {
    // Only UUIDs and enumerated outcomes can be interpolated into XML.
    let mut body = String::new();
    let mut failures = 0usize;
    for item in items {
        write!(body, r#"<testcase name="{}" classname="VeriQ">"#, item.id).unwrap();
        if item.outcome.as_deref() != Some("PASSED") {
            failures += 1;
            let result = safe_result(item.outcome.as_deref().unwrap_or("INCOMPLETE"))?;
            write!(
                body,
                r#"<failure type="{result}" message="Execution did not pass"/>"#
            )
            .unwrap();
        }
        body.push_str("</testcase>");
    }
    if !passed {
        failures += 1;
        let reason = if outcome == "PASSED" {
            "INCOMPLETE"
        } else {
            safe_result(outcome)?
        };
        write!(
            body,
            "<testcase name=\"veriq-run-gate\" classname=\"VeriQ.Gate\"><failure type=\"{reason}\" \
                message=\"Run gate did not pass\"/></testcase>"
        )
        .unwrap();
    }
    let total = items.len() + usize::from(!passed);
    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?><testsuite name=\"VeriQ\" id=\"{run}\" tests=\"{total}\" \
                failures=\"{failures}\">{body}</testsuite>"
    );
    Ok((
        [
            ("content-type", "application/xml; charset=utf-8"),
            (
                "content-disposition",
                "attachment; filename=\"veriq-junit.xml\"",
            ),
            ("cache-control", "private, no-store"),
            ("x-content-type-options", "nosniff"),
        ],
        xml,
    )
        .into_response())
}

pub(crate) async fn ci(
    db: &mut Db,
    r: &Request<'_>,
    w: i64,
    rid: &str,
    format: &str,
) -> Result<Response> {
    checked(r.query.is_empty(), INVALID)?;
    let (pk, header) = header_view(db, w, rid).await?;
    let run = &header["run"];
    let final_state = run["state"] == "FINISHED";
    if format == "junit" && !final_state {
        return Err(Fault(409, "RUN_UNFINISHED"));
    }
    checked(
        header["statistics"]["caseCount"]
            .as_u64()
            .is_some_and(|n| n <= 1000),
        Fault(422, "USE_PAGED_REPORT"),
    )?;
    let rows=query(&format!("SELECT j.public_id,{STATE} AS state,{OUTCOME} AS result,
        CAST(COALESCE(MIN(a.phase='CLOSED' AND a.capacity='RELEASED' AND a.evidence='ACKNOWLEDGED'),0) AS \
            SIGNED) AS confirmed
        {FINAL_ATTEMPTS} WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0
        GROUP BY j.id,t.cancelled ORDER BY j.matrix_index,j.id LIMIT 1001"))
        .bind(w).bind(pk).fetch_all(db).await?;
    checked(header["statistics"]["caseCount"] == rows.len(), CONFLICT)?;
    let items = rows
        .into_iter()
        .map(|row| {
            let state: &str = row.try_get("state")?;
            let outcome = if state == "FINISHED" {
                Some(safe_result(row.try_get("result")?)?.to_owned())
            } else {
                None
            };
            Ok(Item {
                id: Uuid::parse_str(row.try_get("public_id")?).map_err(|_| BUSY)?,
                state: if state == "CANCEL_REQUESTED" {
                    "RUNNING"
                } else {
                    state
                }
                .into(),
                outcome,
                confirmed: row.try_get::<i64, _>("confirmed")? == 1,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let passed = passes(run, &items);
    if format == "junit" {
        return junit(
            Uuid::parse_str(run["id"].as_str().ok_or(BUSY)?).map_err(|_| BUSY)?,
            &items,
            run["outcome"].as_str().ok_or(BUSY)?,
            passed,
        );
    }
    let cases: Vec<_> = items
        .iter()
        .map(|i| json!({"id":i.id,"state":i.state,"outcome":i.outcome}))
        .collect();
    Ok(response(json!({
        "requestId": r.rid,
        "data": {
            "run": run,
            "gatePassed": passed,
            "cases": cases,
            "statistics": header["statistics"]
        }
    })))
}

fn passes(run: &Value, items: &[Item]) -> bool {
    run["state"] == "FINISHED"
        && run["outcome"] == "PASSED"
        && matches!(run["triggerKind"].as_str(), Some("MANUAL" | "HTTP_TRIGGER"))
        && run["source"] != "OFFLINE_IMPORT"
        && !items.is_empty()
        && items
            .iter()
            .all(|i| i.state == "FINISHED" && i.confirmed && i.outcome.as_deref() == Some("PASSED"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn incomplete_evidence_and_non_regression_results_block_the_gate() {
        let mut run = json!({"state":"FINISHED","outcome":"PASSED","triggerKind":"MANUAL","source":"CONNECTED_LOCAL"});
        assert!(!passes(&run, &[]));
        let mut items = [Item {
            id: Uuid::new_v4(),
            state: "FINISHED".into(),
            confirmed: false,
            outcome: Some("PASSED".into()),
        }];
        assert!(!passes(&run, &items));
        items[0].confirmed = true;
        assert!(passes(&run, &items));
        run["source"] = json!("OFFLINE_IMPORT");
        assert!(!passes(&run, &items));
        run["source"] = json!("CONNECTED_LOCAL");
        run["triggerKind"] = json!("DEBUG");
        assert!(!passes(&run, &items));
        run["triggerKind"] = json!("HTTP_TRIGGER");
        for state in [
            "SKIPPED",
            "INCOMPLETE",
            "UNSTABLE",
            "CANCELLED",
            "ERROR",
            "FAILED",
        ] {
            items[0].outcome = Some(state.into());
            assert!(!passes(&run, &items));
        }
        items[0].outcome = Some("<system-out>".into());
        assert!(junit(Uuid::new_v4(), &items, "FAILED", false).is_err());
    }
}
