use super::*;
use std::collections::BTreeSet;
const LIMIT: Fault = Fault(413, "AI_CONTEXT_LIMIT");
const CHANGED: Fault = Fault(409, "AI_CONTEXT_CHANGED");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Input {
    pub request_id: Uuid,
    pub provider_id: Uuid,
    pub purpose: String,
    pub prompt: String,
    pub resource_id: Option<Uuid>,
    run_id: Option<Uuid>,
    #[serde(default)]
    version_ids: Vec<Uuid>,
    pub context_hash: Option<String>,
    openapi: Option<Value>,
    data: Option<Value>,
}

fn sensitive(field: &str) -> bool {
    let name: String = field
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    [
        "password",
        "passwd",
        "secret",
        "apikey",
        "authorization",
        "securityschemes",
        "cookie",
        "credential",
        "accesstoken",
        "refreshtoken",
        "privatekey",
        "sessionid",
        "headers",
        "bearer",
        "signature",
    ]
    .iter()
    .any(|n| name.contains(n))
        || name == "token"
}

pub(super) const SENSITIVE_MARKERS: &[&str] = &[
    "bearer ",
    "basic ",
    "secretref",
    "{{secret",
    "-----begin ",
    "password=",
    "token=",
    "api_key=",
    "apikey=",
    "authorization:",
    "signature=",
];

pub(crate) fn sanitize(value: &mut Value, secret: &str) {
    match value {
        Value::String(v) => {
            let lower = v.to_ascii_lowercase();
            if v.contains(secret) || SENSITIVE_MARKERS.iter().any(|s| lower.contains(s)) {
                *v = "[WITHHELD]".into();
            }
        }
        Value::Array(items) => {
            for item in items {
                sanitize(item, secret);
            }
        }
        Value::Object(obj) => {
            obj.retain(|k, _| !k.contains(secret) && !k.contains('\0'));
            for (field, item) in obj {
                if sensitive(field) {
                    *item = json!("[WITHHELD]");
                } else {
                    sanitize(item, secret);
                }
            }
        }
        _ => {}
    }
}
fn bounded(v: &Value) -> Result<()> {
    checked(veriq_assets::portable(v, 0), INVALID)?;
    checked(v.to_string().len() <= 65536, LIMIT)
}
pub(super) async fn report(db: &mut Db, a: &Access, run: &str) -> Result<Value> {
    let w = a.w;
    let pk: i64 = query_scalar(
        "SELECT id FROM veriq_runs WHERE public_id=? AND workspace_id=? AND deleted=0 FOR SHARE",
    )
    .bind(run)
    .bind(w)
    .fetch_one(&mut *db)
    .await?;
    let rows=query("SELECT a.id,a.public_id,a.phase,a.outcome,a.evidence,j.public_id job FROM veriq_jobs j JOIN \
            veriq_attempts a ON a.workspace_id=j.workspace_id AND a.job_id=j.id WHERE j.workspace_id=? AND \
            j.run_id=? AND j.deleted=0 AND a.deleted=0 ORDER BY a.id DESC LIMIT 10 FOR \
            SHARE").bind(w).bind(pk).fetch_all(&mut *db).await?;
    let mut attempts = vec![];
    for row in rows {
        let aid: String = row.get("public_id");
        let sample = reports::timeline::query::sample(db, row.get("id"), &aid).await?;
        attempts.push(json!({
            "attemptId": aid,
            "jobId": row.get::<String,_>("job"),
            "phase": row.get::<String,_>("phase"),
            "outcome": row.get::<Option<String>,_>("outcome"),
            "evidence": row.get::<String,_>("evidence"),
            "events": sample.items,
            "hasMore": sample.more
        }));
    }
    let profile = skills::current(db, w).await?;
    let mut out = json!({"runId":run,"attempts":attempts});
    if a.download && profile["logs"] == true && !evidence::policy::sensitive(db, w).await? {
        let rows=query("SELECT a.public_id,c.kind,JSON_EXTRACT(s.evidence,'$.records[0 to 4]') records FROM \
                veriq_jobs j
        JOIN veriq_attempts a ON a.workspace_id=j.workspace_id AND a.job_id=j.id AND a.deleted=0
        JOIN veriq_attempt_evidence_policies p ON p.workspace_id=j.workspace_id AND p.attempt_id=a.id AND \
                p.is_sensitive=0
        JOIN veriq_attempt_sources s ON s.workspace_id=j.workspace_id AND s.attempt_id=a.id AND s.state='READY'
        JOIN veriq_evidence_connections c ON c.workspace_id=s.workspace_id AND c.id=s.connection_id AND \
                c.enabled=1 AND c.deleted=0 AND c.revision=s.connection_revision AND c.kind IN ('LOCAL','SSH','ELK')
        WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0 ORDER BY a.id DESC,s.id LIMIT 8 FOR \
                SHARE").bind(w).bind(pk).fetch_all(&mut *db).await?;
        let mut logs = vec![];
        for row in rows {
            let records: Option<Value> = row.try_get("records")?;
            if let Some(records) = records {
                let mut text = records.to_string();
                text.truncate(text.floor_char_boundary(1200));
                logs.push(json!({
                    "attemptId": row.get::<&str,_>("public_id"),
                    "kind": row.get::<&str,_>("kind"),
                    "excerpt": text
                }));
            }
        }
        out["logs"] = Value::Array(logs);
    }
    if a.download && profile["database"] == true {
        out["databaseVerdicts"] = Value::Array(evidence::observations::verdicts(db, a, pk).await?);
    }
    Ok(out)
}
async fn version(db: &mut Db, w: i64, id: &str) -> Result<(Value, Value)> {
    let row=query("SELECT r.public_id,r.kind,d.content,d.document_hash FROM veriq_resource_versions v
 JOIN veriq_authoring_resources r ON r.workspace_id=v.workspace_id AND r.id=v.resource_id
 JOIN veriq_draft_validations q ON q.workspace_id=v.workspace_id AND q.id=v.validation_id
 JOIN veriq_authoring_drafts d ON d.workspace_id=q.workspace_id AND d.id=q.draft_id
 WHERE v.workspace_id=? AND v.public_id=? AND v.deleted=0 AND r.deleted=0 AND r.archived=0 AND d.deleted=0 AND \
            q.deleted=0 FOR SHARE")
 .bind(w).bind(id).fetch_one(db).await?;
    let kind: &str = row.try_get("kind")?;
    checked(
        matches!(
            kind,
            "ELEMENT_CATALOG" | "DATASET" | "FLOW" | "ASSERTION" | "FIXTURE"
        ),
        Fault(422, "AI_SOURCE_KIND"),
    )?;
    let mut doc: Value = row.try_get("content")?;
    let hash: Vec<u8> = row.try_get("document_hash")?;
    checked(veriq_assets::editor_hash(&doc) == hash, CHANGED)?;
    if kind == "FIXTURE" {
        doc = json!({"kind":"FIXTURE","document":{"inputSchema":doc["document"]["inputSchema"]}});
    }
    if kind == "DATASET" && doc["document"]["source"].is_object() {
        // External sources provide only the declared schema. Never call the
        // source or send its URL, request parameters, adapter or sample values.
        doc["document"]
            .as_object_mut()
            .ok_or(INVALID)?
            .remove("source");
    }
    Ok((
        json!({"versionId":id,"content":doc}),
        json!({"resourceId":row.get::<String,_>("public_id"),"versionId":id,"kind":kind,"sha256":hex::encode(hash)}),
    ))
}

impl Input {
    pub(super) async fn build(
        &self,
        db: &mut Db,
        a: &Access,
        secret: &str,
        revision: i64,
    ) -> Result<Value> {
        let w = a.w;
        checked(
            matches!(
                self.purpose.as_str(),
                "CASE_DRAFT" | "BOUNDARY_SUGGESTION" | "FAILURE_ANALYSIS"
            ) && !self
                .prompt
                .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                .is_empty()
                && self.prompt.chars().count() <= 16000
                && self.openapi.as_ref().is_none_or(Value::is_object),
            INVALID,
        )?;
        let mut selected: BTreeSet<_> = self.version_ids.iter().map(Uuid::to_string).collect();
        checked(
            selected.len() == self.version_ids.len() && selected.len() <= 20,
            INVALID,
        )?;
        let mut context = json!({
            "purpose": self.purpose,
            "requirement": self.prompt,
            "openapi": self.openapi.clone().unwrap_or(json!({})),
            "data": self.data.clone().unwrap_or(json!({})),
            "resources": []
        });
        let mut provenance = vec![];
        let mut record = json!({});
        if let Some(rid) = self.resource_id {
            let rid = rid.to_string();
            let row=query("SELECT d.revision,d.content FROM veriq_authoring_resources r JOIN \
                    veriq_authoring_drafts d ON d.resource_id=r.id AND d.workspace_id=r.workspace_id WHERE \
                    r.workspace_id=? AND r.public_id=? AND r.archived=0 AND r.kind='CASE' AND r.deleted=0 AND \
                    d.deleted=0 ORDER BY d.revision DESC LIMIT 1 FOR SHARE")
                .bind(w)
                .bind(&rid)
                .fetch_one(&mut *db).await?;
            let rev: i64 = row.get("revision");
            context["candidate"] = row.try_get("content")?;
            selected
                .extend(resources::snapshot::references(&context["candidate"], true)?.into_keys());
            record["resourceId"] = json!(rid);
            record["revision"] = json!(rev);
            provenance.push(json!({"resourceId":rid,"revision":rev}));
        }
        checked(selected.len() <= 20, LIMIT)?;
        for id in selected {
            let (doc, pin) = version(db, w, &id).await?;
            context["resources"].as_array_mut().ok_or(BUSY)?.push(doc);
            provenance.push(pin);
            bounded(&context)?;
        }
        if self.purpose == "FAILURE_ANALYSIS" {
            let run = self
                .run_id
                .ok_or(Fault(422, "AI_RUN_REQUIRED"))?
                .to_string();
            context["report"] = report(db, a, &run).await?;
            provenance.push(json!({"runId":run,"projection":"sanitized","attemptLimit":10,"eventsPerAttempt":30}));
        }
        sanitize(&mut context, secret);
        bounded(&context)?;
        if self.resource_id.is_some() {
            record["original"] = context["candidate"].clone();
        }
        record["contextHash"] = json!(hex::encode(digest(veriq_crypto::canonical_json(json!([
            self.provider_id,
            revision,
            context,
            provenance
        ])))));
        record["context"] = context;
        record["provenance"] = json!(provenance);
        Ok(record)
    }
}

pub(super) fn selected(output: &Value, record: &Value) -> Result<()> {
    let refs = resources::snapshot::references(output, true)?;
    checked(
        refs.keys().all(|id| {
            record["provenance"]
                .as_array()
                .is_some_and(|sources| sources.iter().any(|v| v["versionId"] == *id))
        }),
        INVALID,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nested_context_is_redacted_before_hashing() {
        let mut data = json!({
            "openapi": {"headers":{"key":"hidden"}},
            "text": "Bearer special",
            "credentialReferences": ["private"],
            "rows": [{
            "password": "sensitive",
            "api_key": "nested",
            "note": "echo credential-123"
        }],
            "credential-123": "value",
            "title": "Orders"
        });
        sanitize(&mut data, "credential-123");
        assert_eq!(data["title"], "Orders");
        for word in [
            "hidden",
            "special",
            "private",
            "sensitive",
            "nested",
            "credential-123",
        ] {
            assert!(!data.to_string().contains(word))
        }
    }
}
