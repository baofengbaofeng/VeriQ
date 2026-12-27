//! Original console plan contract. The daily and console APIs share publication,
//! authorization and matrix construction, but only daily plans have a clock.
use super::*;
use auth::Access;
use device_access::eligible;
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Write {
    name: String,
    suite_version_id: Uuid,
    environment_version_id: Uuid,
    browsers: Vec<String>,
    runtime_ids: Vec<Uuid>,
    overlap_policy: String,
    max_case_retries: u8,
    role_keys: Vec<String>,
    variables: serde_json::Map<String, Value>,
    #[serde(default, deserialize_with = "required_when_present")]
    revision: Option<i64>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Filter {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    sort: String,
    archived: Option<bool>,
    suite_resource_id: Option<Uuid>,
    purpose: Option<String>,
    ids: Option<String>,
    overlap_policy: Option<String>,
    revision: Option<i64>,
}
fn policy(v: &str) -> bool {
    matches!(v, "SKIP" | "REJECT" | "QUEUE")
}
fn fields(f: &Filter, matrix: bool) -> Result<(i64, i64, String)> {
    let page = f.page.unwrap_or(1);
    let size = f.size.unwrap_or(20);
    checked(
        (1..=1000000).contains(&page)
            && (1..=100).contains(&size)
            && f.q.len() <= 512
            && f.overlap_policy.as_deref().is_none_or(policy),
        INVALID,
    )?;
    let mut sort = vec![];
    let mut seen = BTreeSet::new();
    if !f.sort.is_empty() {
        for item in f.sort.split(',') {
            let (k, d) = item.split_once(':').ok_or(INVALID)?;
            checked(seen.insert(k) && matches!(d, "asc" | "desc"), INVALID)?;
            let col = match (matrix, k) {
                (false, "archived") => "p.deleted",
                (false, "revision") => "p.revision",
                (false, "createdAt") => "p.created_at",
                (false, "policy") => "cp.overlap_policy",
                (true, "entry") => "entry",
                _ => return Err(INVALID),
            };
            sort.push(format!("{col} {d}"));
        }
    }
    if !matrix {
        sort.push("p.id DESC".to_owned())
    }
    Ok((page, size, sort.join(",")))
}
const FROM:&str=" FROM veriq_execution_plans p JOIN veriq_console_plans cp ON cp.workspace_id=p.workspace_id \
        AND cp.plan_id=p.id
 JOIN veriq_publications v ON v.id=p.publication_id AND v.workspace_id=p.workspace_id WHERE p.workspace_id=? \
        AND cp.deleted=0";
const SELECT: &str = "SELECT p.*,v.public_id AS suite,v.revision AS suite_no,cp.overlap_policy,cp.retries,cp.devices";
fn project(row: &MySqlRow, wid: &str) -> Result<Value> {
    let axes: Value = row.try_get("matrix")?;
    let axes = &axes[0];
    Ok(
        json!({"workspaceId":wid,"id":row.try_get::<&str,_>("public_id")?,"name":row.try_get::<&str,_>("name")?,
        "suiteVersionId":row.try_get::<&str,_>("suite")?,"suiteVersionNo":row.try_get::<i64,_>("suite_no")?,
        "environmentVersionId": axes["environmentVersionId"],
        "browsers": axes["browsers"],
        "roleKeys": axes["roleKeys"],
        "variables": axes["variables"],
        "runtimeIds":row.try_get::<Value,_>("devices")?,"maxCaseRetries":row.try_get::<i32,_>("retries")?,
        "enabled": row.try_get::<bool,_>("enabled")?,
        "archived": row.try_get::<bool,_>("deleted")?,
        "overlapPolicy": row.try_get::<&str,_>("overlap_policy")?,
        "revision":row.try_get::<i64,_>("revision")?}),
    )
}
async fn list(db: &mut Db, r: &Request<'_>, a: &Access, wid: &str) -> Result<Response> {
    let f: Filter = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    checked(f.revision.is_none(), INVALID)?;
    let (page, size, order) = fields(&f, false)?;
    let suite = f.suite_resource_id.map(|id| id.to_string());
    let ids = device_access::selected_ids(f.ids.as_deref(), 50)?;
    let eligibility = match f.purpose.as_deref() {
        None => "1=1",
        Some("TOKEN") => {
            checked(a.workspace && a.execute && !a.archived, FORBIDDEN)?;
            plan_tokens::ELIGIBLE
        }
        _ => return Err(INVALID),
    };
    let scope = format!(
        "{FROM} AND {eligibility} AND (? IS NULL OR FIND_IN_SET(p.public_id,?)) AND LOCATE(?,p.name)>0
         AND (? IS NULL OR p.deleted=?) AND (? IS NULL OR cp.overlap_policy=?)
         AND (? IS NULL OR EXISTS (
            SELECT 1 FROM veriq_resource_versions rv
            JOIN veriq_authoring_resources ar ON ar.workspace_id=rv.workspace_id AND ar.id=rv.resource_id
            WHERE rv.workspace_id=v.workspace_id AND rv.public_id=v.public_id AND rv.deleted=0
              AND ar.kind='SUITE' AND ar.public_id=? AND ar.deleted=0
         ))"
    );
    let bind = |stmt| {
        query(stmt)
            .bind(a.w)
            .bind(&ids)
            .bind(&ids)
            .bind(&f.q)
            .bind(f.archived)
            .bind(f.archived)
            .bind(&f.overlap_policy)
            .bind(&f.overlap_policy)
            .bind(&suite)
            .bind(&suite)
    };
    let count = format!("SELECT COUNT(*) AS n {scope}");
    let rows = format!("{SELECT}{scope} ORDER BY {order} LIMIT ? OFFSET ?");
    let total: i64 = bind(&count).fetch_one(&mut *db).await?.try_get("n")?;
    let items = bind(&rows)
        .bind(size)
        .bind((page - 1) * size)
        .fetch_all(db)
        .await?
        .iter()
        .map(|row| project(row, wid))
        .collect::<Result<Vec<_>>>()?;
    Ok(response(
        json!({"items":items,"page":page,"size":size,"total":total,"totalPages":(total+size-1)/size}),
    ))
}
async fn one(db: &mut Db, w: i64, pid: &str, write: bool) -> Result<MySqlRow> {
    let lock = if write {
        "FOR UPDATE OF p,cp"
    } else {
        "FOR SHARE"
    };
    let sql = format!("{SELECT}{FROM} AND p.public_id=? {lock}");
    Ok(query(&sql).bind(w).bind(pid).fetch_one(db).await?)
}
async fn save(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    pid: Option<&str>,
) -> Result<Response> {
    checked(a.edit && a.execute, FORBIDDEN)?;
    let input: Write = parse(r.body)?;
    let saved = write_plan(db, a, wid, pid, r.rid, input).await?;
    let mut reply = response(saved);
    if pid.is_none() {
        *reply.status_mut() = StatusCode::CREATED;
    }
    Ok(reply)
}
async fn write_plan(
    db: &mut Db,
    a: &Access,
    wid: &str,
    pid: Option<&str>,
    rid: &str,
    input: Write,
) -> Result<Value> {
    checked(a.edit && a.execute, FORBIDDEN)?;
    checked(
        pid.is_some() == input.revision.is_some()
            && policy(&input.overlap_policy)
            && input.max_case_retries <= 1
            && !input.name.trim().is_empty()
            && input.name.chars().count() <= 200
            && (1..=20).contains(&input.runtime_ids.len())
            && input.runtime_ids.iter().collect::<BTreeSet<_>>().len() == input.runtime_ids.len()
            && (1..=32).contains(&input.role_keys.len())
            && input
                .role_keys
                .iter()
                .all(|s| !s.trim().is_empty() && s.chars().count() <= 80),
        INVALID,
    )?;
    let existing = if let Some(key) = pid {
        let row = one(db, a.w, key, true).await?;
        checked(
            !row.try_get::<bool, _>("deleted")? && input.revision == Some(row.try_get("revision")?),
            Fault(409, "PLAN_REVISION_CONFLICT"),
        )?;
        Some(row.try_get::<i64, _>("id")?)
    } else {
        None
    };
    let devices = json!(input.runtime_ids);
    checked(
        eligible(db, a, &devices).await?.len() == input.runtime_ids.len(),
        FORBIDDEN,
    )?;
    let publication:i64=query_scalar("SELECT p.id FROM veriq_publications p JOIN veriq_resource_versions v ON \
            v.public_id=p.public_id AND v.workspace_id=p.workspace_id
        JOIN veriq_authoring_resources ar ON ar.id=v.resource_id AND ar.workspace_id=v.workspace_id
        WHERE p.workspace_id=? AND p.public_id=? AND p.deleted=0 AND ar.kind='SUITE' AND ar.archived=0 AND \
            ar.deleted=0 AND v.deleted=0 FOR SHARE")
        .bind(a.w).bind(input.suite_version_id.to_string()).fetch_optional(&mut *db).await?.ok_or(INVALID)?;
    let matrix = json!([{
        "environmentVersionId": input.environment_version_id,
        "roleKeys": input.role_keys,
        "browsers": input.browsers,
        "variables": input.variables
    }]);
    checked(matrix.to_string().len() <= 131072, INVALID)?;
    let key = pid.map_or_else(id, str::to_owned);
    veriq_assets::execution::prepare(db, a.w, publication, &key, &matrix).await?;
    if let Some(pk) = existing {
        query(
            "UPDATE veriq_execution_plans SET name=?,publication_id=?,matrix=?,revision=revision+1,\
                updated_by=? WHERE id=? AND workspace_id=?",
        )
        .bind(input.name)
        .bind(publication)
        .bind(matrix)
        .bind(a.uid)
        .bind(pk)
        .bind(a.w)
        .execute(&mut *db)
        .await?;
        query("UPDATE veriq_console_plans SET devices=?,overlap_policy=?,retries=?,updated_by=? WHERE \
                workspace_id=? AND plan_id=?")
            .bind(devices)
            .bind(input
                .overlap_policy)
            .bind(input
                .max_case_retries)
            .bind(a
                .uid)
            .bind(a
                .w)
            .bind(pk)
            .execute(&mut *db).await?;
    } else {
        let pk=query("INSERT INTO veriq_execution_plans(public_id,workspace_id,publication_id,name,matrix,\
                sequential,zone_name,wall_time,fold_policy,missed_policy,next_at,created_by,updated_by)
            VALUES(?,?,?,?,?,0,'UTC','00:00:00','FIRST','SKIP',NULL,?,?)")
            .bind(&key)
            .bind(a
                .w)
            .bind(publication)
            .bind(input
                .name)
            .bind(matrix)
            .bind(a
                .uid)
            .bind(a
                .uid)
            .execute(&mut *db).await?
            .last_insert_id() as i64;
        query("INSERT INTO veriq_console_plans(workspace_id,plan_id,devices,overlap_policy,retries,created_by,\
                updated_by) VALUES(?,?,?,?,?,?,?)")
            .bind(a
                .w)
            .bind(pk)
            .bind(devices)
            .bind(input
                .overlap_policy)
            .bind(input
                .max_case_retries)
            .bind(a
                .uid)
            .bind(a
                .uid)
            .execute(&mut *db).await?;
    }
    audit(
        db,
        a.w,
        &a.uid.to_string(),
        if existing.is_some() {
            "plan.update"
        } else {
            "plan.create"
        },
        &key,
        rid,
    )
    .await?;
    project(&one(db, a.w, &key, false).await?, wid)
}
async fn preview(db: &mut Db, r: &Request<'_>, a: &Access, pid: &str) -> Result<Response> {
    checked(a.execute, FORBIDDEN)?;
    let f: Filter = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    let (page, size, order) = fields(&f, true)?;
    checked(
        f.ids.is_none()
            && f.suite_resource_id.is_none()
            && f.purpose.is_none()
            && f.archived.is_none()
            && f.overlap_policy.is_none()
            && f.q.is_empty(),
        INVALID,
    )?;
    let plan = one(db, a.w, pid, false).await?;
    checked(
        !plan.try_get::<bool, _>("deleted")? && f.revision == Some(plan.try_get("revision")?),
        Fault(409, "PLAN_REVISION_CONFLICT"),
    )?;
    let matrix: Value = plan.try_get("matrix")?;
    let devices = eligible(db, a, &plan.try_get("devices")?).await?;
    let mut jobs =
        veriq_assets::execution::prepare(db, a.w, plan.try_get("publication_id")?, pid, &matrix)
            .await?;
    if order == "entry desc" {
        jobs.sort_by_key(|j| {
            std::cmp::Reverse(j.payload()["execution"]["suiteEntryIndex"].as_u64())
        });
    }
    let total = jobs.len() as i64;
    let items:Vec<_>=jobs.iter().skip(((page-1)*size) as usize).take(size as usize).map(|job|{
        let v=&job.payload()["execution"];
        json!({
            "suiteEntryIndex": v["suiteEntryIndex"],
            "caseVersionId": v["caseVersionId"],
            "datasetVersionId": v["datasetVersionId"],
            "rowKey":v["dataRow"]["key"],"roleKey":v["roleKey"],"browser":v["browser"],"compatibleRuntimeIds":devices})
    }).collect();
    Ok(response(
        json!({"planId":pid,"revision":f.revision,"suiteVersionId":plan.try_get::<&str,_>("suite")?,
        "environmentVersionId": matrix[0]["environmentVersionId"],
        "executionLocation": "CONNECTED_LOCAL",
        "engineVersion": editor_engine(),
        "items":items,"page":page,"size":size,"total":total,"totalPages":(total+size-1)/size}),
    ))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Trigger {
    #[serde(default, deserialize_with = "required_when_present")]
    revision: Option<i64>,
    #[serde(default)]
    file_overrides: Vec<Replacement>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Replacement {
    default_id: Uuid,
    version_id: Uuid,
}
impl Trigger {
    fn files(&self) -> Result<std::collections::BTreeMap<Uuid, Uuid>> {
        checked(
            self.revision.is_none_or(|v| v > 0)
                && (self.file_overrides.is_empty() || self.revision.is_some())
                && self.file_overrides.len() <= veriq_assets::execution::files::MAX_FILES,
            INVALID,
        )?;
        let mut files = std::collections::BTreeMap::new();
        for change in &self.file_overrides {
            checked(
                !change.default_id.is_nil()
                    && !change.version_id.is_nil()
                    && files.insert(change.default_id, change.version_id).is_none(),
                INVALID,
            )?;
        }
        Ok(files)
    }
}
pub(super) async fn trigger(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    pid: &str,
    delegation: Option<(i64, i64)>,
) -> Result<Response> {
    checked(a.execute, FORBIDDEN)?;
    let input: Trigger = parse(r.body)?;
    let files = input.files()?;
    checked(
        files.is_empty() || (delegation.is_none() && a.edit),
        FORBIDDEN,
    )?;
    let request = header(r.headers, "idempotency-key").ok_or(INVALID)?;
    checked(
        r.headers.get_all("idempotency-key").iter().count() == 1
            && Uuid::parse_str(request).is_ok_and(|id| !id.is_nil()),
        INVALID,
    )?;
    Ok(response(
        start_plan(db, a, wid, pid, request, delegation, input.revision, &files).await?,
    ))
}

#[allow(clippy::too_many_arguments)]
async fn start_plan(
    db: &mut Db,
    a: &Access,
    wid: &str,
    pid: &str,
    request: &str,
    delegation: Option<(i64, i64)>,
    expected: Option<i64>,
    files: &std::collections::BTreeMap<Uuid, Uuid>,
) -> Result<Value> {
    checked(a.execute, FORBIDDEN)?;
    let params = if files.is_empty() && expected.is_none() {
        json!({})
    } else {
        json!({"revision":expected,"files":files})
    };
    let hash = digest(veriq_crypto::canonical_json(json!([a.uid, pid, params])));
    let plan = one(db, a.w, pid, true).await?;
    checked(
        !plan.try_get::<bool, _>("deleted")? && plan.try_get::<bool, _>("enabled")?,
        CONFLICT,
    )?;
    if let Some(revision) = expected {
        checked(
            plan.try_get::<i64, _>("revision")? == revision,
            Fault(409, "PLAN_REVISION_CONFLICT"),
        )?;
    }
    let receipt = |decision: &str, rid: &str| {
        json!({
            "decision": decision,
            "runId": rid,
            "statusUrl": format!("/api/v1/workspaces/{wid}/runs/{rid}")
        })
    };
    let prior=query("SELECT t.request_hash,t.devices,r.public_id FROM veriq_console_triggers t JOIN veriq_runs \
            r ON r.workspace_id=t.workspace_id AND r.id=t.run_id
        WHERE t.workspace_id=? AND t.request_key=? FOR SHARE").bind(a.w).bind(request).fetch_optional(&mut *db).await?;
    if let Some(row) = prior {
        checked(hash == row.try_get::<Vec<u8>, _>("request_hash")?, CONFLICT)?;
        let devices: Value = row.try_get("devices")?;
        checked(
            eligible(db, a, &devices).await?.len() == devices.as_array().ok_or(CONFLICT)?.len(),
            FORBIDDEN,
        )?;
        return Ok(receipt("REUSED", row.try_get("public_id")?));
    }
    let devices: Value = plan.try_get("devices")?;
    checked(
        eligible(db, a, &devices).await?.len() == devices.as_array().ok_or(CONFLICT)?.len(),
        FORBIDDEN,
    )?;
    let pk: i64 = plan.try_get("id")?;
    let busy=query("SELECT t.id FROM veriq_console_triggers t JOIN veriq_jobs j ON \
            j.workspace_id=t.workspace_id AND j.run_id=t.run_id
        WHERE t.workspace_id=? AND t.plan_id=? AND j.state NOT IN ('CLOSED','SKIPPED') LIMIT 1 FOR SHARE")
        .bind(a.w).bind(pk).fetch_optional(&mut *db).await?.is_some();
    let overlap: &str = plan.try_get("overlap_policy")?;
    checked(!busy || overlap != "REJECT", Fault(409, "PLAN_OVERLAP"))?;
    let skip = busy && overlap == "SKIP";
    let out = veriq_plans::enqueue_by(
        db,
        &plan,
        a.uid,
        delegation.map_or(a.uid, |(_, issuer)| issuer),
        format!("console:{request}"),
        None,
        files,
    )
    .await
    .map_err(|e| Fault(e.status, e.code))?;
    let rid = out["runId"].as_str().ok_or(CONFLICT)?;
    let run: i64 = query_scalar("SELECT id FROM veriq_runs WHERE workspace_id=? AND public_id=?")
        .bind(a.w)
        .bind(rid)
        .fetch_one(&mut *db)
        .await?;
    let decision = if skip { "SKIPPED" } else { "ENQUEUED" };
    if skip {
        query(
            "UPDATE veriq_jobs SET state='SKIPPED' WHERE workspace_id=? AND run_id=? AND state='QUEUED'",
        )
        .bind(a.w)
        .bind(run)
        .execute(&mut *db)
        .await?;
    }
    query("INSERT INTO veriq_console_triggers(workspace_id,plan_id,run_id,request_key,request_hash,decision,\
            devices,retries,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .bind(a
            .w)
        .bind(pk)
        .bind(run)
        .bind(request)
        .bind(hash)
        .bind(decision)
        .bind(devices)
        .bind(plan
            .try_get::<i32,_>("retries")?)
        .bind(a
            .uid)
        .bind(a
            .uid)
        .execute(&mut *db).await?;
    if let Some((authority, _)) = delegation {
        query("INSERT INTO veriq_execution_delegations(workspace_id,run_id,token_id,created_by,updated_by) \
                VALUES(?,?,?,?,?)")
            .bind(a.w).bind(run).bind(authority).bind(a.uid).bind(a.uid).execute(&mut *db).await?;
    }
    Ok(receipt(decision, rid))
}
// The model may propose a new plan, rename an existing revision, or request one
// run. Never take previous values, a decision, or a run identifier from the model.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rename {
    name: String,
    revision: i64,
}

#[derive(Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
enum PlanAction {
    #[serde(rename = "SAVE_PLAN", rename_all = "camelCase")]
    Save {
        #[serde(default, deserialize_with = "required_when_present")]
        plan_id: Option<Uuid>,
        plan: Value,
    },
    #[serde(rename = "TRIGGER_PLAN", rename_all = "camelCase")]
    Trigger { plan_id: Uuid, plan_revision: i64 },
}

fn plan_action(value: &Value) -> Result<PlanAction> {
    let action: PlanAction = serde_json::from_value(value.clone()).map_err(|_| INVALID)?;
    match &action {
        PlanAction::Save {
            plan_id: Some(_),
            plan,
        } => {
            let input: Rename = serde_json::from_value(plan.clone()).map_err(|_| INVALID)?;
            checked(
                input.revision > 0
                    && !input.name.trim().is_empty()
                    && input.name.chars().count() <= 200,
                INVALID,
            )?;
        }
        PlanAction::Save {
            plan_id: None,
            plan,
        } => {
            let input: Write = serde_json::from_value(plan.clone()).map_err(|_| INVALID)?;
            checked(
                input.revision.is_none()
                    && !input.name.trim().is_empty()
                    && input.name.chars().count() <= 200
                    && !input.runtime_ids.is_empty()
                    && !input.role_keys.is_empty()
                    && !input.browsers.is_empty()
                    && policy(&input.overlap_policy)
                    && input.max_case_retries <= 1,
                INVALID,
            )?;
        }
        PlanAction::Trigger { plan_revision, .. } => checked(*plan_revision > 0, INVALID)?,
    }
    Ok(action)
}

pub(crate) fn plan_proposal(value: &Value) -> bool {
    matches!(value["type"].as_str(), Some("SAVE_PLAN" | "TRIGGER_PLAN"))
}

pub(crate) async fn review_action(
    db: &mut Db,
    a: &Access,
    wid: &str,
    value: &mut Value,
) -> Result<()> {
    checked(a.edit && a.execute, FORBIDDEN)?;
    let (pid, rev) = match plan_action(value)? {
        PlanAction::Save {
            plan_id: Some(id),
            plan,
        } => (id, plan["revision"].as_i64().ok_or(INVALID)?),
        PlanAction::Save { plan_id: None, .. } => return Ok(()),
        PlanAction::Trigger {
            plan_id,
            plan_revision,
        } => (plan_id, plan_revision),
    };
    let row = one(db, a.w, &pid.to_string(), false).await?;
    checked(
        !row.try_get::<bool, _>("deleted")? && row.try_get::<i64, _>("revision")? == rev,
        CONFLICT,
    )?;
    if value["type"] == "SAVE_PLAN" {
        let mut current = project(&row, wid)?;
        let body = current.as_object_mut().ok_or(INVALID)?;
        for field in ["id", "workspaceId", "archived", "suiteVersionNo"] {
            body.remove(field);
        }
        value["previousPlan"] = current.clone();
        current["name"] = value["plan"]["name"].clone();
        value["plan"] = current;
    }
    Ok(())
}

pub(crate) async fn apply_action(
    db: &mut Db,
    a: &Access,
    wid: &str,
    rid: &str,
    value: &Value,
) -> Result<Value> {
    // This value comes from the locked, reviewed turn. Updates always carry
    // the full server-expanded plan and the revision that was shown.
    if value["type"] == "SAVE_PLAN" {
        let id = value["planId"].as_str();
        checked(id.is_some() == value.get("previousPlan").is_some(), INVALID)?;
        let input: Write = serde_json::from_value(value["plan"].clone()).map_err(|_| INVALID)?;
        let saved = write_plan(db, a, wid, id, rid, input).await?;
        return Ok(
            json!({"type":"SAVE_PLAN","planId":saved["id"],"planRevision":saved["revision"]}),
        );
    }
    let PlanAction::Trigger {
        plan_id,
        plan_revision,
    } = plan_action(value)?
    else {
        return Err(INVALID);
    };
    let pid = plan_id.to_string();
    let receipt = start_plan(
        db,
        a,
        wid,
        &pid,
        &id(),
        None,
        Some(plan_revision),
        &Default::default(),
    )
    .await?;
    Ok(json!({
        "type": "TRIGGER_PLAN",
        "planId": pid,
        "planRevision": plan_revision,
        "decision": receipt["decision"],
        "runId": receipt["runId"]
    }))
}

pub(super) async fn request_stop(db: &mut Db, w: i64, pk: i64, actor: i64) -> Result<bool> {
    let jobs = query(
        "SELECT id FROM veriq_jobs WHERE workspace_id=? AND run_id=? AND state NOT IN ('CLOSED',\
            'SKIPPED') ORDER BY id FOR UPDATE",
    )
    .bind(w)
    .bind(pk)
    .fetch_all(&mut *db)
    .await?;
    if jobs.is_empty() {
        return Ok(false);
    }
    query("UPDATE veriq_console_triggers SET cancelled=1,updated_by=? WHERE workspace_id=? AND run_id=?")
        .bind(actor)
        .bind(w)
        .bind(pk)
        .execute(&mut *db)
        .await?;
    query(
        "UPDATE veriq_draft_trials SET cancelled=1,updated_by=? WHERE workspace_id=? AND run_id=?",
    )
    .bind(actor)
    .bind(w)
    .bind(pk)
    .execute(&mut *db)
    .await?;
    query("UPDATE veriq_jobs SET state='SKIPPED' WHERE workspace_id=? AND run_id=? AND state IN ('QUEUED',\
            'WAITING')").bind(w).bind(pk).execute(&mut *db).await?;
    query("UPDATE veriq_attempts a JOIN veriq_jobs j ON j.workspace_id=a.workspace_id AND j.id=a.job_id AND \
            j.fence=a.fence SET a.cancel=1 WHERE j.workspace_id=? AND j.run_id=? AND a.phase IN ('CLAIMED',\
            'ACTIVATED','RUNNING')").bind(w).bind(pk).execute(&mut *db).await?;

    Ok(true)
}
pub(super) async fn cancel(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    rid: &str,
) -> Result<Response> {
    checked(a.execute, FORBIDDEN)?;
    let input: Value = parse(r.body)?;
    checked(
        input.as_object().is_some_and(|o| {
            o.is_empty()
                || o.len() == 1
                    && o.get("reason")
                        .and_then(Value::as_str)
                        .is_some_and(|s| s.chars().count() <= 512)
        }),
        INVALID,
    )?;
    let run=query("SELECT r.id AS run_id,COALESCE(t.cancelled,tr.cancelled) AS cancelled,tr.created_by AS trial_author
        FROM veriq_runs r LEFT JOIN veriq_console_triggers t ON r.workspace_id=t.workspace_id AND r.id=t.run_id
        LEFT JOIN veriq_draft_trials tr ON r.workspace_id=tr.workspace_id AND r.id=tr.run_id AND tr.deleted=0
        WHERE r.workspace_id=? AND r.public_id=? AND (t.id IS NOT NULL OR tr.id IS NOT NULL) FOR UPDATE")
        .bind(a.w).bind(rid).fetch_one(&mut *db).await?;
    checked(
        run.try_get::<Option<i64>, _>("trial_author")?
            .is_none_or(|author| a.workspace || author == a.uid),
        FORBIDDEN,
    )?;
    if run.try_get::<i64, _>("cancelled")? == 0 {
        let pk: i64 = run.try_get("run_id")?;
        checked(request_stop(db, a.w, pk, a.uid).await?, CONFLICT)?;
        audit(db, a.w, &a.uid.to_string(), "run.cancel", rid, r.rid).await?;
    }
    Ok(response(json!({"runId":rid,"accepted":true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Archive {
    revision: i64,
}

pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    tail: &[&str],
) -> Result<Response> {
    checked(r.method == "GET" || r.query.is_empty(), INVALID)?;
    match (r.method, tail) {
        ("GET", []) => list(db, r, a, wid).await,
        ("GET", [key]) if r.query.is_empty() => {
            Ok(response(project(&one(db, a.w, key, false).await?, wid)?))
        }
        ("GET", [key, "step-files"]) if r.query.is_empty() => {
            checked(a.execute, FORBIDDEN)?;
            let plan = one(db, a.w, key, false).await?;
            checked(!plan.try_get::<bool, _>("deleted")?, MISSING)?;
            let files =
                veriq_assets::execution::files::defaults(db, a.w, plan.try_get("publication_id")?)
                    .await?;
            Ok(response(
                json!({"revision":plan.try_get::<i64,_>("revision")?,"files":files}),
            ))
        }
        ("GET", [key, "matrix-preview"]) => preview(db, r, a, key).await,
        ("POST", []) => save(db, r, a, wid, None).await,
        ("PUT", [key]) => save(db, r, a, wid, Some(key)).await,
        ("POST", [key, "trigger"]) => trigger(db, r, a, wid, key, None).await,
        ("DELETE", [key]) => {
            checked(a.edit && a.execute, FORBIDDEN)?;
            let cmd: Archive = parse(r.body)?;
            let plan = one(db, a.w, key, true).await?;
            checked(
                plan.try_get::<i64, _>("revision")? == cmd.revision
                    && !plan.try_get::<bool, _>("deleted")?,
                CONFLICT,
            )?;
            query("UPDATE veriq_execution_plans SET deleted=1,enabled=0,revision=revision+1,updated_by=? WHERE \
                    workspace_id=? AND public_id=?")
                .bind(a.uid).bind(a.w).bind(key).execute(&mut *db).await?;
            audit(db, a.w, &a.uid.to_string(), "plan.archive", key, r.rid).await?;
            Ok(response(project(&one(db, a.w, key, false).await?, wid)?))
        }
        _ => Err(MISSING),
    }
}

#[cfg(test)]
mod proposal_tests {
    use super::*;
    #[test]
    fn trigger_files_require_revision_and_unique_matching_slots() {
        let pair = json!({"defaultId":id(),"versionId":id()});
        for bad in [
            json!({"fileOverrides":[pair]}),
            json!({"revision":0,"fileOverrides":[pair]}),
            json!({"revision":1,"fileOverrides":[pair,pair]}),
            json!({"revision":1,"fileOverrides":[{"defaultId":id(),"versionId":Uuid::nil()}]}),
            json!({"revision":1,"fileOverrides":[{"defaultId":id(),"versionId":id(),"path":"other"}]}),
        ] {
            assert!(
                parse::<Trigger>(&serde_json::to_vec(&bad).unwrap())
                    .and_then(|input| input.files())
                    .is_err()
            );
        }
        assert!(parse::<Trigger>(b"{}").unwrap().files().unwrap().is_empty());
    }
    #[test]
    fn model_cannot_forge_plan_receipts_or_unreviewed_edits() {
        let id = id();
        assert!(plan_action(&json!({"type":"TRIGGER_PLAN","planId":id,"planRevision":1})).is_ok());
        for invalid in [
            json!({"type":"TRIGGER_PLAN","planId":id,"planRevision":0}),
            json!({"type":"TRIGGER_PLAN","planId":id,"planRevision":1,"runId":id}),
            json!({"type":"SAVE_PLAN","planId":id,"plan":{"revision":1,"name":"x","runtimeIds":[id]}}),
            json!({"type":"SAVE_PLAN","planId":id,"previousPlan":{},"plan":{"revision":1,"name":"x"}}),
            json!({"type":"SAVE_PLAN","planId":id,"plan":{"revision":1,"name":"  "}}),
        ] {
            assert!(plan_action(&invalid).is_err());
        }
    }
}

#[cfg(test)]
mod tests;
