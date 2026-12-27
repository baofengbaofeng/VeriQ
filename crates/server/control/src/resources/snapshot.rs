//! Resolve only declared references. User JSON in parameters, fixture bodies,
//! dataset cells, and HTTP payloads must not be interpreted as dependency IDs.
use super::*;
use std::collections::BTreeMap;
pub(super) const VERSION: &str = "0.1.0";
const UNSET: &str = "00000000-0000-4000-8000-000000000000";
type Edges = BTreeMap<String, &'static str>;
pub(crate) fn references(content: &Value, editing: bool) -> Result<Edges> {
    let mut refs = Edges::new();
    let mut add = |v: &Value, k: &'static str| -> Result<()> {
        if v.is_null() {
            return Ok(());
        }
        let id = v.as_str().ok_or(INVALID)?;
        if editing && id == UNSET {
            return Ok(());
        }
        checked(
            id != UNSET
                && refs.insert(id.to_owned(), k).is_none_or(|old| old == k)
                && refs.len() <= 128,
            INVALID,
        )
    };
    let doc = &content["document"];
    let mut steps = vec![];
    let mut assertions = vec![];
    match content["kind"].as_str() {
        Some("CASE" | "FLOW") => {
            add(&doc["catalogVersionId"], "ELEMENT_CATALOG")?;
            add(&doc["fixtureVersionId"], "FIXTURE")?;
            add(&doc["datasetVersionId"], "DATASET")?;
            for (_, v) in doc["datasetBindings"].as_object().into_iter().flatten() {
                add(v, "DATASET")?
            }
            steps.extend([&doc["steps"], &doc["lifecycle"]["prepare"]]);
            for block in doc["lifecycle"]["cleanup"].as_array().into_iter().flatten() {
                steps.push(&block["steps"])
            }
        }
        Some("SUITE") => {
            for case in doc["cases"].as_array().into_iter().flatten() {
                add(&case["versionId"], "CASE")?;
                add(&case["datasetVersionId"], "DATASET")?;
            }
        }
        Some("ASSERTION") => assertions.push(&doc["assertions"]),
        Some("DATASET") => add(&doc["source"]["environmentVersionId"], "ENVIRONMENT")?,
        _ => {}
    }
    for group in steps {
        for step in group.as_array().into_iter().flatten() {
            if step["action"] == "callFlow" {
                add(&step["versionId"], "FLOW")?
            }
            for name in [
                "beforeAssertions",
                "afterAssertions",
                "responseAssertions",
                "assertions",
            ] {
                assertions.push(&step[name]);
            }
        }
    }
    for group in assertions {
        for assertion in group.as_array().into_iter().flatten() {
            if assertion["type"] == "template" {
                add(&assertion["versionId"], "ASSERTION")?
            }
        }
    }
    Ok(refs)
}
pub(super) async fn dependencies(
    db: &mut Db,
    w: i64,
    pk: i64,
    content: &Value,
    editing: bool,
) -> Result<Vec<MySqlRow>> {
    let refs = references(content, editing)?;
    if refs.is_empty() {
        return Ok(vec![]);
    }
    let ids = json!(refs.keys().collect::<Vec<_>>());
    let rows=query("WITH direct AS (
        SELECT v.id FROM veriq_resource_versions v JOIN JSON_TABLE(?, '$[*]' COLUMNS(k VARCHAR(45) CHARACTER \
            SET utf8mb4 COLLATE utf8mb4_0900_as_cs PATH '$')) i
        ON v.public_id=i.k WHERE v.workspace_id=? AND v.deleted=0),
        closure AS (SELECT id FROM direct UNION SELECT e.dependency_id FROM veriq_resource_dependencies e JOIN \
            direct ON e.version_id=direct.id WHERE e.workspace_id=? AND e.deleted=0)
        SELECT v.id,v.public_id,r.id AS resource_id,r.kind,r.public_id AS rid,r.archived,d.id AS draft_id,\
            CAST(JSON_STORAGE_SIZE(d.content) AS UNSIGNED) AS bytes
        FROM closure JOIN veriq_resource_versions v ON closure.id=v.id
        JOIN veriq_authoring_resources r ON r.id=v.resource_id AND r.workspace_id=v.workspace_id
        JOIN veriq_draft_validations q ON q.id=v.validation_id AND q.workspace_id=v.workspace_id
        JOIN veriq_authoring_drafts d ON d.id=q.draft_id AND d.workspace_id=q.workspace_id
        WHERE v.workspace_id=? AND v.deleted=0 AND r.deleted=0 AND d.deleted=0 AND q.deleted=0
        ORDER BY v.public_id LIMIT 129 FOR SHARE").bind(ids).bind(w).bind(w).bind(w).fetch_all(db).await?;
    checked(rows.len() <= 128, INVALID)?;
    let mut found = 0;
    let mut bytes = 0;
    for row in &rows {
        checked(
            row.try_get::<i64, _>("resource_id")? != pk && !row.try_get::<bool, _>("archived")?,
            INVALID,
        )?;
        if let Some(kind) = refs.get(row.try_get::<&str, _>("public_id")?) {
            checked(*kind == row.try_get::<&str, _>("kind")?, INVALID)?;
            found += 1;
        }
        bytes += row.try_get::<u64, _>("bytes")?;
    }
    checked(found == refs.len() && bytes <= 12 * 1024 * 1024, INVALID)?;
    Ok(rows)
}
fn asset(rid: &str, vid: &str, mut content: Value, hash: Vec<u8>) -> Result<Value> {
    checked(veriq_assets::editor_hash(&content) == hash, CONFLICT)?;
    if content["kind"] == "ASSERTION" {
        content["kind"] = json!("ASSERTION_TEMPLATE")
    }
    let sum = veriq_assets::editor_hash(&content);
    content["resourceId"] = json!(rid);
    content["versionId"] = json!(vid);
    content["sha256"] = json!(hex::encode(sum));
    Ok(content)
}
pub(super) struct Snapshot {
    pub pk: i64,
    pub draft: i64,
    pub rev: i64,
    pub candidate: String,
    pub document: String,
    pub hash: Vec<u8>,
    pub input: Value,
    pub edges: Vec<i64>,
    pub name: String,
}
pub(super) async fn load(db: &mut Db, a: &Access, wid: &str, rid: &str) -> Result<Snapshot> {
    let header = locked(db, a, rid).await?;
    checked(!header.try_get::<bool, _>("archived")?, CONFLICT)?;
    let pk = header.try_get("id")?;
    let row = query(
        "SELECT id,revision,content,document_hash FROM veriq_authoring_drafts WHERE workspace_id=? \
            AND resource_id=? AND deleted=0 ORDER BY revision DESC LIMIT 1 FOR SHARE",
    )
    .bind(a.w)
    .bind(pk)
    .fetch_one(&mut *db)
    .await?;
    let draft = row.try_get("id")?;
    let rev = row.try_get("revision")?;
    let hash = row.try_get::<Vec<u8>, _>("document_hash")?;
    let document = hex::encode(&hash);
    let content: Value = row.try_get("content")?;
    let bytes = digest(format!("editor/v1/{wid}/{rid}/{rev}/{document}/{VERSION}"));
    let candidate = uuid::Builder::from_random_bytes(bytes[..16].try_into().unwrap())
        .into_uuid()
        .to_string();
    let dependencies = dependencies(db, a.w, pk, &content, false).await?;
    let mut entries = vec![];
    if content["kind"] == "CASE" {
        entries.push(candidate.clone());
    }
    if content["kind"] == "SUITE" {
        for item in content["document"]["cases"].as_array().ok_or(INVALID)? {
            let key = item["versionId"].as_str().ok_or(INVALID)?.to_owned();
            if !entries.contains(&key) {
                entries.push(key)
            }
        }
    }
    let mut assets = vec![asset(rid, &candidate, content, hash)?];
    let mut edges = vec![];
    if !dependencies.is_empty() {
        let ids: Vec<i64> = dependencies.iter().map(|d| d.get("draft_id")).collect();
        let mut bodies = query(
            "SELECT id,content,document_hash FROM veriq_authoring_drafts WHERE workspace_id=? \
                AND id IN (SELECT pk FROM JSON_TABLE(?,'$[*]' COLUMNS(pk BIGINT PATH '$')) AS \
                selected)",
        )
        .bind(a.w)
        .bind(json!(ids))
        .fetch_all(&mut *db)
        .await?
        .into_iter()
        .map(|r| (r.get::<i64, _>("id"), r))
        .collect::<BTreeMap<_, _>>();
        for v in dependencies {
            let body = bodies
                .remove(&v.get::<i64, _>("draft_id"))
                .ok_or(CONFLICT)?;
            edges.push(v.try_get("id")?);
            assets.push(asset(
                v.try_get("rid")?,
                v.try_get("public_id")?,
                body.try_get("content")?,
                body.try_get("document_hash")?,
            )?);
        }
    }
    let mut adapters = BTreeMap::new();
    for item in &assets {
        if item["kind"] == "DATASET" && item["document"]["source"]["kind"] == "HTTP" {
            veriq_assets::HttpPreview::authorize_publication(
                db,
                a.w,
                wid,
                a.uid,
                &item["document"],
            )
            .await?;
        }
        for adapter in environment_identity::pins(db, a.w, wid, item, false).await? {
            adapters.insert(
                adapter["versionId"].as_str().ok_or(INVALID)?.to_owned(),
                adapter,
            );
        }
    }
    let mut input = source_projection(wid, VERSION, &entries, &assets, adapters);
    let hash = veriq_assets::editor_hash(&input);
    input["sourceHash"] = json!(hex::encode(&hash));
    input["validationTarget"] = json!({"resourceId":rid,"versionId":candidate,"revision":rev});
    Ok(Snapshot {
        pk,
        draft,
        rev,
        candidate,
        document,
        hash,
        input,
        edges,
        name: header.try_get("name")?,
    })
}

// Project only the immutable fields shared with the TypeScript compiler.
// The adapter version keys are ordered lexically, including mixed-case UUIDs.
fn source_projection(
    wid: &str,
    engine: &str,
    entries: &[String],
    assets: &[Value],
    adapters: BTreeMap<String, Value>,
) -> Value {
    let mut input = json!({"schemaVersion":"1.0","workspaceId":wid,"engineVersion":engine,
        "entryCaseVersionIds":entries,"assets":assets});
    if !adapters.is_empty() {
        input["authAdapters"] = json!(adapters.into_values().collect::<Vec<_>>());
    }
    input
}

#[test]
fn compiler_and_publication_share_the_source_hash() {
    let vector: Value = serde_json::from_str(include_str!(
        "../../../../../packages/contracts/fixtures/identity-source.json"
    ))
    .unwrap();
    let s = &vector["snapshot"];
    let adapters = s["authAdapters"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| (v["versionId"].as_str().unwrap().to_owned(), v.clone()))
        .collect();
    let entries: Vec<String> = serde_json::from_value(s["entryCaseVersionIds"].clone()).unwrap();
    let input = source_projection(
        s["workspaceId"].as_str().unwrap(),
        s["engineVersion"].as_str().unwrap(),
        &entries,
        s["assets"].as_array().unwrap(),
        adapters,
    );
    assert_eq!(
        hex::encode(veriq_assets::editor_hash(&input)),
        vector["sha256"]
    );
}
