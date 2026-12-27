//! Execution bindings for published editor cases. The job captures only public
//! pins; the Agent must activate a live lease before requesting a secret.
use super::*;
use auth::Access;
use veriq_assets::execution::MAGIC;

pub(super) async fn register(
    db: &mut Db,
    a: &Access,
    s: &super::snapshot::Snapshot,
    proof: i64,
    version_no: i64,
    bundle: &[u8],
) -> Result<()> {
    let asset = &s.input["assets"][0];
    if !matches!(asset["kind"].as_str(), Some("CASE" | "SUITE")) {
        return Ok(());
    }
    let (script, resource, inventory) = compile_case(a, s, bundle)?;
    let doc = &asset["document"];
    let result = query(
        "INSERT INTO veriq_publications(workspace_id,public_id,compilation_id,revision,title,\
            script,digest,inventory,frozen,resource_key,timeout_ms,engine,created_by,updated_by)
        SELECT workspace_id,candidate_id,compilation_id,?,?,?,?,?,JSON_ARRAY(),?,120000,?,?,? FROM \
            veriq_draft_validations WHERE workspace_id=? AND id=?",
    )
    .bind(version_no)
    .bind(doc["title"].as_str().unwrap_or(&s.name))
    .bind(&script)
    .bind(digest(&script))
    .bind(inventory)
    .bind(resource)
    .bind(editor_engine())
    .bind(a.uid)
    .bind(a.uid)
    .bind(a.w)
    .bind(proof)
    .execute(db)
    .await?;
    checked(result.rows_affected() == 1, CONFLICT)
}

pub(super) fn compile_case(
    a: &Access,
    s: &snapshot::Snapshot,
    bundle: &[u8],
) -> Result<(String, Option<String>, Value)> {
    let asset = &s.input["assets"][0];
    let compiled: Value = serde_json::from_slice(bundle).map_err(|_| INVALID)?;
    checked(compiled["sourceHash"] == s.input["sourceHash"], CONFLICT)?;
    let script = if asset["kind"] == "CASE" {
        let plan = &compiled["cases"][0];
        checked(plan["caseVersionId"] == s.candidate, CONFLICT)?;
        format!("{MAGIC}{}", json!({"source":s.input,"plan":plan}))
    } else {
        // A suite is only a parent run target. Workers receive the original
        // immutable CASE publication selected for the concrete job.
        let plans = compiled["cases"].as_array().ok_or(CONFLICT)?;
        checked(
            s.input["entryCaseVersionIds"]
                .as_array()
                .is_some_and(|ids| {
                    !ids.is_empty()
                        && ids
                            .iter()
                            .all(|id| plans.iter().any(|p| p["caseVersionId"] == *id))
                }),
            CONFLICT,
        )?;
        format!(
            "{}{}",
            veriq_assets::execution::SUITE,
            s.input["sourceHash"].as_str().ok_or(CONFLICT)?
        )
    };
    checked(
        script.len() <= 512 * 1024,
        Fault(413, "EXECUTION_SNAPSHOT_LIMIT"),
    )?;
    let inventory = json!({
        "editor": true,
        "engineId": editor_engine(),
        "compiler": compiled["compilerVersion"],
        "sdk": "0.1.0",
        "node": compiled["node"],
        "typescript": compiled["typescript"],
        "sourceHash": s.input["sourceHash"],
        "bundleHash": hex::encode(digest(bundle))
    });
    let doc = &s.input["assets"][0]["document"];
    let resource = if doc["kind"] == "WRITE" {
        Some(format!(
            "case:{}:{}",
            a.w,
            hex::encode(digest(doc["caseKey"].as_str().ok_or(INVALID)?))
        ))
    } else {
        None
    };
    Ok((script, resource, inventory))
}
