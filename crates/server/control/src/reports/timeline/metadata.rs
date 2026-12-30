//! Resolve only numeric references against the immutable job snapshot. Neither
//! a current draft nor a user-supplied label is an authority for this mapping.
use super::*;
use veriq_worker_contract::CaseResult;

/// A source node borrowed from the frozen plan. Keep the JSON path, traversal ordinal and report ID
/// separate. The path identifies a declaration while the report ID numbers observations that actually
/// reached the timeline.
struct Node<'a> {
    step: &'a Value,
    path: String,
    parent: Option<u16>,
    assertions: Vec<(&'static str, usize, &'a Value)>,
}

// Traverse each parent before descending into its children. Ordinals count the entire source plan,
// including branches skipped by this execution. The worker can omit unexecuted nodes without
// renumbering the rest.
fn index<'a>(
    out: &mut Vec<Node<'a>>,
    list: &'a Value,
    path: &str,
    parent: Option<u16>,
) -> Option<()> {
    if list.is_null() {
        return Some(());
    }
    for (i, step) in list.as_array()?.iter().enumerate() {
        let mut assertions = vec![];
        // The reference array flattens three assertion stages into a single one-based space per node.
        // Retain the original stage and zero-based array offset so the report can point back to the
        // exact declaration.
        for key in ["before", "responseAssertions", "after"] {
            for (n, check) in step[key].as_array()?.iter().enumerate() {
                assertions.push((key, n, &check["assertion"]));
            }
        }
        let path = format!("{path}/{i}");
        out.push(Node {
            step,
            path: path.clone(),
            parent,
            assertions,
        });
        let id = u16::try_from(out.len()).ok()?;
        index(
            out,
            &step["children"],
            &format!("{path}/children"),
            Some(id),
        )?;
    }
    Some(())
}

// Fail the complete mapping on the first unresolved observation. Returning an apparently valid prefix
// could attach the wrong action or severity to a failure and hide a missing setup step.
fn resolve(plan: &Value, result: &CaseResult) -> Option<Vec<Value>> {
    if !result.bounded() {
        return None;
    }
    let mut nodes = vec![];
    index(&mut nodes, &plan["prepare"], "/prepare", None)?;
    index(&mut nodes, &plan["steps"], "/steps", None)?;
    // All cleanup branches contribute to the ordinal space even though only selected ones execute.
    // Their stable source paths use the outcome names instead of positions in the cleanup array.
    for branch in plan["cleanup"].as_array().into_iter().flatten() {
        let on = branch["on"].as_str()?;
        if !matches!(on, "SUCCESS" | "FAILURE" | "CANCELLED") {
            return None;
        }
        index(
            &mut nodes,
            &branch["steps"],
            &format!("/cleanup/{on}"),
            None,
        )?;
    }
    let mut steps = vec![];
    let mut seen = BTreeMap::new();
    // Validate the ordinal against the plan, then resolve each assertion independently. The structural
    // limits on the wire establish uniqueness and counts, but cannot establish that a node or assertion
    // exists in this particular version.
    let mut add = |node: u16, refs: &[u16], id: String, root: Option<u16>| -> Option<()> {
        let item = nodes.get(usize::from(node.checked_sub(1)?))?;
        if item.parent.is_some() != root.is_some() {
            return None;
        }
        let mut checks = vec![];
        for (i, &reference) in refs.iter().enumerate() {
            let (stage, number, assertion) = item
                .assertions
                .get(usize::from(reference.checked_sub(1)?))?;
            // Only transfer the type, severity and source path. Expected values can contain data
            // bindings or credentials and must stay out of the public metadata even when the assertion
            // passes.
            let key = format!("assertion_{}", i + 1);
            checks.push(json!({"id":key,"sourceId":key,"sourcePath":format!("{}/{stage}/{number}",item.path),
                "type": assertion["type"].as_str()?,
                "severity": assertion["severity"].as_str()?,
                "expectedSource": "REDACTED"
            }));
        }
        let mut step = json!({
            "id": id,
            "sourceId": id,
            "sourcePath": item.path,
            "action": item.step["step"]["action"].as_str()?,
            "order":steps.len()+1,"assertions":checks,"observers":[]});
        if let Some(parent) = item.parent {
            // Require an earlier observation for the declared parent. The ancestor check rejects a
            // child borrowed from another root even if its source ordinal and immediate parent are
            // otherwise valid.
            let (ancestor, parent_id) = seen.get(&parent)?;
            if Some(*ancestor) != root {
                return None;
            }
            step["parentId"] = json!(parent_id);
        }
        seen.insert(node, (root.unwrap_or(node), id));
        steps.push(step);
        Some(())
    };
    // The location-free fallback is unambiguous only for one main action without assertions, setup or
    // cleanup. A single returned observation alone could represent a failed preparation step.
    if let Some(locations) = &result.locations {
        for (i, position) in locations.steps.iter().enumerate() {
            let id = format!("step_{}", i + 1);
            add(position.node, &position.refs, id.clone(), None)?;
            for (j, child) in position.children.iter().enumerate() {
                add(
                    child.node,
                    &child.refs,
                    format!("{id}_{}", j + 1),
                    Some(position.node),
                )?;
            }
        }
    } else if result.single_plain_step()
        && nodes.len() == 1
        && nodes[0].path == "/steps/0"
        && nodes[0].assertions.is_empty()
    {
        add(1, &[], "step_1".into(), None)?;
    } else {
        return None;
    }
    Some(steps)
}

/// Resolve public metadata against the exact case version bound to the job. A debug trial can supply the
/// script only when there is no publication or version binding to override.
/// Return an absent projection for missing provenance or a malformed artifact. Propagate database
/// failures separately so callers can distinguish unavailable storage from a bad mapping.
pub(crate) async fn project(
    db: &mut Db,
    w: i64,
    job: i64,
    result: &CaseResult,
) -> Result<Option<Value>> {
    let row=query("SELECT j.payload,b.context_hash,COALESCE(p.public_id,t.public_id) AS version_id,
        COALESCE(p.title,t.title) AS title,COALESCE(p.script,t.script) AS script,COALESCE(p.digest,t.digest) AS \
            digest,
        w.public_id AS wid FROM veriq_jobs j
        JOIN veriq_execution_bindings b ON b.workspace_id=j.workspace_id AND b.job_id=j.id AND b.deleted=0
        JOIN veriq_workspaces w ON w.id=j.workspace_id AND w.deleted=0
        LEFT JOIN veriq_resource_versions v ON v.workspace_id=j.workspace_id AND v.id=b.case_version AND v.deleted=0
        LEFT JOIN veriq_publications p ON p.workspace_id=j.workspace_id AND p.id=j.publication_id AND \
            p.public_id=v.public_id AND p.deleted=0
        LEFT JOIN veriq_draft_trials t ON t.workspace_id=j.workspace_id AND t.run_id=j.run_id AND t.deleted=0
            AND j.debug=1 AND j.publication_id IS NULL AND b.case_version IS NULL
        WHERE j.workspace_id=? AND j.id=? AND j.deleted=0 AND (p.id IS NOT NULL OR t.id IS NOT NULL)")
        .bind(w).bind(job).fetch_optional(&mut *db).await?;
    let Some(row) = row else { return Ok(None) };
    let script: &str = row.try_get("script")?;
    let context: Value = row.try_get("payload")?;
    let execution = &context["execution"];
    let version: &str = row.try_get("version_id")?;
    let wid: &str = row.try_get("wid")?;
    // Check the script and execution context independently. A valid script from this workspace can
    // still be unrelated to the selected job or pinned version.
    if digest(script) != row.try_get::<Vec<u8>, _>("digest")?
        || veriq_assets::editor_hash(&context) != row.try_get::<Vec<u8>, _>("context_hash")?
        || execution["caseVersionId"] != version
        || execution["workspaceId"] != wid
    {
        return Ok(None);
    }
    let Some(raw) = script.strip_prefix(veriq_assets::execution::MAGIC) else {
        return Ok(None);
    };
    let Ok(artifact) = serde_json::from_str::<Value>(raw) else {
        return Ok(None);
    };
    let plan = &artifact["plan"];
    let source = &artifact["source"];
    // Require a real source hash on the artifact. Two absent JSON members would compare equal and
    // falsely connect an execution to a document with no provenance.
    if plan["caseVersionId"] != version
        || source["workspaceId"] != wid
        || source["validationTarget"]["versionId"] != version
        || source["sourceHash"] != execution["assetSourceHash"]
        || !source["sourceHash"].is_string()
    {
        return Ok(None);
    }
    Ok(resolve(plan, result).map(|steps| {
        json!({"caseVersionId":version,"caseKey":plan["document"]["caseKey"],
        "title":row.get::<&str,_>("title"),"steps":steps})
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_positional_guess_for_failed_setup_or_skipped_main() {
        let node = |action: &str| json!({"step":{"action":action},"before":[],"responseAssertions":[],"after":[]});
        let mut setup = node("goto");
        let mut inner = node("wait");
        inner["before"] = json!([{"assertion":{"type":"requestCount","severity":"BLOCK"}}]);
        inner["after"] =
            json!([{"assertion":{"type":"url","severity":"BLOCK","expected":"private"}}]);
        setup["children"] = json!([inner]);
        let plan = json!({
            "prepare": [setup],
            "steps": [node("click")],
            "cleanup": [{"on":"SUCCESS","steps":[node("click")]},{"on":"FAILURE","steps":[node("goto")]}]
        });
        let mut summary = json!({"businessOutcome":"FAILED","cleanupStatus":"SUCCEEDED","truncated":false,
            "steps": [{"status":"FAILED","durationMs":1,"assertions":[]},
                {"status":"PASSED","durationMs":1,"assertions":[]}]
        });
        let read = |v: &Value| resolve(&plan, &serde_json::from_value(v.clone()).unwrap());
        assert!(read(&summary).is_none());
        summary["locations"] = json!({"v":1,"steps":[{"node":1,"refs":[],"children":[
            {"node":2,"refs":[2,1],"durationMs":1,"status":"FAILED","assertions":["FAILED","PASSED"]}]},
            {"node":5,"refs":[],"children":[]}]});
        let steps = read(&summary).unwrap();
        assert_eq!(steps[0]["action"], "goto");
        assert_eq!(steps[1]["parentId"], "step_1");
        assert_eq!(steps[1]["assertions"][0]["type"], "url");
        assert_eq!(steps[2]["sourcePath"], "/cleanup/FAILURE/0");
        assert!(!json!(steps).to_string().contains("private"));
        summary["locations"]["steps"][1]["node"] = json!(6);
        assert!(read(&summary).is_none());
    }
}
