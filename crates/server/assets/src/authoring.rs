//! The same draft schema is consumed by the original React editor and the
//! server. No network, filesystem or client-selected schema resolution.
pub(crate) mod preflight;
use super::*;
pub use preflight::preflight;
use std::{collections::BTreeSet, sync::LazyLock};

static SCHEMA: LazyLock<Option<jsonschema::Validator>> =
    LazyLock::new(|| schema("ResourceDocumentV1"));
static ADAPTER: LazyLock<Option<jsonschema::Validator>> =
    LazyLock::new(|| schema("AuthAdapterConfigV1"));
pub(crate) fn schema(name: &str) -> Option<jsonschema::Validator> {
    // serde_json rejects lone UTF-16 surrogates before validation. Rust regex
    // engines cannot encode that range, so drop just the redundant JS guard.
    let source = include_str!("../../../../packages/contracts/schemas/platform-v1.schema.json")
        .replace(r"(?![\\s\\S]*[\\ud800-\\udfff])", "");
    let mut schema: Value = serde_json::from_str(&source).ok()?;
    schema["$ref"] = json!(format!("#/$defs/{name}"));
    jsonschema::options()
        .should_validate_formats(true)
        .with_pattern_options(jsonschema::PatternOptions::fancy_regex().backtrack_limit(20_000))
        .build(&schema)
        .ok()
}
pub fn validate_adapter(value: &Value) -> Result<()> {
    let schema = ADAPTER.as_ref().ok_or(bad("SCHEMA_UNAVAILABLE"))?;
    if !portable(value, 0) || !schema.is_valid(value) {
        return Err(INVALID);
    }
    Ok(())
}

pub fn portable(value: &Value, depth: usize) -> bool {
    if depth > 64 {
        return false;
    }
    match value {
        Value::Number(n) => n
            .as_f64()
            .is_some_and(|x| x.abs() <= 9_007_199_254_740_991.0),
        Value::Array(v) => v.iter().all(|child| portable(child, depth + 1)),
        Value::Object(v) => v.values().all(|child| portable(child, depth + 1)),
        Value::String(s) => !s.contains('\0'),
        _ => true,
    }
}
fn distinct(items: &Value, name: &str) -> Result<()> {
    let mut ids = BTreeSet::new();
    for item in items.as_array().ok_or(INVALID)? {
        let id = item[name].as_str().ok_or(INVALID)?;
        if id.trim().is_empty() || !ids.insert(id) {
            return Err(INVALID);
        }
    }
    Ok(())
}
fn allowed_origin(origin: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(origin) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.origin().ascii_serialization() != origin
    {
        return false;
    }
    if !origin.contains('*') {
        return true;
    }
    let Some(root) = parsed.host_str().and_then(|h| h.strip_prefix("*.")) else {
        return false;
    };
    root.contains('.')
        && !root.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && root.split('.').all(|s| {
            (1..=63).contains(&s.len())
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}

fn validate(kind: &str, content: &Value) -> Result<()> {
    let schema = SCHEMA.as_ref().ok_or(bad("SCHEMA_UNAVAILABLE"))?;
    if content["kind"] != kind || !portable(content, 0) || !schema.is_valid(content) {
        return Err(INVALID);
    }
    let doc = &content["document"];
    match kind {
        "CASE" | "FLOW" => {
            distinct(&doc["steps"], "id")?;
            if kind == "CASE" {
                readable(doc["title"].as_str().ok_or(INVALID)?, 200)?;
            }
        }
        "ELEMENT_CATALOG" => distinct(&doc["elements"], "key")?,
        "ENVIRONMENT" => {
            distinct(&doc["roles"], "roleKey")?;
            if !doc["allowedOrigins"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .all(|s| s.as_str().is_some_and(allowed_origin))
            {
                return Err(INVALID);
            }
        }
        "DATASET" => {
            if let Some(fields) = doc["fields"].as_object() {
                for field in fields.keys() {
                    datasets::public_field(field)?;
                }
            }
            let source = &doc["source"];
            if source["kind"] == "HTTP" {
                for header in source["headers"].as_object().into_iter().flatten() {
                    datasets::public_field(header.0)?;
                }
            } else if source["kind"] == "STATIC" {
                let fields = doc["fields"].as_object().ok_or(INVALID)?;
                let rows = source["rows"].as_array().ok_or(INVALID)?;
                if !preflight::inspect(rows, fields, doc["shape"] == "TREE")?.is_empty() {
                    return Err(INVALID);
                }
            }
        }
        _ => {}
    }
    Ok(())
}

/// Hash exactly the JCS projection consumed by @veriq/contracts canonicalBytes.
/// Source signatures use UTF-16 key order and ECMAScript number rendering.
/// Do not change the historical encoding used by unrelated signed protocols.
pub fn editor_hash(value: &Value) -> Vec<u8> {
    use sha2::{Digest, Sha256};
    Sha256::digest(canonical(value)).to_vec()
}
pub(crate) fn canonical(value: &Value) -> Vec<u8> {
    fn feed(d: &mut Vec<u8>, v: &Value) {
        match v {
            Value::Object(obj) => {
                d.extend_from_slice(b"{");
                let mut entries: Vec<_> = obj.iter().collect();
                entries.sort_unstable_by(|(k, _), (l, _)| k.encode_utf16().cmp(l.encode_utf16()));
                for (i, (key, item)) in entries.into_iter().enumerate() {
                    if i > 0 {
                        d.extend_from_slice(b",");
                    }
                    d.extend_from_slice(serde_json::to_string(key).expect("UTF-8 key").as_bytes());
                    d.extend_from_slice(b":");
                    feed(d, item);
                }
                d.extend_from_slice(b"}");
            }
            Value::Array(items) => {
                d.extend_from_slice(b"[");
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        d.extend_from_slice(b",");
                    }
                    feed(d, item);
                }
                d.extend_from_slice(b"]");
            }
            Value::Number(n) if n.is_f64() => d.extend_from_slice(
                ryu_js::Buffer::new()
                    .format_finite(n.as_f64().expect("finite JSON number"))
                    .as_bytes(),
            ),
            _ => d.extend_from_slice(v.to_string().as_bytes()),
        }
    }
    let mut bytes = vec![];
    feed(&mut bytes, value);
    bytes
}

/// Validate the caller's submitted DTO before holding a transaction. Saturated
/// parsers reject new work instead of building a queue of multi-MiB documents.
pub async fn validate_draft(kind: String, content: Value) -> Result<(Value, Vec<u8>)> {
    static BUDGET: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = BUDGET.try_acquire().map_err(|_| AssetError {
        status: 429,
        code: "VALIDATION_BUSY",
    })?;
    tokio::task::spawn_blocking(move || {
        let _guard = permit;
        validate(&kind, &content)?;
        let sum = editor_hash(&content);
        Ok((content, sum))
    })
    .await
    .map_err(|_| bad("SCHEMA_UNAVAILABLE"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_editor_contract_matches_the_typescript_fixture_inventory() {
        assert!(serde_json::from_str::<Value>(r#""\ud800""#).is_err());
        assert!(serde_json::from_str::<Value>(r#""\udfff""#).is_err());
        assert_eq!(
            serde_json::from_str::<Value>(r#""\ud83d\ude00""#).unwrap(),
            "😀"
        );
        let fixtures: Vec<Value> = serde_json::from_str(include_str!(
            "../../../../packages/contracts/fixtures/compatibility.json"
        ))
        .unwrap();
        let mut validators = std::collections::HashMap::new();
        let mut differences = Vec::new();
        for sample in &fixtures {
            let key = sample["schema"].as_str().unwrap();
            let validator = validators
                .entry(key)
                .or_insert_with(|| schema(key).unwrap_or_else(|| panic!("missing {key}")));
            let value = &sample["value"];
            if (portable(value, 0) && validator.is_valid(value))
                != sample["valid"].as_bool().unwrap()
            {
                differences.push((&sample["name"], key));
            }
        }
        assert!(!validators.is_empty());
        assert!(differences.is_empty(), "{differences:?}");
    }

    #[test]
    fn source_hash_uses_javascript_numbers_and_utf16_keys() {
        use sha2::{Digest, Sha256};
        let value = json!({"":-0.0,"😀":[1e-7,1.0,1e-6],"a":"😀"});
        assert_eq!(
            editor_hash(&value),
            Sha256::digest(r#"{"a":"😀","😀":[1e-7,1,0.000001],"":0}"#).to_vec()
        );
    }
    #[test]
    fn editor_schema_rejects_unknown_actions_duplicate_steps_and_nonportable_values() {
        let mut content = json!({
            "kind": "CASE",
            "document": {
                "schemaVersion": "1.0",
                "caseKey": "orders",
                "title": "Orders",
                "kind": "READ",
                "roleKey": "reader",
                "catalogVersionId": "00000000-0000-4000-8000-000000000000",
                "steps": [{"id":"open","action":"goto","path":"/"}]
            }
        });
        validate("CASE", &content).unwrap();
        assert!(validate("FLOW", &content).is_err());
        let step = content["document"]["steps"][0].clone();
        content["document"]["steps"] = json!([step, step]);
        assert!(validate("CASE", &content).is_err());
        content["document"]["steps"] = json!([{"id":"open","action":"invalid"}]);
        assert!(validate("CASE", &content).is_err());
        assert!(!portable(&json!({"n":9007199254740992i64}), 0));
    }
}
