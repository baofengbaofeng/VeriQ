//! Keep only declared projections. Charge each value before cloning so that
//! pointing multiple fields at a large subtree cannot amplify memory use.
use super::*;
const BAD: AssetError = AssetError {
    status: 422,
    code: "DATASET_RESPONSE_INVALID",
};
pub(super) const PARTIAL: AssetError = AssetError {
    status: 422,
    code: "DATASET_PAGINATION_INCOMPLETE",
};
pub(super) struct Mapper {
    rows: Vec<Value>,
    bytes: usize,
    seen: HashSet<String>,
}
impl Mapper {
    pub fn new() -> Self {
        Self {
            rows: vec![],
            bytes: 2 * 1024 * 1024 - 2,
            seen: HashSet::new(),
        }
    }
    fn take(&mut self, v: &Value, overhead: usize) -> Result<Value> {
        let bytes = serde_json::to_vec(v).map_err(|_| BAD)?.len() + overhead;
        self.bytes = self.bytes.checked_sub(bytes).ok_or(LIMIT)?;
        Ok(v.clone())
    }
    pub fn append(&mut self, doc: &Value, page: &Value) -> Result<Option<String>> {
        let source = &doc["source"];
        let mapping = &source["mapping"];
        let items = page
            .pointer(text(&mapping["rows"])?)
            .and_then(Value::as_array)
            .ok_or(BAD)?;
        if items.len() + self.rows.len() > 10000 {
            return Err(LIMIT);
        }
        for item in items {
            let mut row = json!({"values":{}});
            for name in ["key", "parentKey", "order"] {
                if let Some(path) = mapping.get(name) {
                    let v = item.pointer(text(path)?).ok_or(BAD)?;
                    row[name] = self.take(v, name.len() + 4)?;
                }
            }
            self.bytes = self.bytes.checked_sub(15).ok_or(LIMIT)?;
            for (key, path) in mapping["values"].as_object().ok_or(BAD)? {
                if let Some(value) = item.pointer(text(path)?) {
                    row["values"][key] = self.take(value, key.len() + 4)?;
                }
            }
            self.rows.push(row);
        }
        let Some(p) = source.get("pagination") else {
            return Ok(None);
        };
        let next = page.pointer(text(&p["next"])?).ok_or(PARTIAL)?;
        match (text(&p["kind"])?, next) {
            ("PAGE", Value::Bool(false)) | ("CURSOR", Value::Null) => Ok(None),
            ("PAGE", Value::Bool(true)) => Ok(Some(String::new())),
            ("CURSOR", Value::String(s))
                if !s.is_empty() && s.len() <= 1024 && self.seen.insert(s.clone()) =>
            {
                Ok(Some(s.clone()))
            }
            _ => Err(PARTIAL),
        }
    }
    pub fn validated(self, doc: &Value) -> Result<Vec<Value>> {
        let fields = doc["fields"].as_object().ok_or(BAD)?;
        let issues =
            crate::authoring::preflight::inspect(&self.rows, fields, doc["shape"] == "TREE")?;
        if !issues.is_empty() || !self.rows.iter().all(|row| portable(row, 0)) {
            return Err(BAD);
        }
        Ok(self.rows)
    }
    pub fn finish(self, doc: &Value) -> Result<Value> {
        let rows = self.validated(doc)?;
        let sample = rows
            .iter()
            .take(10)
            .map(|row| {
                let mut keys: Vec<_> = row["values"]
                    .as_object()
                    .into_iter()
                    .flat_map(|v| v.keys())
                    .collect();
                keys.sort();
                json!({"fields":keys})
            })
            .collect::<Vec<_>>();
        Ok(json!({"rowCount":rows.len(),"sample":sample}))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cross_page_tree_only_discloses_present_columns() {
        let doc = json!({"shape":"TREE","fields":{"name":{"type":"string","required":false,"nullable":false}},
        "source":{
            "mapping": {
                "rows": "/items",
                "key": "/id",
                "parentKey": "/parent",
                "order": "/order",
                "values": {"name":"/full~1name"}
            },
        "pagination":{"kind":"CURSOR","next":"/next"}}});
        let child = json!({
            "items": [{
            "id": "child",
            "parent": "root",
            "order": 1,
            "full/name": "Private",
            "extra": "ignored"
        }],
            "next": "again"
        });
        let parent = json!({"items":[{"id":"root","parent":null,"order":0}],"next":null});
        let mut m = Mapper::new();
        assert_eq!(m.append(&doc, &child).unwrap().as_deref(), Some("again"));
        assert!(m.append(&doc, &parent).unwrap().is_none());
        assert_eq!(
            m.finish(&doc).unwrap(),
            json!({"rowCount":2,"sample":[{"fields":["name"]},{"fields":[]}]})
        );
        let mut invalid = Mapper::new();
        invalid.append(&doc, &child).unwrap();
        assert_eq!(invalid.finish(&doc), Err(BAD));
        let mut repeated = Mapper::new();
        repeated.append(&doc, &child).unwrap();
        assert_eq!(repeated.append(&doc, &child), Err(PARTIAL));
    }
}
