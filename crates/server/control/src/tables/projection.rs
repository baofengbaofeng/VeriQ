//! Materialize only the declared search projection for each kind. The caller
//! supplies editable values, never a database expression or an index column.
use super::*;
use std::collections::BTreeSet;
const MAX_ROWS: usize = 500_000;
const MAX_BYTES: usize = 64 * 1024 * 1024;
pub(super) const LARGE: Fault = Fault(413, "BODY_TOO_LARGE");
#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Entry {
    pub id: String,
    pub value: Value,
}
pub(super) struct Projection {
    pub parts: Vec<(i64, String)>,
    pub bytes: i64,
    pub steps: i64,
}
fn text(v: &Value) -> Result<&str> {
    v.as_str().ok_or(INVALID)
}
fn strings(v: &Value) -> Result<Vec<&str>> {
    v.as_array().ok_or(INVALID)?.iter().map(text).collect()
}
fn search(kind: &str, v: &Value) -> Result<String> {
    let terms = match kind {
        "FORM_ROWS" => {
            let map = v.as_object().ok_or(INVALID)?;
            checked(
                map.keys()
                    .all(|k| matches!(k.as_str(), "id" | "index" | "type" | "terms" | "exact"))
                    && (v["exact"].is_null() || v["exact"].is_boolean())
                    && (v["type"].is_null() || v["type"].is_string()),
                INVALID,
            )?;
            strings(&v["terms"])?
        }
        "DATASET_FIELDS" => {
            checked(v.as_array().is_some_and(|a| a.len() == 2), INVALID)?;
            vec![text(&v[0])?, text(&v[1]["type"])?]
        }
        "DATASET_ROWS" => {
            checked(v["index"].is_u64(), INVALID)?;
            if let Some(values) = v["row"]["values"].as_object() {
                for key in values.keys() {
                    veriq_assets::public_field(key)?;
                }
            }
            vec![text(&v["row"]["key"])?]
        }
        "IMPORT_MAPPING" => vec![text(&v["header"])?, text(&v["field"])?, text(&v["type"])?],
        "MESSAGE_TABLE" => v["cells"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .map(|c| text(&c["text"]))
            .collect::<Result<Vec<_>>>()?,
        "V1_UNDECLARED_FIELDS" => vec![text(&v["name"])?],
        "EDITOR_CHOICES" => vec![text(&v[2])?],
        _ => return Err(INVALID),
    };
    let search = terms.join("\n").to_lowercase();
    checked(search.len() <= 16_777_215, LARGE)?;
    Ok(search)
}
fn single(rows: &[Entry], id: &str) -> Result<()> {
    checked(
        rows.len() == 1 && rows[0].id == id && rows[0].value.is_object(),
        INVALID,
    )
}
fn names(rows: &[Entry]) -> Result<Vec<Entry>> {
    single(rows, "source")?;
    let v = &rows[0].value;
    checked(v.as_object().is_some_and(|o| o.len() == 2), INVALID)?;
    let read = |field: &str| -> Result<Vec<&str>> {
        let list = strings(&v[field])?;
        checked(
            list.len() <= MAX_ROWS && list.iter().collect::<BTreeSet<_>>().len() == list.len(),
            INVALID,
        )?;
        Ok(list)
    };
    let known = read("declared")?.into_iter().collect::<BTreeSet<_>>();
    Ok(read("keys")?
        .into_iter()
        .filter(|s| !known.contains(s))
        .map(|name| Entry {
            id: hex::encode(digest(name)),
            value: json!({"name":name}),
        })
        .collect())
}
fn choices(rows: &[Entry]) -> Result<(Vec<Entry>, i64)> {
    single(rows, "editor")?;
    let obj = rows[0].value.as_object().ok_or(INVALID)?;
    let mut seen = BTreeSet::new();
    let mut output = vec![];
    let mut cost = 0;
    let mut add = |key: &str, index: i64, label: &str| -> Result<()> {
        if label.is_empty() {
            return Ok(());
        }
        let scope = if matches!(key, "checkpoints" | "page") {
            -1
        } else {
            index
        };
        let hash = digest(veriq_crypto::canonical_json(json!([key, scope, label])));
        if seen.insert(hash.clone()) {
            cost += key.len() + label.len() * 2 + 96;
            checked(output.len() < MAX_ROWS && cost <= MAX_BYTES, LARGE)?;
            output.push(Entry {
                id: hex::encode(hash),
                value: json!([key, index, label]),
            });
        }
        Ok(())
    };
    if let Some(parameters) = obj.get("parameters") {
        checked(obj.len() == 1, INVALID)?;
        for name in parameters.as_object().ok_or(INVALID)?.keys() {
            add("parameters", -1, name)?;
        }
        return Ok((output, 0));
    }
    checked(obj.len() == 3, INVALID)?;
    for (key, prefix) in [("fields", "data"), ("variables", "vars")] {
        for name in obj
            .get(key)
            .and_then(Value::as_object)
            .ok_or(INVALID)?
            .keys()
        {
            add("bindings", -1, &format!("{{{{{prefix}.{name}}}}}"))?;
        }
    }
    let steps = obj.get("steps").and_then(Value::as_array).ok_or(INVALID)?;
    checked(steps.len() <= MAX_ROWS, LARGE)?;
    for (i, step) in steps.iter().enumerate() {
        checked(step.is_object(), INVALID)?;
        let index = i as i64;
        if let Some(id) = step["id"].as_str() {
            add("checkpoints", index, id)?;
        }
        if let Some(list) = step.get("observers") {
            for observer in list.as_array().ok_or(INVALID)? {
                checked(observer.is_object(), INVALID)?;
                if observer["kind"] == "newPage" {
                    if let Some(label) = observer["pageKey"].as_str() {
                        add("page", index, label)?;
                    }
                } else if observer.get("kind").is_none()
                    && let Some(id) = observer["id"].as_str().filter(|s| !s.is_empty())
                {
                    add("network", index, id)?;
                    add("requests", index, &format!("request:{id}"))?;
                    add("responses", index, &format!("response:{id}"))?;
                }
            }
        }
    }
    Ok((output, steps.len() as i64))
}
pub(super) fn prepare(kind: &str, mut rows: Vec<Entry>) -> Result<Projection> {
    checked(rows.len() <= MAX_ROWS, INVALID)?;
    let raw = serde_json::to_vec(&rows).map_err(|_| INVALID)?.len();
    checked(raw <= MAX_BYTES, LARGE)?;
    for row in &rows {
        checked(veriq_assets::portable(&row.value, 0), INVALID)?;
    }
    let mut steps = 0;
    match kind {
        "V1_UNDECLARED_FIELDS" => rows = names(&rows)?,
        "EDITOR_CHOICES" => (rows, steps) = choices(&rows)?,
        "IMPORT_MAPPING" => rows.sort_by_key(|row| row.value["_known"] == true),
        "DATASET_ROWS" | "DATASET_FIELDS" | "MESSAGE_TABLE" | "FORM_ROWS" => {}
        _ => return Err(INVALID),
    }
    let mut seen = BTreeSet::new();
    let mut parts = vec![];
    let mut bytes = 0;
    let mut block = vec![b'['];
    let mut first = 0;
    for (pos, entry) in rows.into_iter().enumerate() {
        let id = entry.id;
        checked(
            !id.is_empty()
                && !id.contains('\0')
                && id.chars().count() <= 160
                && seen.insert(id.clone()),
            INVALID,
        )?;
        let term = search(kind, &entry.value)?;
        if block.len() > 1 {
            block.push(b',');
        }
        serde_json::to_writer(&mut block, &(id, entry.value, term)).map_err(|_| INVALID)?;
        checked(block.len() < 48 * 1024 * 1024, LARGE)?;
        if block.len() >= 512 * 1024 || pos - first >= 1023 {
            block.push(b']');
            bytes += block.len();
            parts.push((first as i64, String::from_utf8(block).map_err(|_| INVALID)?));
            first = pos + 1;
            block = vec![b'['];
        }
    }
    if block.len() > 1 {
        block.push(b']');
        bytes += block.len();
        parts.push((first as i64, String::from_utf8(block).map_err(|_| INVALID)?));
    }
    checked(bytes <= 2 * MAX_BYTES, LARGE)?;
    if matches!(kind, "EDITOR_CHOICES" | "V1_UNDECLARED_FIELDS") {
        checked(bytes <= MAX_BYTES, LARGE)?;
    }
    Ok(Projection {
        bytes: if matches!(kind, "EDITOR_CHOICES" | "V1_UNDECLARED_FIELDS") {
            raw.max(bytes)
        } else {
            raw
        } as i64,
        parts,
        steps,
    })
}
