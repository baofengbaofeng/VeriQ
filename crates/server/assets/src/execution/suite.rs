//! Expand pinned suite members under the run transaction. The order of
//! entries, static rows and roles is part of the published suite.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Axes {
    environment_version_id: Uuid,
    role_keys: Vec<String>,
    browsers: Vec<String>,
    #[serde(default)]
    identities: BTreeMap<String, String>,
    #[serde(default, deserialize_with = "required_when_present")]
    fixture_identity: Option<String>,
    #[serde(default)]
    variables: serde_json::Map<String, Value>,
}

struct Member {
    publication: i64,
    case: Case,
}

async fn members(db: &mut Db, w: i64, suite: &Case) -> Result<BTreeMap<String, Member>> {
    let assets = suite.source["assets"].as_array().ok_or(INVALID)?;
    let mut documents = BTreeMap::new();
    for item in assets.iter().filter(|a| a["kind"] == "CASE") {
        documents.insert(item["versionId"].as_str().ok_or(INVALID)?, item);
    }
    checked(!documents.is_empty() && documents.len() <= 1000, INVALID)?;
    let keys: Vec<_> = documents.keys().copied().collect();
    let rows=query("SELECT p.id AS publication,p.public_id,v.id,q.source_hash,d.document_hash
        FROM veriq_publications p JOIN veriq_resource_versions v ON v.workspace_id=p.workspace_id AND \
            v.public_id=p.public_id
        JOIN veriq_authoring_resources r ON r.id=v.resource_id AND r.workspace_id=v.workspace_id
        JOIN veriq_draft_validations q ON q.id=v.validation_id AND q.workspace_id=v.workspace_id AND \
            q.compilation_id=p.compilation_id
        JOIN veriq_authoring_drafts d ON d.id=q.draft_id AND d.workspace_id=q.workspace_id
        WHERE p.workspace_id=? AND r.kind='CASE' AND p.deleted=0 AND v.deleted=0 AND r.deleted=0 AND \
            r.archived=0 AND q.deleted=0 AND d.deleted=0
        AND p.public_id IN (SELECT vid FROM JSON_TABLE(?,'$[*]' COLUMNS(vid VARCHAR(45) CHARACTER SET utf8mb4 \
            COLLATE utf8mb4_0900_as_cs PATH '$')) AS selected)
        AND UNHEX(SHA2(p.script,256))=p.digest AND JSON_CONTAINS(p.inventory,'true','$.editor') ORDER BY p.id \
            FOR SHARE")
        .bind(w).bind(json!(keys)).fetch_all(&mut *db).await?;
    checked(rows.len() == keys.len(), CONFLICT)?;
    let mut members = BTreeMap::new();
    for row in rows {
        let public: String = row.try_get("public_id")?;
        let doc = documents.get(public.as_str()).ok_or(CONFLICT)?;
        checked(
            doc["sha256"] == hex::encode(row.try_get::<Vec<u8>, _>("document_hash")?),
            CONFLICT,
        )?;
        // Only a member's own flow dependencies may contribute file grants.
        let source = if doc["document"]["steps"]
            .as_array()
            .is_some_and(|steps| steps.iter().any(|s| s["action"] == "callFlow"))
        {
            let case = load(db, w, row.try_get("publication")?)
                .await?
                .ok_or(CONFLICT)?;
            checked(
                case.source["sourceHash"] == hex::encode(row.try_get::<Vec<u8>, _>("source_hash")?),
                CONFLICT,
            )?;
            case.source
        } else {
            json!({"sourceHash":hex::encode(row.try_get::<Vec<u8>,_>("source_hash")?),"assets":[doc]})
        };
        members.insert(
            public.clone(),
            Member {
                publication: row.try_get("publication")?,
                case: Case {
                    version: row.try_get("id")?,
                    source,
                    public,
                    wid: suite.wid.clone(),
                },
            },
        );
    }
    Ok(members)
}

pub(super) async fn expand(
    db: &mut Db,
    w: i64,
    run: &str,
    suite: &Case,
    inputs: &[Value],
) -> Result<Vec<Job>> {
    let members = members(db, w, suite).await?;
    let assets = suite.source["assets"].as_array().ok_or(INVALID)?;
    let variants = assets[0]["document"]["cases"].as_array().ok_or(INVALID)?;
    let datasets: BTreeMap<_, _> = assets
        .iter()
        .filter(|a| a["kind"] == "DATASET")
        .filter_map(|a| Some((a["versionId"].as_str()?, &a["document"])))
        .collect();
    let mut jobs = vec![];
    let mut total_bytes = 0usize;
    for input in inputs {
        let axes: Axes = serde_json::from_value(input.clone()).map_err(|_| INVALID)?;
        checked(
            axes.browsers == ["chromium"]
                && !axes.role_keys.is_empty()
                && axes.role_keys.len() <= 100
                && axes.role_keys.iter().collect::<BTreeSet<_>>().len() == axes.role_keys.len()
                && axes.identities.iter().all(|(role, identity)| {
                    axes.role_keys.contains(role) && !identity.trim().is_empty()
                }),
            INVALID,
        )?;
        let before = jobs.len();
        let mut cache: BTreeMap<(i64, String), Binding> = BTreeMap::new();
        for (ordinal, variant) in variants.iter().enumerate() {
            let member = members
                .get(variant["versionId"].as_str().ok_or(INVALID)?)
                .ok_or(CONFLICT)?;
            let doc = &member.case.source["assets"][0]["document"];
            if variant["browsers"]
                .as_array()
                .is_some_and(|list| !list.iter().any(|b| b == "chromium"))
            {
                continue;
            }
            let roles = variant["roleKeys"]
                .as_array()
                .map_or_else(|| vec![doc["roleKey"].clone()], Clone::clone);
            let roles: Vec<_> = roles
                .iter()
                .filter_map(Value::as_str)
                .filter(|v| axes.role_keys.iter().any(|r| r == v))
                .collect();
            if roles.is_empty() {
                continue;
            }
            let dataset = variant
                .get("datasetVersionId")
                .or_else(|| doc.get("datasetVersionId"));
            let rows = if let Some(vid) = dataset {
                let table = datasets.get(vid.as_str().ok_or(INVALID)?).ok_or(INVALID)?;
                checked(
                    table.get("shape").is_none_or(|shape| shape == "TABLE"),
                    INVALID,
                )?;
                table["rows"]
                    .as_array()
                    .or_else(|| table["source"]["rows"].as_array())
                    .ok_or(INVALID)?
                    .as_slice()
            } else {
                std::slice::from_ref(&Value::Null)
            };
            checked(
                !rows.is_empty() && rows.len().saturating_mul(roles.len()) <= 1000 - jobs.len(),
                INVALID,
            )?;
            for row in rows {
                for role in &roles {
                    let key = (member.publication, (*role).to_owned());
                    let mut binding = match cache.entry(key) {
                        std::collections::btree_map::Entry::Occupied(v) => v.get().clone(),
                        std::collections::btree_map::Entry::Vacant(v) => {
                            let choice = Selection {
                                environment_version_id: axes.environment_version_id,
                                identity: axes.identities.get(*role).cloned().unwrap_or_default(),
                                fixture_identity: doc
                                    .get("fixtureVersionId")
                                    .and(axes.fixture_identity.clone()),
                                variables: Default::default(),
                                row_key: None,
                            };
                            v.insert(member.case.resolve(db, w, run, &choice, Some(role)).await?)
                                .clone()
                        }
                    };
                    let id = Uuid::new_v4().to_string();
                    let execution = &mut binding.context["execution"];
                    member.case.initialize(execution, &id, &axes.variables);
                    execution["suiteEntryIndex"] = json!(ordinal);
                    if let Some(vid) = dataset {
                        checked(row["key"].is_string() && row["values"].is_object(), INVALID)?;
                        execution["datasetVersionId"] = vid.clone();
                        execution["dataRow"] = json!({"key":row["key"],"values":row["values"]});
                    }
                    let size = binding.context.to_string().len();
                    total_bytes += size;
                    checked(size <= 131072 && total_bytes <= 16 * 1024 * 1024, INVALID)?;
                    jobs.push(Job {
                        id,
                        publication: member.publication,
                        data: Value::Null,
                        binding: Some(binding),
                    });
                }
            }
        }
        checked(jobs.len() > before, INVALID)?;
    }
    Ok(jobs)
}
