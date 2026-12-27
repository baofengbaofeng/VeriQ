//! Local selectors resolve against the original editing order, before search and paging.
use super::*;
use std::{
    collections::{HashMap, HashSet},
    time::Instant,
};

const TTL: Duration = Duration::from_secs(30 * 60);

/// Keeps temporary readers within one authorized editing session. Handles are opaque,
/// expire after inactivity and become unusable when the host discards the session.
#[derive(Default)]
pub(super) struct Tables(HashMap<String, Table>);
struct Table {
    data: Data,
    revision: u64,
    expires: Instant,
}
enum Data {
    Rows(Vec<Value>),
    Columns(String, Vec<Value>),
    Workspace(Value),
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Create {
        kind: String,
        rows: Vec<Value>,
    },
    Replace {
        id: String,
        revision: u64,
        rows: Vec<Value>,
    },
    Source {
        source: Value,
    },
    Choices {
        id: String,
        revision: u64,
        query: Value,
        selector: Option<Selector>,
    },
    Choice {
        id: String,
        revision: u64,
        row_id: String,
        version_id: String,
    },
    Query {
        id: String,
        revision: u64,
        query: Value,
    },
    Close {
        id: String,
    },
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selector {
    field: String,
    phase: Option<String>,
    step_id: Option<String>,
}

impl Tables {
    /// Creates a reader or addresses an existing revision. Reads return only the requested
    /// page or an exact membership confirmation. Closing an expired reader is harmless.
    pub(super) fn run(&mut self, command: Value) -> Result<Value> {
        let action: Action = serde_json::from_value(command).map_err(|_| DENIED)?;
        let now = Instant::now();
        self.0.retain(|_, table| table.expires > now);
        let data = match action {
            Action::Source { source } => Data::source(source)?,
            Action::Create { kind, rows } if kind == "RECORDING_CHOICES" => Data::rows(rows)?,
            Action::Close { id } => {
                self.0.remove(&id);
                return Ok(Value::Null);
            }
            Action::Replace { id, revision, rows } => {
                // Only manually supplied rows can be replaced. Dataset columns and step
                // choices must be derived again from a fresh snapshot when their source changes.
                let entry = self.entry(&id, revision, "STALE_TABLE_QUERY")?;
                if !matches!(entry.data, Data::Rows(_)) {
                    return Err(DENIED);
                }
                entry.data = Data::rows(rows)?;
                entry.revision += 1;
                return Ok(json!({"id":id,"revision":entry.revision}));
            }
            Action::Query {
                id,
                revision,
                query,
            } => {
                let Data::Rows(rows) = &self.entry(&id, revision, "STALE_TABLE_QUERY")?.data else {
                    return Err(DENIED);
                };
                return page(rows.iter().cloned(), &query, revision);
            }
            Action::Choice {
                id,
                revision,
                row_id,
                version_id,
            } => {
                let Data::Columns(version, rows) =
                    &self.entry(&id, revision, "TABLE_QUERY_NOT_FOUND")?.data
                else {
                    return Err(DENIED);
                };
                // Column names can recur in unrelated versions. A match is useful only
                // within the version that supplied the reviewed choices.
                if *version != version_id || !rows.iter().any(|row| row["id"] == row_id) {
                    return Err(DENIED);
                }
                return Ok(json!(true));
            }
            Action::Choices {
                id,
                revision,
                mut query,
                selector,
            } => {
                let data = &self.entry(&id, revision, "TABLE_QUERY_NOT_FOUND")?.data;
                let params = query.as_object_mut().ok_or(DENIED)?;
                let exact = params.remove("exactChoice");
                if let Some(value) = &exact {
                    let id = value.as_str().ok_or(DENIED)?;
                    if id.trim().is_empty() || id.len() > 512 || params.contains_key("q") {
                        return Err(DENIED);
                    }
                }
                // Resolve the current step's scope first. A saved choice can follow hundreds of
                // similarly named options and must never be validated by a partial search result.
                let matches = |row: &Value| exact.as_ref().is_none_or(|id| row["id"] == *id);
                return match data {
                    Data::Columns(_, rows) => page(
                        rows.iter().filter(|row| matches(row)).cloned(),
                        &query,
                        revision,
                    ),
                    Data::Workspace(source) => page(
                        select(source, selector.ok_or(DENIED)?)?
                            .into_iter()
                            .filter(matches),
                        &query,
                        revision,
                    ),
                    _ => Err(DENIED),
                };
            }
            _ => return Err(DENIED),
        };
        if self.0.len() >= 32 {
            return Err(DENIED);
        }
        let id = Uuid::new_v4().to_string();
        self.0.insert(
            id.clone(),
            Table {
                data,
                revision: 1,
                expires: now + TTL,
            },
        );
        Ok(json!({"id":id,"revision":1}))
    }
    fn entry(&mut self, id: &str, revision: u64, missing: &'static str) -> Result<&mut Table> {
        // A caller holding an old revision must not extend the newer reader's lifetime.
        // Distinguish a changed reader from an expired source that needs to be rebuilt.
        let t = self.0.get_mut(id).ok_or(missing)?;
        if t.revision != revision {
            return Err("STALE_TABLE_QUERY");
        }
        t.expires = Instant::now() + TTL;
        Ok(t)
    }
}

const PHASES: [&str; 5] = ["prepare", "steps", "SUCCESS", "FAILURE", "CANCELLED"];

fn fields(doc: &Value) -> Result<&serde_json::Map<String, Value>> {
    match doc["schemaVersion"].as_str() {
        Some("1.0") => doc["columns"].as_object(),
        Some("2.0") => doc["fields"].as_object(),
        _ => None,
    }
    .ok_or(DENIED)
}

impl Data {
    fn rows(mut rows: Vec<Value>) -> Result<Self> {
        // Validate the entire sequence before discarding disabled options. Duplicate
        // identifiers would otherwise become ambiguous when the editor re-enables a row.
        let mut ids = HashSet::new();
        if rows.len() > 1000 {
            return Err(DENIED);
        }
        for row in &rows {
            let id = row["id"].as_str().ok_or(DENIED)?;
            if id.is_empty()
                || id.len() > 160
                || !ids.insert(id)
                || !row["value"].is_object()
                || row["value"]
                    .get("disabled")
                    .is_some_and(|v| !v.is_boolean())
            {
                return Err(DENIED);
            }
        }
        rows.retain(|row| row["value"]["disabled"] != true);
        Ok(Data::Rows(rows))
    }
    fn source(source: Value) -> Result<Self> {
        let keys = source.as_object().ok_or(DENIED)?;
        let doc = &source["document"];
        match source["type"].as_str() {
            Some("columns") => {
                if keys
                    .keys()
                    .any(|k| !matches!(k.as_str(), "type" | "versionId" | "document"))
                {
                    return Err(DENIED);
                }
                let version = source["versionId"]
                    .as_str()
                    .filter(|id| Uuid::parse_str(id).is_ok())
                    .ok_or(DENIED)?;
                let cols = fields(doc)?;
                // Binding a recorded input needs a string value on every static row.
                // Dynamic sources cannot provide that evidence from the local document.
                let values = if doc["schemaVersion"] == "1.0" {
                    &doc["rows"]
                } else if doc["source"]["kind"] == "STATIC" {
                    &doc["source"]["rows"]
                } else {
                    return Ok(Self::Columns(version.into(), vec![]));
                };
                let values = values.as_array().ok_or(DENIED)?;
                let mut rows = Vec::new();
                for (name, field) in cols {
                    if !name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                        || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    {
                        continue;
                    }
                    let text = if doc["schemaVersion"] == "1.0" {
                        field == "string"
                    } else {
                        field["type"] == "string" && field["nullable"] == false
                    };
                    if text
                        && !values.is_empty()
                        && values.iter().all(|row| row["values"][name].is_string())
                    {
                        rows.push(json!({"id":name,"label":name}));
                    }
                }
                Ok(Self::Columns(version.into(), rows))
            }
            Some("workspace") => {
                if keys.keys().any(|k| {
                    !matches!(
                        k.as_str(),
                        "type" | "document" | "variables" | "phases" | "candidates"
                    )
                }) || source.get("variables").is_some_and(|v| !v.is_string())
                    || !source["candidates"].is_array()
                    || PHASES.iter().any(|p| !source["phases"][*p].is_array())
                {
                    return Err(DENIED);
                }
                if source.get("document").is_some() {
                    fields(doc)?;
                }
                Ok(Self::Workspace(source))
            }
            _ => Err(DENIED),
        }
    }
}

fn locators(list: &Value) -> Result<Vec<Value>> {
    // A locator keeps its original candidate index even when search hides earlier entries.
    // Show ambiguous candidates with the observed count so the editor can explain the refusal.
    let mut rows = Vec::new();
    for (index, c) in list.as_array().ok_or(DENIED)?.iter().enumerate() {
        let locator = &c["locator"];
        let by = locator["by"].as_str().ok_or(DENIED)?;
        let matches = c["matches"].as_u64().ok_or(DENIED)?;
        let mut label = if by == "role" {
            let role = locator["role"].as_str().ok_or(DENIED)?;
            let name = locator["name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|s| format!(" · {s}"))
                .unwrap_or_default();
            let suffix = if locator["exact"] == true {
                " (exact)"
            } else {
                ""
            };
            format!("role: {role}{name}{suffix}")
        } else {
            let value = locator["value"].as_str().ok_or(DENIED)?;
            let suffix = if locator["exact"] == false {
                " (partial)"
            } else {
                ""
            };
            format!("{by}: {value}{suffix}")
        };
        label.push_str(&format!(" · {matches}"));
        rows.push(json!({"id":index.to_string(),"label":label,"disabled":matches!=1}));
    }
    Ok(rows)
}

fn select(source: &Value, selector: Selector) -> Result<Vec<Value>> {
    let field = selector.field.as_str();
    let mut ids = Vec::new();
    if field == "locators" {
        return locators(&source["candidates"]);
    }
    if field == "bindings" {
        if let Some(doc) = source.get("document") {
            ids.extend(fields(doc)?.keys().map(|k| format!("{{{{data.{k}}}}}")));
        }
        if let Some(Value::Object(vars)) = source["variables"]
            .as_str()
            .and_then(|s| serde_json::from_str(s).ok())
        {
            ids.extend(vars.keys().map(|k| format!("{{{{vars.{k}}}}}")));
        }
    } else {
        let phase = selector
            .phase
            .as_deref()
            .filter(|p| PHASES.contains(p))
            .ok_or(DENIED)?;
        let id = selector.step_id.ok_or(DENIED)?;
        let phases = &source["phases"];
        let mut steps = Vec::new();
        // Main steps can use pages created during preparation. Outcome branches resolve
        // within their own sequence so candidates from a different outcome stay hidden.
        if phase == "steps" {
            steps.extend(phases["prepare"].as_array().ok_or(DENIED)?);
        }
        steps.extend(phases[phase].as_array().ok_or(DENIED)?);
        let index = steps
            .iter()
            .position(|row: &&Value| row["step"]["id"] == id)
            .ok_or(DENIED)?;
        let current = steps[index];
        match field {
            "stepLocators" => {
                return match current["recording"].get("candidates") {
                    Some(c) => locators(c),
                    None => Ok(vec![]),
                };
            }
            "pages" | "afterPages" => {
                // An action cannot target a page it has yet to open. Its postconditions
                // can refer to that new page, so only the latter include the current step.
                for (i, row) in steps
                    .iter()
                    .take(index + usize::from(field == "afterPages"))
                    .enumerate()
                {
                    if i < index && row["disabled"] == true {
                        continue;
                    }
                    for o in row["step"]["observers"].as_array().into_iter().flatten() {
                        if o["kind"] == "newPage"
                            && let Some(key) = o["pageKey"].as_str()
                        {
                            ids.push(key.to_owned());
                        }
                    }
                }
            }
            "network" | "requests" | "responses" | "sources" => {
                for o in current["step"]["observers"]
                    .as_array()
                    .into_iter()
                    .flatten()
                {
                    if o.get("kind").is_some() {
                        continue;
                    }
                    let id = o["id"].as_str().ok_or(DENIED)?;
                    if field == "network" {
                        ids.push(id.to_owned());
                    }
                    if matches!(field, "requests" | "sources") {
                        ids.push(format!("request:{id}"));
                    }
                    if matches!(field, "responses" | "sources") {
                        ids.push(format!("response:{id}"));
                    }
                }
            }
            _ => return Err(DENIED),
        }
    }
    let mut unique = HashSet::new();
    Ok(ids
        .into_iter()
        .filter(|id| unique.insert(id.clone()))
        .map(|id| json!({"id":id,"label":id}))
        .collect())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn frozen_fields_checked_by_version_and_visibility() {
        let version = Uuid::new_v4().to_string();
        let mut fields = json!({});
        let mut values = json!({});
        for i in 0..30 {
            fields[format!("col{i}")] = json!({"type":"string","nullable":false});
            values[format!("col{i}")] = json!("value");
        }
        let mut other = values.clone();
        other["col1"] = Value::Null;
        let source = json!({"type":"columns","versionId":version,"document":{"schemaVersion":"2.0",
            "fields":fields,"source":{"kind":"STATIC","rows":[{"values":values},{"values":other}]}}});
        let mut t = Tables::default();
        let id = t.run(json!({"action":"source","source":source})).unwrap()["id"].clone();
        let rows = t
            .run(json!({
                "action": "choices",
                "id": id,
                "revision": 1,
                "query": {"q":"col","page":3,"size":10}
            }))
            .unwrap();
        assert_eq!(rows["total"], 29);
        assert_eq!(rows["items"][0]["id"], "col21");
        let choose = |v: &str, row: &str| json!({"action":"choice","id":id,"revision":1,"versionId":v,"rowId":row});
        assert_eq!(t.run(choose(&version, "col21")).unwrap(), true);
        assert!(t.run(choose(&version, "col1")).is_err());
        assert!(t.run(choose("old", "col21")).is_err());
        assert!(
            t.run(json!({"action":"replace","id":id,"revision":1,"rows":[]}))
                .is_err()
        );
        t.run(json!({"action":"close","id":id})).unwrap();
        assert_eq!(
            t.run(choose(&version, "col21")),
            Err("TABLE_QUERY_NOT_FOUND")
        );
        let next = t.run(json!({"action":"source","source":source})).unwrap()["id"].clone();
        let list = |r| json!({"action":"choices","id":next,"revision":r,"query":{}});
        assert_eq!(t.run(list(2)), Err("STALE_TABLE_QUERY"));
        t.0.values_mut().next().unwrap().expires = Instant::now();
        assert_eq!(t.run(list(1)), Err("TABLE_QUERY_NOT_FOUND"));
    }
    #[test]
    fn observer_order_disabled_steps_and_ambiguous_locators() {
        let source = json!({"type":"workspace","phases":{
            "prepare":[{"step":{"id":"early","observers":[{"kind":"newPage","pageKey":"early"}]}}],
            "steps":[{"disabled":true,"step":{"id":"off","observers":[{"kind":"newPage","pageKey":"hidden"}]}},
                {"step":{"id":"current","observers":[{"kind":"newPage","pageKey":"own"},{"id":"net"}]}},
                {"step":{"id":"later","observers":[{"kind":"newPage","pageKey":"late"}]}}],
            "SUCCESS":[],"FAILURE":[],"CANCELLED":[]},
            "variables":r#"{"test":"private"}"#,
            "candidates":[{"locator":{"by":"role","role":"button","name":"Save","exact":true},"matches":2}]});
        let mut t = Tables::default();
        let id = t.run(json!({"action":"source","source":source})).unwrap()["id"].clone();
        let mut rows = |field: &str| {
            t.run(json!({"action":"choices","id":id,"revision":1,
            "selector":{"field":field,"stepId":"current","phase":"steps"},"query":{}}))
                .unwrap()["items"]
                .clone()
        };
        assert_eq!(rows("pages"), json!([{"id":"early","label":"early"}]));
        assert_eq!(rows("afterPages")[1]["id"], "own");
        assert_eq!(rows("sources")[1]["id"], "response:net");
        assert_eq!(rows("locators")[0]["disabled"], true);
        assert_eq!(
            rows("locators")[0]["label"],
            "role: button · Save (exact) · 2"
        );
        assert_eq!(rows("bindings")[0]["id"], "{{vars.test}}");
    }
    #[test]
    fn exact_choices_respect_scope_revision_and_paging_before_returning_a_selected_id() {
        let mut observers: Vec<_> = (0..110)
            .map(|i| json!({"id":format!("obs1{i:03}")}))
            .collect();
        observers.push(json!({"id":"obs1"}));
        let mut tables = Tables::default();
        let source = json!({"type":"workspace","candidates":[],"phases":{
            "prepare":[],"steps":[{"step":{"id":"first","observers":observers}},
            {"step":{"id":"other","observers":[{"id":"next"}]}}],
            "SUCCESS":[],"FAILURE":[],"CANCELLED":[]}});
        let id = tables
            .run(json!({"action":"source","source":source}))
            .unwrap()["id"]
            .clone();
        let mut lookup = |revision: u64, query: Value| {
            tables.run(json!({
                "action":"choices","id":id,"revision":revision,
                "selector":{"field":"sources","phase":"steps","stepId":"first"},"query":query
            }))
        };
        let q = json!({"exactChoice":"response:obs1","page":1,"size":1});
        assert_eq!(lookup(2, q.clone()), Err("STALE_TABLE_QUERY"));
        for invalid in [
            json!({"exactChoice":null}),
            json!({"exactChoice":false}),
            json!({"exactChoice":"  "}),
            json!({"exactChoice":"x".repeat(513)}),
            json!({"exactChoice":"response:obs1","q":"obs1"}),
            json!({"exactChoice":"response:obs1","page":0}),
            json!({"exactChoice":"obs1","unknown":true}),
        ] {
            assert_eq!(lookup(1, invalid), Err(DENIED));
        }
        for missing in ["response:obs", "Response:obs1", "response:next"] {
            assert_eq!(
                lookup(1, json!({"exactChoice":missing})).unwrap()["total"],
                0
            );
        }
        let exact = lookup(1, q).unwrap();
        assert_eq!(exact["total"], 1);
        assert_eq!(exact["items"][0]["id"], "response:obs1");
        assert_eq!(
            lookup(1, json!({"exactChoice":"response:obs1","page":2})).unwrap()["items"],
            json!([])
        );
        let partial = lookup(1, json!({"q":"response:obs1","size":100})).unwrap();
        assert_eq!(partial["total"], 111);
        assert_eq!(partial["items"][0]["id"], "response:obs1000");
    }
    #[test]
    fn replacement_is_atomic_and_expiration_invalidates_rows() {
        let mut t = Tables::default();
        let snapshot = t
            .run(json!({
                "action": "create",
                "kind": "RECORDING_CHOICES",
                "rows": [{"id":"first","value":{}}]
            }))
            .unwrap();
        let id = &snapshot["id"];
        let query = |r| json!({"action":"query","id":id,"revision":r,"query":{}});
        let replace = |rows: Value| json!({"action":"replace","id":id,"revision":1,"rows":rows});
        assert!(t.run(replace(json!([{"id":"a"},{"id":"a"}]))).is_err());
        assert_eq!(t.run(query(1)).unwrap()["total"], 1);
        t.run(replace(json!([{"id":"a","value":{"disabled":true}}])))
            .unwrap();
        assert!(t.run(query(1)).is_err());
        assert_eq!(t.run(query(2)).unwrap()["total"], 0);
        t.0.values_mut().next().unwrap().expires = Instant::now();
        assert_eq!(t.run(query(2)), Err("STALE_TABLE_QUERY"));
    }
}
