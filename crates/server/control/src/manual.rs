//! Assign and retest frozen manual instructions in the authenticated workspace transaction.
use super::*;
use auth::Access;
use collection::{envelope, order, pagination, selection};
use std::collections::BTreeSet;
use time::Date;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Assign {
    request_id: Uuid,
    #[serde(default, deserialize_with = "required_when_present")]
    assignee_id: Option<Uuid>,
    #[serde(default, deserialize_with = "required_when_present")]
    document_id: Option<Uuid>,
    #[serde(default, deserialize_with = "required_when_present")]
    case_version_id: Option<Uuid>,
    #[serde(default, deserialize_with = "required_when_present")]
    retest_of_id: Option<Uuid>,
    title: String,
    steps: Vec<Instruction>,
}
#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Instruction {
    instruction: String,
    expected: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Step {
    revision: i64,
    outcome: String,
    observation: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Complete {
    revision: i64,
}

async fn assign(db: &mut Db, a: &Access, r: &Request<'_>) -> Result<String> {
    checked(a.edit, FORBIDDEN)?;
    let input: Assign = parse(r.body)?;
    checked(
        !input.request_id.is_nil()
            && [
                input.document_id,
                input.assignee_id,
                input.case_version_id,
                input.retest_of_id,
            ]
            .into_iter()
            .flatten()
            .all(|id| !id.is_nil()),
        INVALID,
    )?;
    let h = digest(veriq_crypto::canonical_json(parse(r.body)?));
    let request = input.request_id.to_string();
    query(
        "INSERT INTO veriq_manual_sources(workspace_id,request_id,input_hash,created_by,updated_by)
        VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id",
    )
    .bind(a.w)
    .bind(&request)
    .bind(&h)
    .bind(a.uid)
    .bind(a.uid)
    .execute(&mut *db)
    .await?;
    let receipt=query("SELECT s.id,s.input_hash,m.public_id FROM veriq_manual_sources s
        LEFT JOIN veriq_manual_tests m ON m.workspace_id=s.workspace_id AND m.id=s.manual_id
        WHERE s.workspace_id=? AND s.created_by=? AND s.request_id=? AND s.deleted=0 FOR UPDATE OF s")
        .bind(a.w).bind(a.uid).bind(request).fetch_one(&mut *db).await?;
    checked(receipt.try_get::<Vec<u8>, _>("input_hash")? == h, CONFLICT)?;
    if let Some(id) = receipt.try_get::<Option<String>, _>("public_id")? {
        return Ok(id);
    }
    let assignee = match input.assignee_id {
        Some(id) => id.to_string(),
        None => {
            checked(a.execute, FORBIDDEN)?;
            query_scalar("SELECT public_id FROM veriq_accounts WHERE id=? AND deleted=0")
                .bind(a.uid)
                .fetch_one(&mut *db)
                .await?
        }
    };
    let document: Option<i64> = match input.document_id {
        Some(id) => Some(
            query_scalar(
                "SELECT id FROM veriq_asset_versions WHERE workspace_id=? AND public_id=? \
                AND kind='REQUIREMENT' AND deleted=0 FOR SHARE",
            )
            .bind(a.w)
            .bind(id.to_string())
            .fetch_one(&mut *db)
            .await?,
        ),
        None => None,
    };
    let version = input.case_version_id.map(|id| id.to_string());
    if let Some(id) = &version {
        query("SELECT p.id FROM veriq_publications p WHERE p.workspace_id=? AND p.public_id=? AND p.deleted=0
            AND NOT EXISTS(SELECT 1 FROM veriq_resource_versions v JOIN veriq_authoring_resources ar ON \
                ar.workspace_id=v.workspace_id AND ar.id=v.resource_id
            WHERE v.workspace_id=p.workspace_id AND v.public_id=p.public_id AND ar.kind<>'CASE') FOR SHARE")
            .bind(a.w).bind(id).fetch_one(&mut *db).await?;
    }
    let parent: Option<i64> = if let Some(id) = input.retest_of_id {
        let row = query(
            "SELECT m.id,m.steps,s.document_id,p.public_id AS version,m.outcome FROM veriq_manual_tests m
            LEFT JOIN veriq_manual_sources s ON s.workspace_id=m.workspace_id AND s.manual_id=m.id
            LEFT JOIN veriq_publications p ON p.workspace_id=m.workspace_id AND p.id=m.publication_id
            WHERE m.workspace_id=? AND m.public_id=? AND m.deleted=0 FOR SHARE",
        )
        .bind(a.w)
        .bind(id.to_string())
        .fetch_one(&mut *db)
        .await?;
        checked(
            matches!(
                row.try_get::<Option<String>, _>("outcome")?.as_deref(),
                Some("FAILED" | "BLOCKED")
            ) && row.try_get::<Option<i64>, _>("document_id")? == document
                && row.try_get::<Option<String>, _>("version")? == version
                && row.try_get::<Value, _>("steps")? == json!(input.steps),
            Fault(409, "RETEST_MISMATCH"),
        )?;
        Some(row.try_get("id")?)
    } else {
        None
    };
    let created = veriq_assets::create_assignment(
        db,
        a.w,
        a.uid,
        json!({
            "title":input.title,"steps":input.steps,"publicationId":version,"assigneeId":assignee
        }),
    )
    .await?;
    let id = created["id"].as_str().ok_or(BUSY)?;
    let saved=query("UPDATE veriq_manual_sources s JOIN veriq_manual_tests m ON m.workspace_id=s.workspace_id \
            AND m.public_id=?
        SET s.manual_id=m.id,s.document_id=?,s.parent_id=? WHERE s.workspace_id=? AND s.id=? AND s.manual_id IS \
            NULL")
        .bind(id).bind(document).bind(parent).bind(a.w).bind(receipt.try_get::<i64,_>("id")?).execute(&mut *db).await?;
    checked(saved.rows_affected() == 1, BUSY)?;
    audit(db, a.w, &a.uid.to_string(), "assign-manual", id, r.rid).await?;
    Ok(id.to_owned())
}

const SOURCE: &str = " FROM veriq_manual_tests m JOIN veriq_accounts u ON u.id=m.assignee_id
    LEFT JOIN veriq_account_profiles profile ON profile.account_id=u.id AND profile.deleted=0
    LEFT JOIN veriq_publications p ON p.id=m.publication_id AND p.workspace_id=m.workspace_id
    LEFT JOIN veriq_manual_sources s ON s.workspace_id=m.workspace_id AND s.manual_id=m.id
    LEFT JOIN veriq_manual_tests parent ON parent.workspace_id=m.workspace_id AND parent.id=s.parent_id
    LEFT JOIN veriq_asset_versions v ON v.workspace_id=m.workspace_id AND v.id=s.document_id";
const STATE: &str = "COALESCE(m.outcome,IF(JSON_LENGTH(m.observations)=0,'PENDING','IN_PROGRESS'))";
const FIELDS:&str="m.public_id,m.title,m.revision,m.created_at,u.public_id AS assignee,\
        COALESCE(profile.display_name,u.email) AS label,
    JSON_LENGTH(m.steps) AS step_count,v.public_id AS document,CONCAT(v.asset_key,' v',v.revision) AS \
        document_label,
    p.public_id AS version,CONCAT(p.title,' v',p.revision) AS version_label,parent.public_id AS parent";

fn project(row: &sqlx::mysql::MySqlRow, full: bool) -> Result<Value> {
    let mut item = json!({"id":row.try_get::<String,_>("public_id")?,"title":row.try_get::<String,_>("title")?,
        "state":row.try_get::<String,_>("state")?,"revision":row.try_get::<i64,_>("revision")?,
        "createdAt":timestamp(row.try_get("created_at")?),"assigneeId":row.try_get::<String,_>("assignee")?,
        "assigneeName":row.try_get::<String,_>("label")?,"stepCount":row.try_get::<i64,_>("step_count")?});
    for (field, column) in [
        ("documentId", "document"),
        ("documentLabel", "document_label"),
        ("caseVersionId", "version"),
        ("caseVersionLabel", "version_label"),
        ("retestOfId", "parent"),
    ] {
        if let Some(value) = row.try_get::<Option<String>, _>(column)? {
            item[field] = json!(value);
        }
    }
    if full {
        let mut steps: Value = row.try_get("steps")?;
        let results: Value = row.try_get("observations")?;
        for (i, step) in steps.as_array_mut().ok_or(BUSY)?.iter_mut().enumerate() {
            step["number"] = json!(i + 1);
            let entry = &results[i.to_string()];
            if let Some(outcome) = entry.get("outcome") {
                step["outcome"] = outcome.clone();
                step["observation"] = entry["observation"].clone();
            }
        }
        item["steps"] = steps;
    }
    Ok(item)
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Filter {
    page: Option<i64>,
    size: Option<i64>,
    sort: String,
    q: String,
    assignee_id: Option<Uuid>,
    assignee_ids: Option<String>,
    state: Option<String>,
    states: Option<String>,
    from: Option<Date>,
    to: Option<Date>,
    #[serde(default, with = "veriq_clock::option")]
    from_at: Option<time::OffsetDateTime>,
    #[serde(default, with = "veriq_clock::option")]
    to_at: Option<time::OffsetDateTime>,
}
async fn list(db: &mut Db, w: i64, raw: &str) -> Result<Value> {
    let f: Filter = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (page, size) = pagination(f.page, f.size, &f.q)?;
    let sort = order(
        &f.sort,
        &[("state", "state"), ("createdAt", "created_at")],
        "id DESC",
    )?;
    checked(
        (f.assignee_id.is_none() || f.assignee_ids.is_none())
            && (f.state.is_none() || f.states.is_none()),
        INVALID,
    )?;
    let (from, to) = collection::date_range(f.from, f.to, f.from_at, f.to_at)?;
    let states = if let Some(state) = f.state {
        checked(!state.contains(',') && !state.is_empty(), INVALID)?;
        state
    } else {
        f.states.unwrap_or_default()
    };
    selection(
        &states,
        &["PENDING", "IN_PROGRESS", "PASSED", "FAILED", "BLOCKED"],
    )?;
    let mut ids = BTreeSet::new();
    if let Some(id) = f.assignee_id {
        checked(!id.is_nil(), INVALID)?;
        ids.insert(id.to_string());
    }
    if let Some(group) = f.assignee_ids {
        for value in group.split(',') {
            let id = Uuid::parse_str(value).map_err(|_| INVALID)?;
            checked(
                !id.is_nil() && ids.len() < 100 && ids.insert(id.to_string()),
                INVALID,
            )?;
        }
    }
    let owners = ids.into_iter().collect::<Vec<_>>().join(",");
    let rows=query(&format!("WITH matches AS (SELECT m.id,m.created_at,{STATE} AS state {SOURCE}
        WHERE m.workspace_id=? AND m.deleted=0 AND (?='' OR FIND_IN_SET(u.public_id,?)>0)
        AND (?='' OR FIND_IN_SET({STATE},?)>0)
        AND (? IS NULL OR m.created_at>=?) AND (? IS NULL OR m.created_at<?)
        AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',m.public_id,m.title,COALESCE(profile.display_name,u.email),\
            u.public_id,
            p.title,p.public_id,v.asset_key,v.public_id,{STATE})))>0),
        selected AS (SELECT id,state,ROW_NUMBER() OVER(ORDER BY {sort}) AS pos FROM matches ORDER BY {sort} \
            LIMIT ? OFFSET ?),
        details AS (SELECT x.pos,x.state,{FIELDS} {SOURCE} JOIN selected x ON x.id=m.id)
        SELECT counts.n,d.* FROM (SELECT COUNT(*) AS n FROM matches) counts LEFT JOIN details d ON TRUE ORDER \
            BY d.pos"))
        .bind(w).bind(&owners).bind(&owners).bind(&states).bind(&states).bind(from).bind(from).bind(to).bind(to)
        .bind(f.q).bind(size).bind((page-1)*size).fetch_all(&mut *db).await?;
    let total = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = vec![];
    for row in rows {
        if row.try_get::<Option<String>, _>("public_id")?.is_some() {
            items.push(project(&row, false)?);
        }
    }
    Ok(envelope(items, page, size, total))
}

pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    tail: &[&str],
) -> Result<Response> {
    if tail.is_empty() && r.method == "GET" {
        return Ok(response(list(db, a.w, r.query).await?));
    }
    checked(r.query.is_empty(), INVALID)?;
    let id = match (r.method, tail) {
        ("GET", [id]) => id.to_string(),
        ("POST", []) => assign(db, a, r).await?,
        ("PUT", [id, "steps", _]) | ("POST", [id, "complete"]) => {
            checked(a.execute, FORBIDDEN)?;
            let (action, payload) = if let [_, _, number] = tail {
                let index = number.parse::<usize>().map_err(|_| INVALID)?;
                checked(
                    (1..=200).contains(&index) && index.to_string() == *number,
                    INVALID,
                )?;
                let step: Step = parse(r.body)?;
                checked(step.revision > 0, INVALID)?;
                (
                    "record-step",
                    json!({
                        "id": id,
                        "index": index-1,
                        "expectedRevision": step.revision,
                        "outcome": step.outcome,
                        "observation": step.observation
                    }),
                )
            } else {
                let done: Complete = parse(r.body)?;
                checked(done.revision > 0, INVALID)?;
                (
                    "complete-manual",
                    json!({"id":id,"expectedRevision":done.revision}),
                )
            };
            veriq_assets::dispatch(db, a.w, a.uid, action, payload).await?;
            audit(db, a.w, &a.uid.to_string(), action, id, r.rid).await?;
            id.to_string()
        }
        _ => return Err(MISSING),
    };
    let row = query(&format!(
        "SELECT {FIELDS},{STATE} AS state,m.steps,m.observations {SOURCE}
        WHERE m.workspace_id=? AND m.public_id=? AND m.deleted=0"
    ))
    .bind(a.w)
    .bind(&id)
    .fetch_one(&mut *db)
    .await?;
    Ok(response(project(&row, true)?))
}
