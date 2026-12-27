//! Upload steps refer to immutable workspace versions. The job keeps the original
//! reference as the lookup key even when an operator substitutes a different version.
use super::*;

pub const PREFIX: &str = "step-files/";
pub const PART: usize = 384 * 1024;
pub const MAX_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_FILES: usize = 10;

fn collect(doc: &Value, ids: &mut BTreeSet<Uuid>) -> Result<()> {
    for step in doc["steps"].as_array().into_iter().flatten() {
        if step["action"] != "upload" {
            continue;
        }
        let values = step["value"].as_array().ok_or(INVALID)?;
        checked(!values.is_empty() && values.len() <= MAX_FILES, INVALID)?;
        for path in values {
            let Some(raw) = path.as_str().ok_or(INVALID)?.strip_prefix(PREFIX) else {
                continue;
            };
            let id = Uuid::parse_str(raw).map_err(|_| INVALID)?;
            checked(!id.is_nil() && id.to_string() == raw, INVALID)?;
            ids.insert(id);
        }
    }
    Ok(())
}

pub async fn metadata(db: &mut Db, w: i64, id: Uuid) -> Result<Value> {
    let row = query(
        "SELECT filename,media_type,size_bytes,digest FROM veriq_step_files WHERE workspace_id=? \
            AND public_id=? AND deleted=0 FOR SHARE",
    )
    .bind(w)
    .bind(id.to_string())
    .fetch_optional(db)
    .await?
    .ok_or(bad("STEP_FILE_UNAVAILABLE"))?;
    Ok(
        json!({"versionId":id,"name":row.get::<String,_>("filename"),"mediaType":row.get::<String,_>("media_type"),
        "sizeBytes":row.get::<i32,_>("size_bytes"),"sha256":hex::encode(row.get::<Vec<u8>,_>("digest"))}),
    )
}

pub async fn validate(db: &mut Db, w: i64, content: &Value) -> Result<()> {
    if !matches!(content["kind"].as_str(), Some("CASE" | "FLOW")) {
        return Ok(());
    }
    let mut ids = BTreeSet::new();
    collect(&content["document"], &mut ids)?;
    checked(ids.len() <= MAX_FILES, INVALID)?;
    for id in ids {
        metadata(db, w, id).await?;
    }
    Ok(())
}

async fn versions(db: &mut Db, w: i64, source: &Value) -> Result<serde_json::Map<String, Value>> {
    let mut ids = BTreeSet::new();
    for asset in source["assets"].as_array().ok_or(INVALID)? {
        if matches!(asset["kind"].as_str(), Some("CASE" | "FLOW")) {
            collect(&asset["document"], &mut ids)?;
        }
    }
    // A suite preview aggregates many independent cases. The worker limit
    // applies to each resolved case, including its referenced flows.
    checked(
        source["assets"][0]["kind"] == "SUITE" || ids.len() <= MAX_FILES,
        INVALID,
    )?;
    let mut files = serde_json::Map::new();
    for id in ids {
        files.insert(format!("{PREFIX}{id}"), metadata(db, w, id).await?);
    }
    Ok(files)
}

pub(super) async fn bind(db: &mut Db, w: i64, source: &Value, context: &mut Value) -> Result<()> {
    let files = versions(db, w, source).await?;
    if !files.is_empty() {
        context["stepFiles"] = Value::Object(files);
    }
    Ok(())
}

pub async fn defaults(db: &mut Db, w: i64, publication: i64) -> Result<Value> {
    let Some(case) = load(db, w, publication).await? else {
        return Ok(json!({}));
    };
    Ok(Value::Object(versions(db, w, &case.source).await?))
}

pub async fn substitute(
    db: &mut Db,
    w: i64,
    jobs: &mut [Job],
    changes: &BTreeMap<Uuid, Uuid>,
) -> Result<()> {
    for (original, replacement) in changes {
        let path = format!("{PREFIX}{original}");
        let file = metadata(db, w, *replacement).await?;
        let mut found = false;
        for job in jobs.iter_mut() {
            if let Some(binding) = &mut job.binding
                && let Some(slot) = binding.context["stepFiles"].get_mut(&path)
            {
                *slot = file.clone();
                checked(binding.context.to_string().len() <= 131072, INVALID)?;
                found = true;
            }
        }
        checked(found, INVALID)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_canonical_versions_in_upload_actions_are_bound() {
        let id = Uuid::new_v4();
        let mut ids = BTreeSet::new();
        let path = format!("{PREFIX}{id}");
        collect(&json!({
            "steps": [{"action":"fill","value":"step-files/bad"},{"action":"upload","value":["legacy.txt",path,path]}]
        }), &mut ids)
            .unwrap();
        assert_eq!(ids, BTreeSet::from([id]));
        for value in [
            "step-files/../other",
            "step-files/00000000-0000-0000-0000-000000000000",
            "step-files/",
        ] {
            assert!(
                collect(
                    &json!({"steps":[{"action":"upload","value":[value]}]}),
                    &mut ids
                )
                .is_err()
            );
        }
    }
}
