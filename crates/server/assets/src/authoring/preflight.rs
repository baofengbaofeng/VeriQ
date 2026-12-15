//! Reuse the same field and hierarchy checks for previews and submitted drafts.
use super::*;
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preview {
    dataset: Value,
    columns: Vec<Column>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Column {
    header: String,
    field: String,
    #[serde(rename = "type")]
    kind: String,
}

static FLAT: LazyLock<Option<jsonschema::Validator>> = LazyLock::new(|| schema("DataRowV1"));
static TREE: LazyLock<Option<jsonschema::Validator>> = LazyLock::new(|| schema("TreeDataRowV2"));
type Fields = serde_json::Map<String, Value>;
fn issue(n: usize, key: &str, code: &str) -> Value {
    json!({"row":n,"field":key,"code":code})
}
fn tree_issues(rows: &[Value], index: &BTreeMap<&str, usize>, issues: &mut Vec<Value>) {
    // Avoid recursion and quadratic walks even when the first row is a deep leaf.
    let mut depths = vec![None; rows.len()];
    for start in 0..rows.len() {
        if depths[start].is_some() {
            continue;
        }
        let mut chain = Vec::new();
        let mut current = start;
        let mut depth = loop {
            if let Some(saved) = depths[current] {
                if saved == -1 {
                    issues.push(issue(current + 1, "parentKey", "DATASET_TREE_CYCLE"));
                    break 0;
                }
                break saved;
            }
            depths[current] = Some(-1);
            chain.push(current);
            let Some(parent) = rows[current]["parentKey"].as_str() else {
                chain.pop();
                depths[current] = Some(1);
                break 1;
            };
            let Some(next) = index.get(parent) else {
                issues.push(issue(current + 1, "parentKey", "DATASET_ORPHAN_NODE"));
                break 0;
            };
            current = *next;
        };
        for node in chain.into_iter().rev() {
            if depth > 0 {
                depth += 1;
                if depth > 100 {
                    issues.push(issue(node + 1, "parentKey", "DATASET_TREE_DEPTH_LIMIT"));
                    depth = 0;
                }
            }
            depths[node] = Some(depth);
        }
        if issues.len() >= 100 {
            return;
        }
    }
}
fn mismatch(field: &Value, value: &Value) -> Option<&'static str> {
    if value.is_null() {
        return (field["nullable"] != true).then_some("DATASET_FIELD_NULL_FORBIDDEN");
    }
    let ok = match field["type"].as_str() {
        Some("string") => value.is_string(),
        Some("number") => value.is_number(),
        Some("integer") => value.as_f64().is_some_and(|n| n.fract() == 0.0),
        Some("boolean") => value.is_boolean(),
        Some("object") => value.is_object(),
        Some("array") => value.is_array(),
        _ => false,
    };
    (!ok).then_some("DATASET_FIELD_TYPE_MISMATCH")
}
pub(crate) fn inspect(rows: &[Value], fields: &Fields, tree: bool) -> Result<Vec<Value>> {
    let mut issues = vec![];
    let mut index = BTreeMap::new();
    let schema = if tree { &TREE } else { &FLAT };
    let validator = schema.as_ref().ok_or(bad("SCHEMA_UNAVAILABLE"))?;
    let required: Vec<_> = fields
        .iter()
        .filter(|(_, v)| v["required"] == true)
        .map(|(k, _)| k)
        .collect();
    for (i, row) in rows.iter().enumerate() {
        if issues.len() >= 100 {
            break;
        }
        if !validator.is_valid(row) {
            issues.push(issue(i + 1, "row", "SCHEMA_VIOLATION"));
            continue;
        }
        let name = row["key"].as_str().ok_or(INVALID)?;
        if index.insert(name, i).is_some() {
            issues.push(issue(i + 1, "key", "DATASET_DUPLICATE_ROW_KEY"));
        }
        let values = row["values"].as_object().ok_or(INVALID)?;
        for (name, value) in values {
            if issues.len() >= 100 {
                break;
            }
            let code = match fields.get(name) {
                Some(field) => mismatch(field, value),
                None => Some("DATASET_UNKNOWN_FIELD"),
            };
            if let Some(code) = code {
                issues.push(issue(i + 1, name, code));
            }
        }
        if let Some(missing) = required.iter().find(|key| !values.contains_key(**key)) {
            issues.push(issue(i + 1, missing, "DATASET_REQUIRED_FIELD_MISSING"));
        }
    }
    if tree && issues.is_empty() {
        tree_issues(rows, &index, &mut issues);
    }
    issues.truncate(100);
    Ok(issues)
}
pub fn preflight(raw: &[u8]) -> Result<Value> {
    let Preview {
        mut dataset,
        columns,
    } = serde_json::from_slice(raw).map_err(|_| INVALID)?;
    let invalid = || Ok(json!({"issues":[issue(1,"row","SCHEMA_VIOLATION")]}));
    if dataset["schemaVersion"] != "2.0"
        || dataset["source"]["kind"] != "STATIC"
        || !portable(&dataset, 0)
    {
        return invalid();
    }
    if serde_json::to_vec(&dataset).map_err(|_| INVALID)?.len() + 30 > 10 * 1024 * 1024 {
        return Ok(json!({"issues":[issue(1,"JSON","DATASET_SIZE_LIMIT")]}));
    }
    let Value::Array(rows) = std::mem::replace(&mut dataset["source"]["rows"], json!([])) else {
        return invalid();
    };
    if !SCHEMA
        .as_ref()
        .ok_or(bad("SCHEMA_UNAVAILABLE"))?
        .is_valid(&json!({"kind":"DATASET","document":dataset}))
    {
        return invalid();
    }
    let fields = dataset["fields"].as_object().ok_or(INVALID)?;
    for key in fields.keys() {
        datasets::public_field(key)?;
    }
    let (mut seen, mut names) = (BTreeSet::new(), BTreeSet::new());
    let mut issues = vec![];
    for col in columns {
        readable(&col.header, 4096)?;
        datasets::public_field(&col.field)?;
        if !seen.insert(col.header) || !names.insert(col.field.clone()) {
            issues.push(issue(1, &col.field, "DUPLICATE_COLUMN"));
        } else if fields.get(&col.field).is_none_or(|f| f["type"] != col.kind) {
            issues.push(issue(1, &col.field, "DATASET_UNKNOWN_FIELD"));
        }
        if issues.len() == 100 {
            break;
        }
    }
    if issues.is_empty() {
        issues = inspect(&rows, fields, dataset["shape"] == "TREE")?;
    }
    Ok(json!({"issues":issues}))
}
