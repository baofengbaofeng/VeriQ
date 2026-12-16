use super::*;

pub(super) fn fields(value: &Value, allowed: &[&str]) -> Result<()> {
    if value.as_object().is_none_or(|m| {
        m.iter()
            .any(|(k, v)| v.is_null() || !allowed.contains(&k.as_str()))
    }) {
        return Err(INVALID);
    }
    Ok(())
}

pub(super) struct Page {
    pub page: usize,
    pub size: usize,
    pub needle: String,
    pub order: Vec<(String, bool)>,
}

impl Page {
    pub fn parse(query: &Value, filters: &[&str], sort: &[&str]) -> Result<Self> {
        fields(
            query,
            &[&["page", "size", "q", "sort"][..], filters].concat(),
        )?;
        let number = |key: &str, default, max| {
            let n = query
                .get(key)
                .map_or(Some(default), Value::as_u64)
                .ok_or(INVALID)?;
            if (1..=max).contains(&n) {
                Ok(n as usize)
            } else {
                Err(INVALID)
            }
        };
        let mut order = vec![];
        if let Some(input) = query.get("sort") {
            for term in input.as_str().ok_or(INVALID)?.split(',') {
                let (key, direction) = term.split_once(':').ok_or(INVALID)?;
                if !sort.contains(&key) || order.iter().any(|(k, _)| k == key) {
                    return Err(INVALID);
                }
                let desc = match direction {
                    "desc" => true,
                    "asc" => false,
                    _ => return Err(INVALID),
                };
                order.push((key.to_string(), desc));
            }
        }
        for key in filters.iter().chain(["q"].iter()) {
            if let Some(value) = query.get(*key) {
                match *key {
                    "debug" | "excludeArchived" if value.is_boolean() => {}
                    "debug" | "excludeArchived" => return Err(INVALID),
                    "resourceId" => {
                        identifier(value.as_str().ok_or(INVALID)?)?;
                    }
                    _ if value.as_str().is_some_and(|s| {
                        s.encode_utf16().count() <= 254 && !s.chars().any(char::is_control)
                    }) => {}
                    _ => return Err(INVALID),
                }
            }
        }
        Ok(Self {
            page: number("page", 1, 1_000_000)?,
            size: number("size", 25, 100)?,
            needle: query["q"].as_str().unwrap_or("").trim().to_lowercase(),
            order,
        })
    }

    pub fn offset(&self) -> usize {
        (self.page - 1) * self.size
    }

    pub fn result(&self, items: Vec<Value>, total: usize) -> Value {
        json!({"items":items,"page":self.page,"size":self.size,"total":total,"totalPages":total.div_ceil(self.size)})
    }

    fn list(&self, mut items: Vec<Value>, search: &[&str]) -> Value {
        items.retain(|row| {
            self.needle.is_empty()
                || search.iter().any(|key| {
                    row[*key]
                        .as_str()
                        .is_some_and(|v| v.to_lowercase().contains(&self.needle))
                })
        });
        items.sort_by(|a, b| {
            for (key, desc) in &self.order {
                let cmp = a[key].to_string().cmp(&b[key].to_string());
                if !cmp.is_eq() {
                    return if *desc { cmp.reverse() } else { cmp };
                }
            }
            b["createdAt"]
                .as_str()
                .cmp(&a["createdAt"].as_str())
                .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
        });
        let total = items.len();
        self.result(
            items
                .into_iter()
                .skip(self.offset())
                .take(self.size)
                .collect(),
            total,
        )
    }
}

pub(super) fn packages(host: &Host, query: &Value) -> Result<Value> {
    let page = Page::parse(query, &["debug"], &["createdAt", "expiresAt", "debug"])?;
    let mut rows = bundles(host)?;
    rows.retain(|p| query.get("debug").is_none_or(|d| p["debug"] == *d));
    Ok(page.list(rows, &["id", "publicationId", "name", "issuerId"]))
}

// A standalone publication is one immutable script. Its compilation is the
// resource and its publication is the version. No path is opened from IPC.
pub(super) fn resource(p: &Value, r: &Value) -> Result<Value> {
    let source = r["operation"] == "source";
    let collection = if source {
        "source"
    } else {
        r["collection"].as_str().ok_or(INVALID)?
    };
    let meta = &p["data"]["publication"];
    let rid = identifier(meta["resourceId"].as_str().ok_or(BAD_PACKAGE)?)?;
    let vid = identifier(p["publicationId"].as_str().ok_or(BAD_PACKAGE)?)?;
    let mut allowed = vec!["operation", "workspaceId", "bundleId"];
    if !source {
        allowed.push("collection");
    }
    if matches!(
        collection,
        "versions"
            | "dependents"
            | "resource"
            | "draft"
            | "version"
            | "source"
            | "sourceFiles"
            | "sourcePage"
    ) {
        allowed.push("resourceId");
        if r["resourceId"] != rid {
            return Err("SNAPSHOT_RESOURCE_NOT_FOUND");
        }
    }
    if matches!(
        collection,
        "versionOption" | "version" | "source" | "sourceFiles" | "sourcePage"
    ) {
        allowed.push("versionId");
        if r["versionId"] != vid {
            return Err("SNAPSHOT_VERSION_NOT_FOUND");
        }
    }
    if source {
        allowed.push("file");
    }
    if matches!(
        collection,
        "resources" | "versions" | "versionOptions" | "dependents" | "sourcePage"
    ) {
        allowed.push("query");
    }
    fields(r, &allowed)?;
    let empty = json!({});
    let query = r.get("query").unwrap_or(&empty);
    let key = format!("case_{rid}");
    let resource = json!({"id":rid,"workspaceId":p["workspaceId"],"name":p["title"],"key":key,
        "kind":"CASE","status":"PUBLISHED","latestVersionId":vid});
    let option = json!({"id":vid,"resourceId":rid,"resourceName":p["title"],"resourceKey":key,"kind":"CASE",
        "versionNo":meta["versionNo"],"sha256":p["sha256"]});
    let content = json!({"kind":"CASE","document":{"source":p["script"]}});
    let matches = |field: &str, expected: &str| query.get(field).is_none_or(|v| v == expected);
    match collection {
        "scope" => Ok(json!({"workspaceId":p["workspaceId"],"bundleId":p["packageId"]})),
        "resource" => Ok(resource),
        "draft" => Ok(
            json!({"resourceId":rid,"revision":meta["versionNo"],"updatedAt":meta["publishedAt"],
            "documentHash":p["sha256"],"content":content}),
        ),
        "version" | "versions" => {
            let version = json!({"id":vid,"workspaceId":p["workspaceId"],"resourceId":rid,"versionNo":meta["versionNo"],
                "schemaVersion":"1.0","sha256":p["sha256"],"publishedAt":meta["publishedAt"],"content":content});
            if collection == "version" {
                return Ok(version);
            }
            Ok(
                Page::parse(query, &[], &["createdAt", "publishedAt", "versionNo"])?
                    .list(vec![version], &["id", "sha256"]),
            )
        }
        "resources" => {
            let page = Page::parse(
                query,
                &["kind", "status", "key", "excludeKind", "excludeStatus"],
                &["createdAt", "kind", "status"],
            )?;
            let include = matches("kind", "CASE")
                && matches("status", "PUBLISHED")
                && matches("key", &key)
                && query["excludeKind"] != "CASE"
                && query["excludeStatus"] != "PUBLISHED";
            Ok(page.list(
                if include { vec![resource] } else { vec![] },
                &["id", "key", "name"],
            ))
        }
        "versionOptions" => {
            let page = Page::parse(
                query,
                &["kind", "resourceId", "excludeArchived"],
                &["createdAt", "versionNo", "kind"],
            )?;
            let include = matches("kind", "CASE") && matches("resourceId", rid);
            Ok(page.list(
                if include { vec![option] } else { vec![] },
                &["id", "resourceId", "resourceKey", "resourceName"],
            ))
        }
        "versionOption" => {
            let mut detail = option;
            detail["content"] = content;
            Ok(detail)
        }
        "dependents" => Ok(Page::parse(
            query,
            &["kinds", "status"],
            &["createdAt", "kind", "status"],
        )?
        .result(vec![], 0)),
        "sourcePage" | "sourceFiles" | "source" => {
            let script = p["script"].as_str().ok_or(BAD_PACKAGE)?;
            let path = "source/test.js";
            let file = json!({"path":path,"sha256":p["sha256"],"sizeBytes":script.len()});
            if source {
                if r["file"] != file {
                    return Err("SOURCE_NOT_AVAILABLE");
                }
                return Ok(json!(script));
            }
            let mut result = if collection == "sourceFiles" {
                json!({"files":[file]})
            } else {
                Page::parse(query, &["exactPath"], &["sizeBytes"])?.list(
                    if matches("exactPath", path) {
                        vec![file]
                    } else {
                        vec![]
                    },
                    &["path", "sha256"],
                )
            };
            result["descriptorSha256"] = p["sha256"].clone();
            Ok(result)
        }
        _ => Err(INVALID),
    }
}
