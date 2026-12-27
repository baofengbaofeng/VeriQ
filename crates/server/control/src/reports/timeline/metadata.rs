//! Resolve only numeric references against the immutable job snapshot. Neither
//! a current draft nor a user-supplied label is an authority for this mapping.
use super::*;
use veriq_worker_contract::CaseResult;

struct Node<'a> {
    step: &'a Value,
    path: String,
    parent: Option<u16>,
    assertions: Vec<(&'static str, usize, &'a Value)>,
}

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

fn resolve(plan: &Value, result: &CaseResult) -> Option<Vec<Value>> {
    if !result.bounded() {
        return None;
    }
    let mut nodes = vec![];
    index(&mut nodes, &plan["prepare"], "/prepare", None)?;
    index(&mut nodes, &plan["steps"], "/steps", None)?;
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
