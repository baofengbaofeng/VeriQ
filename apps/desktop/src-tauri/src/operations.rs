//! Compile the frozen desktop IPC contracts once. No URLs or HTTP headers supplied by a renderer.
use crate::{Host, Result};
use reqwest::{Method, RequestBuilder};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::LazyLock, time::Duration};
use uuid::Uuid;
const INVALID: &str = "INVALID_QUERY";
const DENIED: &str = "HOST_OPERATION_UNAVAILABLE";
// The host explicitly admits operations. A new OpenAPI entry grants no new authority.
const ALLOWED: &[&str] = &[
    "acceptNotificationInvitation",
    "acknowledgeNotificationAgentReply",
    "archiveAgentSession",
    "assignManualExecution",
    "cancelGeneration",
    "cancelRun",
    "changePassword",
    "checkEvidenceConnection",
    "closeTableQuery",
    "completeManualExecution",
    "confirmAgentTurn",
    "copyDataset",
    "createAgentSession",
    "createAgentTask",
    "createAuthAdapter",
    "createCredential",
    "createDraftTrial",
    "createEvidenceConnection",
    "createExecutionPlan",
    "createGlobalUser",
    "createLibraryFile",
    "createLibraryVersion",
    "createProvider",
    "createRequirementCaseLink",
    "createResource",
    "createServiceAccount",
    "createStepFile",
    "createTableQuery",
    "createTestDefect",
    "createWorkspace",
    "deleteExecutionPlan",
    "deleteLibraryFile",
    "deleteProvider",
    "deleteRequirementCaseLink",
    "disableServiceAccount",
    "editRequirementMarkdown",
    "generateDraft",
    "getAgentSession",
    "getAgentSettings",
    "getAgentTurn",
    "getAgentWorkspaceForm",
    "getAttemptArtifacts",
    "getAttemptHistory",
    "getCIJUnit",
    "getCIReport",
    "getDefectRepairContext",
    "getDraft",
    "getExecutionPlan",
    "getGeneration",
    "getGenerationUsage",
    "getJob",
    "getManualExecution",
    "getNotification",
    "getPlanStepFiles",
    "getProvider",
    "getPublishedCompiledSource",
    "getQualityDashboard",
    "getReportDisplay",
    "getRequirementDocument",
    "getResource",
    "getResourceVersionOption",
    "getRun",
    "getRunDatabaseEvidence",
    "getRunReport",
    "getRunReportHeader",
    "getRunStepFiles",
    "getRuntime",
    "getStepFile",
    "getSystemAudit",
    "getSystemAuditOptions",
    "getTestDefect",
    "getValidationReceipt",
    "getVersion",
    "getWorkspaceAudit",
    "getWorkspaceAuditOptions",
    "getWorkspaceRolePolicy",
    "importRequirementDocument",
    "inviteMember",
    "issueServiceToken",
    "issueUserResetLink",
    "listAccountSessions",
    "listAgentSessions",
    "listAgentTasks",
    "listAgentTurns",
    "listAuthAdapters",
    "listCompiledSourceFiles",
    "listCredentials",
    "listDatasetCopySources",
    "listDependents",
    "listEvidenceConnections",
    "listExecutionPlans",
    "listGenerations",
    "listGlobalUsers",
    "listHttpDatasetConnections",
    "listInvitations",
    "listLibraryFiles",
    "listLibraryReferences",
    "listLibraryVersions",
    "listManualExecutions",
    "listMembers",
    "listNotifications",
    "listProviders",
    "listRequirementCaseLinks",
    "listRequirementDocuments",
    "listResourceVersionOptions",
    "listResources",
    "listRunDiagnostics",
    "listRunReportArtifacts",
    "listRunReportCases",
    "listRuns",
    "listRuntimes",
    "listServiceAccounts",
    "listServiceTokens",
    "listTestDefectExecutionOptions",
    "listTestDefects",
    "listVersions",
    "markAllNotificationsRead",
    "markNotificationRead",
    "previewAiContext",
    "previewExecutionPlanMatrix",
    "previewHttpDataset",
    "previewResourceValidation",
    "previewTableImport",
    "publishResource",
    "putAttachmentChunk",
    "putWorkspaceRolePolicy",
    "queryTableRows",
    "recordManualStep",
    "removeMember",
    "renameAgentSession",
    "renameWorkspace",
    "replaceTableQuery",
    "reviewGeneration",
    "revokeAccountSession",
    "revokeAccountSessions",
    "revokeAuthAdapter",
    "revokeCredential",
    "revokeInvitation",
    "revokeRuntime",
    "revokeServiceToken",
    "revokeUserSessions",
    "rotateCredential",
    "stopAgentTask",
    "streamAgentTurn",
    "streamRunReport",
    "submitAgentTurn",
    "submitUiAudit",
    "subscribeNotificationInbox",
    "testProvider",
    "triggerExecutionPlan",
    "updateAgentSettings",
    "updateDraft",
    "updateEvidenceConnection",
    "updateExecutionPlan",
    "updateGlobalUser",
    "updateMember",
    "updateProvider",
    "updateResource",
    "updateRuntimeCredentialDelivery",
    "updateRuntimeGrants",
    "updateRuntimeTrust",
    "updateTestDefect",
    "validateResource",
    "verifyRunDatabaseEvidenceV2",
];
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rule {
    channel: String,
    method: String,
    path: String,
    kind: String,
    ids: Vec<String>,
    request: Option<String>,
    queries: BTreeMap<String, Value>,
    #[serde(default)]
    agent_form: bool,
    idempotency: bool,
}
struct Rules {
    catalog: BTreeMap<String, Rule>,
    validator: jsonschema::Validator,
}
fn rules() -> Option<Rules> {
    let mut catalog: BTreeMap<String, Rule> =
        serde_json::from_str(include_str!("../../src/shared/operations.generated.json")).ok()?;
    catalog.retain(|_, rule| matches!(rule.channel.as_str(), "cloud" | "stream"));
    if catalog.len() != ALLOWED.len()
        || catalog
            .keys()
            .any(|name| ALLOWED.binary_search(&name.as_str()).is_err())
    {
        return None;
    }
    let trial = catalog.get("createDraftTrial")?;
    if trial.path != "/api/v1/workspaces/{workspaceId}/draft-trials"
        || trial.request.as_deref() != Some("DraftTrial")
        || trial.method != "POST"
        || !trial.idempotency
    {
        return None;
    }
    let mut schema: Value =
        serde_json::from_str(include_str!("../../src/shared/validation.generated.json")).ok()?;
    // Rust strings already exclude unpaired UTF-16 surrogates. Keep every other
    // assertion of the shared Unicode patterns, including the whitespace class.
    fn unicode_patterns(value: &mut Value) {
        match value {
            Value::Object(obj) => {
                if let Some(Value::String(pattern)) = obj.get_mut("pattern") {
                    *pattern = pattern.replace(r"(?![\s\S]*[\ud800-\udfff])", "");
                }
                for item in obj.values_mut() {
                    unicode_patterns(item);
                }
            }
            Value::Array(items) => {
                for item in items {
                    unicode_patterns(item);
                }
            }
            _ => {}
        }
    }
    unicode_patterns(&mut schema);
    // The Rust API requires an explicit revision on workspace and membership changes.
    let api: Value = serde_json::from_str(include_str!(
        "../../../../contracts/openapi/v1/openapi.yaml"
    ))
    .ok()?;
    let mut properties = json!({});
    for (op, rule) in &catalog {
        let mut props = json!({"query":{"type":"object","additionalProperties":false,"properties":rule.queries}});
        for field in props["query"]["properties"].as_object_mut()?.values_mut() {
            field.as_object_mut()?.remove("explode");
        }
        if let Some(name) = &rule.request {
            props["data"] = json!({"$ref":format!("#/$defs/api_{name}")});
        }
        let workspace_route = match op.as_str() {
            "createWorkspace" => Some("/api/v1/workspaces"),
            "renameWorkspace" => Some("/api/v1/workspaces/{wid}"),
            "updateMember" => Some("/api/v1/workspaces/{wid}/members/{id}"),
            _ => None,
        };
        if let Some(route) = workspace_route {
            let body = &api["paths"][route][rule.method.to_lowercase()]["requestBody"]["content"]["application/json"]
                ["schema"];
            if body["additionalProperties"] != false {
                return None;
            }
            props["data"] = body.clone();
        }
        properties[op] = json!({"type":"object","additionalProperties":false,"properties":props});
    }
    // Preferences use their dedicated IPC command. Share the published patch schema
    // without adding the local operation to the cloud request allowlist.
    properties["updateAccountPreferences"] = json!({"$ref":"#/$defs/api_PreferencePatch"});
    schema["properties"] = serde_json::from_str(
        &properties
            .to_string()
            .replace("#/components/schemas/", "#/$defs/api_")
            .replace("../schemas/platform-v1.schema.json#/", "#/"),
    )
    .ok()?;
    schema["additionalProperties"] = json!(false);
    let validator = jsonschema::options()
        .should_validate_formats(true)
        .with_pattern_options(jsonschema::PatternOptions::fancy_regex().backtrack_limit(20_000))
        .build(&schema)
        .ok()?;
    Some(Rules { catalog, validator })
}
static RULES: LazyLock<Option<Rules>> = LazyLock::new(rules);

pub(super) fn validate_preference_patch(patch: &Value) -> Result<()> {
    let rules = RULES.as_ref().ok_or("HOST_SCHEMA_UNAVAILABLE")?;
    if !rules
        .validator
        .is_valid(&json!({"updateAccountPreferences":patch}))
    {
        return Err(INVALID);
    }
    Ok(())
}

/// The renderer supplies a named operation and its typed inputs. HTTP methods, route
/// templates and allowed headers come from host policy. Credentials stay in the host.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Operation {
    operation: String,
    #[serde(default)]
    params: BTreeMap<String, String>,
    #[serde(default)]
    query: BTreeMap<String, Value>,
    data: Option<Value>,
    agent_form_turn_id: Option<String>,
    idempotency_key: Option<String>,
}
/// Accepts only nonzero UUIDs in canonical form so path and workspace comparisons use
/// the same spelling as the identifiers returned by the server.
pub(super) fn uuid(v: &str) -> Result<&str> {
    if Uuid::parse_str(v).is_ok_and(|id| !id.is_nil() && id.to_string() == v) {
        Ok(v)
    } else {
        Err(INVALID)
    }
}
fn scalar(value: &Value) -> Result<String> {
    match value {
        Value::String(s) if s.len() <= 8192 && !s.chars().any(char::is_control) => Ok(s.clone()),
        Value::Number(n) if n.is_u64() => Ok(n.to_string()),
        Value::Bool(b) => Ok(b.to_string()),
        _ => Err(INVALID),
    }
}
fn path_key<'a>(key: &str, v: &'a str) -> Result<&'a str> {
    match key {
        "number" if v.parse::<u32>().is_ok_and(|i| i.to_string() == v) => Ok(v),
        "secretRef"
            if (1..=160).contains(&v.len())
                && v.bytes().enumerate().all(|(i, b)| {
                    b.is_ascii_alphabetic()
                        || b == b'_'
                        || i > 0 && (b.is_ascii_digit() || b == b'-')
                }) =>
        {
            Ok(v)
        }
        "number" | "secretRef" => Err(INVALID),
        _ => uuid(v),
    }
}
/// Captures one host session for request construction. Snapshot the origin, selected
/// workspace and token together to avoid mixing identities while the host lock is released.
pub(super) struct Target {
    origin: String,
    selected: String,
    token: Option<String>,
    client: reqwest::Client,
}
impl From<&Host> for Target {
    fn from(host: &Host) -> Self {
        Self {
            origin: host.origin.clone(),
            selected: host.selected.clone(),
            token: host.token.clone(),
            client: host.client.clone(),
        }
    }
}
struct Validated {
    rule: &'static Rule,
    path: String,
    query: Vec<(String, String)>,
    body: Option<Vec<u8>>,
}
struct Body {
    bytes: Vec<u8>,
    limit: usize,
}
impl std::io::Write for Body {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > self.limit - self.bytes.len() {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
static LARGE_REQUESTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

impl Operation {
    /// Selects the wire format for operations that return a file instead of JSON.
    /// A published source request without a path still expects its structured manifest.
    pub(super) fn text_type(&self) -> Option<&'static str> {
        match self.operation.as_str() {
            "getPublishedCompiledSource" if self.query.contains_key("path") => Some("text/plain"),
            "getCIJUnit" => Some("application/xml"),
            _ => None,
        }
    }
    /// Identifies successful account mutations that invalidate the current desktop session.
    pub(super) fn ends_session(&self) -> bool {
        matches!(
            self.operation.as_str(),
            "changePassword" | "revokeAccountSessions"
        )
    }

    fn limit(&self) -> usize {
        match self.operation.as_str() {
            "replaceTableQuery" | "createTableQuery" | "previewTableImport" => {
                64 * 1024 * 1024 + 4096
            }
            "createResource" | "updateDraft"
                if self
                    .data
                    .as_ref()
                    .is_some_and(|data| data["content"]["kind"] == "DATASET") =>
            {
                10 * 1024 * 1024 + 4096
            }
            "importRequirementDocument" | "createTestDefect" => 32 * 1024 * 1024,
            "submitAgentTurn" | "streamAgentTurn"
                if self.data.as_ref().is_some_and(|data| {
                    data["attachments"]
                        .as_array()
                        .is_some_and(|files| !files.is_empty())
                }) =>
            {
                10 * 4 * (10usize * 1024 * 1024).div_ceil(3) + 256 * 1024
            }
            "submitAgentTurn" | "streamAgentTurn" => 131072,
            _ => 1024 * 1024,
        }
    }
    /// Reserves capacity for large encoded bodies without blocking interactive reads.
    /// Hold the permit through submission. Saturated callers receive a retryable busy error.
    pub(super) fn bulk_slot(&self) -> Result<Option<tokio::sync::SemaphorePermit<'static>>> {
        (self.limit() > 1024 * 1024)
            .then(|| LARGE_REQUESTS.try_acquire().map_err(|_| "HOST_BUSY"))
            .transpose()
    }
    fn validate(&mut self, stream: bool) -> Result<Validated> {
        let rules = RULES.as_ref().ok_or("HOST_SCHEMA_UNAVAILABLE")?;
        if self.operation == "createRun" {
            self.operation = "createDraftTrial".into();
        }
        let rule = rules.catalog.get(&self.operation).ok_or(DENIED)?;
        let requires_stream = matches!(
            self.operation.as_str(),
            "streamAgentTurn" | "streamRunReport" | "subscribeNotificationInbox"
        );
        if requires_stream != stream || rule.channel != if stream { "stream" } else { "cloud" } {
            return Err(DENIED);
        }
        let kind = match (stream, self.operation.as_str()) {
            (true, _) => "stream",
            (false, "getPublishedCompiledSource") => "source",
            (false, "getCIJUnit") => "binary",
            _ => "json",
        };
        if rule.kind != kind {
            return Err(DENIED);
        }
        if rule.ids.len() != self.params.len()
            || rule.request.is_some() != self.data.is_some()
            || rule.idempotency != self.idempotency_key.is_some()
        {
            return Err(INVALID);
        }
        if self.operation == "getPublishedCompiledSource"
            && let Some(path) = self.query.get("path")
        {
            let path = path.as_str().ok_or(INVALID)?;
            if path.is_empty()
                || path.len() > 512
                || path.starts_with('/')
                || path.contains('\\')
                || path.split('/').any(|part| matches!(part, "." | ".." | ""))
            {
                return Err(INVALID);
            }
        }
        let mut path = rule.path.clone();
        for key in &rule.ids {
            let v = path_key(key, self.params.get(key).ok_or(INVALID)?)?;
            path = path.replace(&format!("{{{key}}}"), v);
        }
        if !path.starts_with("/api/v1/") || path.contains(['{', '}', '?', '#']) {
            return Err(DENIED);
        }
        let mut query = Vec::new();
        for (name, value) in &self.query {
            let field = rule.queries.get(name).ok_or(INVALID)?;
            // Preserve repeated keys only where the contract declares an exploded array.
            // An embedded comma in a joined item would silently change the item count.
            if field["type"] == "array" {
                let entries = value
                    .as_array()
                    .filter(|v| !v.is_empty() && v.len() <= 100)
                    .ok_or(INVALID)?;
                let list = entries.iter().map(scalar).collect::<Result<Vec<_>>>()?;
                if field["explode"] == true {
                    query.extend(list.into_iter().map(|s| (name.clone(), s)));
                } else {
                    if list.iter().any(|s| s.contains(',')) {
                        return Err(INVALID);
                    }
                    query.push((name.clone(), list.join(",")));
                }
            } else {
                let raw = scalar(value)?;
                if name == "size" && !raw.parse::<u32>().is_ok_and(|n| (1..=100).contains(&n)) {
                    return Err(INVALID);
                }
                // Version history has a larger bound enforced by the generated schema below.
                // Keep the existing host ceiling for every other operation.
                if name == "page"
                    && self.operation != "listVersions"
                    && !raw
                        .parse::<u32>()
                        .is_ok_and(|n| (1..=1_000_000).contains(&n))
                {
                    return Err(INVALID);
                }
                query.push((name.clone(), raw));
            }
        }
        if self.query.len() > 64
            || query.iter().map(|(k, v)| k.len() + v.len()).sum::<usize>() > 32768
        {
            return Err(INVALID);
        }
        if let Some(key) = &self.idempotency_key
            && (!(1..=160).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_graphic()))
        {
            return Err(INVALID);
        }
        if self.operation == "createDraftTrial" {
            uuid(self.idempotency_key.as_deref().ok_or(INVALID)?)?;
        }
        if let Some(id) = &self.agent_form_turn_id {
            if !rule.agent_form {
                return Err(DENIED);
            }
            uuid(id)?;
        }
        let mut instance = json!({(self.operation.as_str()):{"query":self.query}});
        let mut encoded = None;
        if let Some(data) = &self.data {
            let mut body = Body {
                bytes: Vec::new(),
                limit: self.limit(),
            };
            if !data.is_object() || serde_json::to_writer(&mut body, data).is_err() {
                return Err(INVALID);
            }
            encoded = Some(body.bytes);
            if self.operation == "updateRuntimeGrants"
                && data["workspaceId"].as_str()
                    != self.params.get("workspaceId").map(String::as_str)
            {
                return Err("WORKSPACE_DENIED");
            }
            instance[self.operation.as_str()]["data"] = self.data.take().ok_or(INVALID)?;
        }
        if !rules.validator.is_valid(&instance) {
            return Err(INVALID);
        }
        Ok(Validated {
            rule,
            path,
            query,
            body: encoded,
        })
    }
    /// Builds an unsent request after validating workspace, channel, schema and body size.
    /// Bind the bearer token only to the host's configured origin and an admitted API path.
    pub(super) fn request(mut self, host: &Target, stream: bool) -> Result<RequestBuilder> {
        if self
            .params
            .get("workspaceId")
            .is_some_and(|w| *w != host.selected)
        {
            return Err("WORKSPACE_DENIED");
        }
        let Validated {
            rule,
            path,
            query,
            body,
        } = self.validate(stream)?;
        let mut request = host
            .client
            .request(
                Method::from_bytes(rule.method.as_bytes()).map_err(|_| DENIED)?,
                format!("{}{path}", host.origin),
            )
            .timeout(Duration::from_secs(80))
            .bearer_auth(host.token.as_ref().ok_or("SIGNED_OUT")?);
        if !query.is_empty() {
            request = request.query(&query);
        }
        if let Some(bytes) = body {
            request = request
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(bytes);
        }
        if let Some(key) = &self.idempotency_key {
            request = request.header("Idempotency-Key", key);
        }
        if let Some(turn) = &self.agent_form_turn_id {
            request = request.header("X-VeriQ-Agent-Form", turn);
        }
        Ok(request)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bulk_permits_recover_and_bound_encoded_body_bytes() {
        let cmd: Operation =
            serde_json::from_value(json!({"operation":"previewTableImport"})).unwrap();
        let first = cmd.bulk_slot().unwrap().unwrap();
        let _other = cmd.bulk_slot().unwrap().unwrap();
        assert!(cmd.bulk_slot().is_err());
        let read: Operation = serde_json::from_value(json!({"operation":"listResources"})).unwrap();
        assert!(read.bulk_slot().unwrap().is_none());
        drop(first);
        assert!(cmd.bulk_slot().unwrap().is_some());
        let mut body = Body {
            bytes: Vec::new(),
            limit: 4,
        };
        serde_json::to_writer(&mut body, "é").unwrap();
        assert!(serde_json::to_writer(&mut body, &0).is_err());
        assert_eq!(body.bytes.len(), 4);
    }
    fn key() -> String {
        Uuid::new_v4().to_string()
    }
    fn target() -> Target {
        Target {
            origin: "http://127.0.0.1:13800".into(),
            selected: key(),
            token: Some("fixture".into()),
            client: reqwest::Client::new(),
        }
    }
    fn build(t: &Target, v: Value, stream: bool) -> Result<reqwest::Request> {
        serde_json::from_value::<Operation>(v)
            .map_err(|_| INVALID)?
            .request(t, stream)?
            .build()
            .map_err(|_| INVALID)
    }
    #[test]
    fn member_batches_keep_query_order_and_the_selected_workspace() {
        let t = target();
        let mut ids: Vec<_> = (0..100).map(|_| key()).collect();
        let batch = |workspace: &str, value: String| {
            let command = json!({
                "operation":"listMembers","params":{"workspaceId":workspace},
                "query":{"userIds":value,"page":1,"size":100,"active":true,"userDisabled":false}
            });
            build(&t, command, false)
        };
        let request = batch(&t.selected, ids.join(",")).unwrap();
        let query: BTreeMap<_, _> = request.url().query_pairs().collect();
        assert_eq!(query["userIds"], ids.join(","));
        assert_eq!(query["size"], "100");
        assert!(batch(&key(), ids.join(",")).is_err());
        ids.push(key());
        for invalid in [String::new(), "not-an-id".into(), ids.join(",")] {
            assert!(batch(&t.selected, invalid).is_err());
        }
    }
    #[test]
    fn resource_and_requirement_pages_enforce_their_contract_before_dispatch() {
        let t = target();
        let resource = key();
        let document = key();
        for (operation, id, maximum) in [
            ("listResources", None, 1_000_000),
            ("listVersions", Some(("resourceId", &resource)), 10_000_000),
            ("listDependents", Some(("resourceId", &resource)), 1_000_000),
            ("listRequirementDocuments", None, 1_000_000),
            (
                "listRequirementCaseLinks",
                Some(("documentId", &document)),
                1_000_000,
            ),
            ("listResourceVersionOptions", None, 1_000_000),
        ] {
            let rule = &RULES.as_ref().unwrap().catalog[operation];
            assert_eq!(rule.queries["page"]["maximum"], maximum, "{operation}");
            let mut params = json!({"workspaceId": t.selected});
            if let Some((name, value)) = id {
                params[name] = json!(value);
            }
            let command =
                |query: Value| json!({"operation":operation,"params":params,"query":query});
            let defaults = build(&t, command(json!({})), false).unwrap();
            assert!(defaults.url().query().is_none());
            for page in [1, maximum] {
                let query = json!({"page":page,"size":100,"q":"版本 + & QA"});
                let request = build(&t, command(query), false)
                    .unwrap_or_else(|e| panic!("{operation} page {page}: {e}"));
                assert_eq!(request.method(), Method::GET);
                let pairs: BTreeMap<_, _> = request.url().query_pairs().collect();
                assert_eq!(pairs["page"], page.to_string());
                assert_eq!(pairs["size"], "100");
                assert_eq!(pairs["q"], "版本 + & QA");
                assert_eq!(pairs.len(), 3);
            }
            for query in [
                json!({"page":maximum + 1}),
                json!({"page":0}),
                json!({"page":-1}),
                json!({"page":1.5}),
                json!({"page":"1"}),
                json!({"page":true}),
                json!({"page":null}),
                json!({"page":[1,2]}),
                json!({"size":[10,25]}),
                json!({"size":"10"}),
                json!({"size":0}),
                json!({"size":1.5}),
                json!({"size":101}),
            ] {
                assert_eq!(
                    build(&t, command(query.clone()), false).unwrap_err(),
                    "INVALID_QUERY",
                    "{operation} {query}"
                );
            }
        }
    }
    #[test]
    fn version_pickers_scope_exact_and_paged_reads_to_the_current_workspace() {
        let t = target();
        let (resource, version) = (key(), key());
        let list = json!({
            "operation":"listResourceVersionOptions","params":{"workspaceId":t.selected},
            "query":{"kind":"ENVIRONMENT","resourceId":resource,"excludeArchived":true,"q":"QA","page":2,"size":10}
        });
        let exact = json!({
            "operation":"getResourceVersionOption","params":{"workspaceId":t.selected,"versionId":version}
        });
        let prefix = format!("/api/v1/workspaces/{}/resource-version-options", t.selected);
        let request = build(&t, list.clone(), false).unwrap();
        assert_eq!(request.method(), Method::GET);
        assert_eq!(request.url().path(), prefix);
        let pairs: std::collections::BTreeMap<_, _> = request.url().query_pairs().collect();
        for (field, value) in list["query"].as_object().unwrap() {
            let text = value
                .as_str()
                .map_or_else(|| value.to_string(), str::to_owned);
            assert_eq!(pairs[field.as_str()], text);
        }
        let request = build(&t, exact.clone(), false).unwrap();
        assert_eq!(request.method(), Method::GET);
        assert_eq!(request.url().path(), format!("{prefix}/{version}"));
        for mut command in [list, exact] {
            command["params"]["workspaceId"] = json!(key());
            assert!(build(&t, command, false).is_err());
        }
    }
    #[test]
    fn workspace_form_uses_only_the_selected_workspace_and_saved_turn() {
        let mut t = target();
        let (session, turn) = (key(), key());
        let cmd = json!({
            "operation": "getAgentWorkspaceForm",
            "params": {"workspaceId": t.selected, "sessionId": session, "turnId": turn}
        });
        let request = build(&t, cmd.clone(), false).unwrap();
        assert_eq!(request.method(), Method::GET);
        assert_eq!(
            request.url().path(),
            format!(
                "/api/v1/workspaces/{}/agent/sessions/{session}/turns/{turn}/workspace-form",
                t.selected
            )
        );
        assert!(request.url().query().is_none() && request.body().is_none());
        assert!(build(&t, cmd.clone(), true).is_err());
        for (field, value) in [
            ("query", json!({"capability":"LOCAL_RETENTION"})),
            ("data", json!({})),
            ("agentFormTurnId", json!(turn)),
            ("idempotencyKey", json!(key())),
        ] {
            let mut request = cmd.clone();
            request[field] = value;
            assert!(build(&t, request, false).is_err());
        }
        for field in ["sessionId", "turnId"] {
            let mut request = cmd.clone();
            request["params"][field] = json!("invalid");
            assert!(build(&t, request, false).is_err());
        }
        t.selected = key();
        assert_eq!(build(&t, cmd, false).unwrap_err(), "WORKSPACE_DENIED");
    }
    #[test]
    fn chunks_are_bound_to_the_selected_workspace() {
        let t = target();
        let mut command = json!({"operation":"putAttachmentChunk","params":{"workspaceId":t.selected,"uploadId":key()},
            "data":{"purpose":"ASSISTANT","sizeBytes":1,"offset":0,"dataBase64":"YQ=="}});
        assert_eq!(
            build(&t, command.clone(), false).unwrap().method(),
            Method::PUT
        );
        command["params"]["workspaceId"] = json!(key());
        assert!(build(&t, command, false).is_err());
    }
    #[test]
    fn database_evidence_pages_keep_attempt_scope() {
        let t = target();
        let attempt = key();
        let mut request = json!({
            "operation": "getRunDatabaseEvidence",
            "params": {"workspaceId": t.selected, "runId": key()},
            "query": {
                "attemptId": attempt,
                "page": 3,
                "size": 10,
                "sort": "outcome:asc,createdAt:desc",
                "objects": "orders"
            }
        });
        let built = build(&t, request.clone(), false).unwrap();
        let query: BTreeMap<_, _> = built.url().query_pairs().collect();
        assert_eq!(query["attemptId"], attempt);
        assert_eq!(query["page"], "3");
        assert_eq!(query["size"], "10");
        assert_eq!(query["sort"], "outcome:asc,createdAt:desc");
        assert_eq!(query["objects"], "orders");
        for invalid in [
            json!({"page":0}),
            json!({"size":101}),
            json!({"sort":"object:asc"}),
        ] {
            request["query"] = invalid;
            assert!(build(&t, request.clone(), false).is_err());
        }
    }

    #[test]
    fn run_history_uses_server_query_fields() {
        let t = target();
        let mut request = json!({
            "operation": "listRuns",
            "params": {"workspaceId": t.selected},
            "query": {"page": 1, "size": 100, "q": "FAILED", "sort": "createdAt:desc", "archived": false}
        });
        let built = build(&t, request.clone(), false).unwrap();
        let query: BTreeMap<_, _> = built.url().query_pairs().collect();
        assert_eq!(query["sort"], "createdAt:desc");
        assert_eq!(query["archived"], "false");
        assert_eq!(query["q"], "FAILED");
        for legacy in [json!({"order":"CREATED_DESC"}), json!({"outcome":"FAILED"})] {
            request["query"] = legacy;
            assert!(build(&t, request.clone(), false).is_err());
        }
    }
    #[test]
    fn every_admitted_method_has_a_rust_handler_and_exact_parameter_set() {
        let spec: Value = serde_json::from_str(include_str!(
            "../../../../contracts/openapi/v1/openapi.yaml"
        ))
        .unwrap();
        let normalized = |path: &str| {
            path.split('/')
                .map(|v| if v.starts_with('{') { "*" } else { v })
                .collect::<Vec<_>>()
                .join("/")
        };
        let paths = spec["paths"].as_object().unwrap();
        let rules = RULES.as_ref().unwrap();
        assert_eq!(rules.catalog.len(), 164);
        for (name, rule) in &rules.catalog {
            let path = rule.path.clone();
            assert!(path.starts_with("/api/v1/"));
            assert_eq!(path.matches('{').count(), rule.ids.len());
            for key in &rule.ids {
                assert!(path.contains(&format!("{{{key}}}")));
            }
            assert!(
                paths
                    .iter()
                    .any(|(p, item)| normalized(p) == normalized(&path)
                        && item.get(rule.method.to_lowercase()).is_some()),
                "{name}"
            );
            match name.as_str() {
                "getPublishedCompiledSource" => assert_eq!(rule.kind, "source"),
                "getCIJUnit" => assert_eq!(rule.kind, "binary"),
                _ => assert!(matches!(rule.kind.as_str(), "json" | "stream")),
            }
        }
    }
    #[test]
    fn compiled_files_and_junit_are_scoped_and_never_open_streams() {
        let t = target();
        let mut source = json!({
            "operation": "getPublishedCompiledSource",
            "params": {
                "workspaceId": t.selected,
                "resourceId": key(),
                "versionId": key()
            }
        });
        assert!(build(&t, source.clone(), false).is_ok());
        for path in ["", "../secret", "a//b", "/outside", "c\\elsewhere"] {
            source["query"] = json!({"path":path});
            assert!(build(&t, source.clone(), false).is_err());
        }
        source["query"] = json!({"path":"source/用例 #1.js"});
        let req = build(&t, source.clone(), false).unwrap();
        assert_eq!(
            req.url().query_pairs().next().unwrap().1,
            "source/用例 #1.js"
        );
        assert!(build(&t, source, true).is_err());
        for name in ["getCIJUnit", "getCIReport"] {
            let mut cmd =
                json!({"operation":name,"params":{"workspaceId":t.selected,"runId":key()}});
            assert!(build(&t, cmd.clone(), false).is_ok());
            assert!(build(&t, cmd.clone(), true).is_err());
            cmd["params"]["workspaceId"] = json!(key());
            assert!(build(&t, cmd, false).is_err());
        }
    }
    #[test]
    fn reads_are_scoped_and_stream_commands_cannot_use_json_transport() {
        let t = target();
        let workspace = &t.selected;
        let device = key();
        let req = build(
            &t,
            json!({"operation":"getRuntime","params":{"workspaceId":workspace,"runtimeId":device}}),
            false,
        )
        .unwrap();
        assert_eq!(
            req.url().path(),
            format!("/api/v1/workspaces/{workspace}/devices/{device}")
        );
        let stream = json!({
            "operation": "streamRunReport",
            "params": {"workspaceId":workspace,"runId":key()},
            "data": {"projection":"header"}
        });
        assert!(build(&t, stream.clone(), true).is_ok());
        assert!(build(&t, stream, false).is_err());
        assert!(
            build(
                &t,
                json!({"operation":"subscribeNotificationInbox","data":{}}),
                true
            )
            .is_ok()
        );
        for value in [
            json!({"operation":"getRuntime","params":{"workspaceId":key(),"runtimeId":device}}),
            json!({"operation":"getDraft","params":{"workspaceId":workspace,"resourceId":".."}}),
            json!({"operation":"getDraft","params":{"workspaceId":workspace,"resourceId":key()},"data":{}}),
            json!({
                "operation": "getDraft",
                "params": {"workspaceId":workspace,"resourceId":key()},
                "agentFormTurnId": key()
            }),
            json!({"operation":"listResources","params":{"workspaceId":workspace},"query":{"kind":"UNKNOWN"}}),
            json!({"operation":"listResources","params":{"workspaceId":workspace},"query":{"q":"a\nb"}}),
            json!({
                "operation": "listResources",
                "params": {"workspaceId":workspace},
                "query": {"q":"valid","url":"https://example.test"}
            }),
            json!({"operation":"listResources","params":{"workspaceId":workspace},"idempotencyKey":"key"}),
            json!({"operation":"listResources","params":{"workspaceId":workspace},"headers":{}}),
            json!({"operation":"downloadAttemptArtifact","params":{}}),
            json!({"operation":"session"}),
        ] {
            assert!(build(&t, value.clone(), false).is_err(), "{value}");
        }
    }
    #[test]
    fn http_dataset_connections_only_accept_scoped_page_queries() {
        let t = target();
        let mut request = json!({
            "operation": "listHttpDatasetConnections",
            "params": {"workspaceId": t.selected},
            "query": {"page": 2, "size": 100, "q": "deaf"}
        });
        let built = build(&t, request.clone(), false).unwrap();
        let query: BTreeMap<_, _> = built.url().query_pairs().collect();
        assert_eq!(query["page"], "2");
        assert_eq!(query["size"], "100");
        assert_eq!(query["q"], "deaf");
        for bad in [
            json!({"page":0}),
            json!({"size":101}),
            json!({"userId":key()}),
        ] {
            request["query"] = bad;
            assert!(build(&t, request.clone(), false).is_err());
        }
    }

    #[test]
    fn library_operations_remain_workspace_scoped() {
        let t = target();
        let mut list = json!({"operation":"listLibraryFiles","params":{"workspaceId":t.selected},
            "query":{"q":"中文","source":"STEP_FILE,LIBRARY","page":1,"size":10,"reusable":true}});
        assert!(build(&t, list.clone(), false).is_ok());
        list["query"]["size"] = json!(101);
        assert!(build(&t, list, false).is_err());
        let mut drop_file = json!({
            "operation": "deleteLibraryFile",
            "params": {"workspaceId":t.selected,"versionId":key()}
        });
        assert!(build(&t, drop_file.clone(), false).is_ok());
        drop_file["params"]["workspaceId"] = json!(key());
        assert!(build(&t, drop_file, false).is_err());
        assert!(
            build(
                &t,
                json!({
                    "operation": "downloadLibraryFile",
                    "params": {"workspaceId":t.selected,"versionId":key()}
                }),
                false
            )
            .is_err()
        );
    }
    #[test]
    fn requirement_locations_and_mixed_attachments_follow_host_validation() {
        let t = target();
        let mut link = json!({
            "operation": "createRequirementCaseLink",
            "params": {"workspaceId":t.selected,"documentId":key()},
            "data":{"caseVersionId":key(),"location":{"line":25001}}});
        assert!(build(&t, link.clone(), false).is_ok());
        for n in [json!(0), json!(-1), json!(1.5)] {
            link["data"]["location"]["line"] = n;
            assert!(build(&t, link.clone(), false).is_err());
        }
        let mut import = json!({"operation":"importRequirementDocument","params":{"workspaceId":t.selected},
            "data":{"requestId":key(),"title":"Rules","key":"RULE","files":[
            {"name":"rules.md","mediaType":"text/markdown","dataBase64":"eA=="},
            {"name":"extra.md","mediaType":"text/markdown","uploadId":key(),"sha256":"a".repeat(64)}]}});
        for n in [180, 181, 255, 256] {
            import["data"]["files"][1]["name"] = json!(format!("{}.md", "界".repeat(n - 3)));
            assert_eq!(build(&t, import.clone(), false).is_ok(), n <= 255);
        }
        import["data"]["files"][1]["name"] = json!("extra.md");
        for (field, value) in [("title", " "), ("key", "lower")] {
            let mut invalid = import.clone();
            invalid["data"][field] = json!(value);
            assert!(build(&t, invalid, false).is_err());
        }
        import["data"]["files"][1]["dataBase64"] = json!("eA==");
        assert!(build(&t, import, false).is_err());
    }

    #[test]
    fn recorder_can_only_submit_validated_trials() {
        let t = target();
        let mut command = json!({"operation":"createRun","params":{"workspaceId":t.selected},"data":{
            "draftValidationJobId":key(),"environmentVersionId":key(),"runtimeIds":[key()],"roleKeys":["reader"],
            "browsers":["chromium"],"variables":{},"dataRowKeys":["first"]}});
        assert!(build(&t, command.clone(), false).is_err());
        command["idempotencyKey"] = json!(key());
        let req = build(&t, command.clone(), false).unwrap();
        assert!(req.url().path().ends_with("/draft-trials"));
        command["operation"] = json!("createDraftTrial");
        assert!(
            build(&t, command.clone(), false)
                .unwrap()
                .url()
                .path()
                .ends_with("/draft-trials")
        );
        for (field, value) in [
            ("browsers", json!(["firefox"])),
            ("dataRowKeys", json!(["a", "a"])),
            ("dataRowKeys", json!([])),
            (
                "dataRowKeys",
                json!((0..101).map(|i| format!("row{i}")).collect::<Vec<_>>()),
            ),
        ] {
            let mut invalid = command.clone();
            invalid["data"][field] = value;
            assert!(build(&t, invalid, false).is_err());
        }
        let mut invalid = command.clone();
        invalid["idempotencyKey"] = json!("invalid");
        assert!(build(&t, invalid, false).is_err());
        command["data"]["publicationId"] = json!(key());
        assert!(build(&t, command, false).is_err());
    }
    #[test]
    fn local_preferences_follow_the_patch_schema_without_opening_a_cloud_route() {
        for patch in [
            json!({"language":"zh","theme":"dark","timeZone":"Asia/Shanghai"}),
            json!({"timeZone":"A".repeat(100)}),
            json!({"tableSort":{"table":"cases","sort":"createdAt:asc,status:desc"}}),
            json!({"tableSort":{"table":"cases","sort":""}}),
        ] {
            assert_eq!(validate_preference_patch(&patch), Ok(()), "{patch:?}");
            let cmd = json!({"operation":"updateAccountPreferences","data":patch});
            assert!(build(&target(), cmd, false).is_err());
        }
        for patch in [
            json!({}),
            json!({"language":"de"}),
            json!({"theme":"light","timeZone":null}),
            json!({"theme":"invalid"}),
            json!({"timeZone":""}),
            json!({"timeZone":"Asia Shanghai"}),
            json!({"timeZone":"A".repeat(101)}),
            json!({"tableSort":{"table":"unknown","sort":""}}),
            json!({"tableSort":{"table":"cases","sort":"createdAt:sideways"}}),
            json!({"theme":"light","external":true}),
        ] {
            assert_eq!(validate_preference_patch(&patch), Err(INVALID), "{patch:?}");
        }
    }
    #[test]
    fn account_changes_are_bound_to_the_current_session() {
        let t = target();
        let id = key();
        let removal = json!({"operation":"revokeAccountSession","params":{"sessionId":id}});
        let req = build(&t, removal, false).unwrap();
        assert_eq!(req.method(), Method::DELETE);
        assert_eq!(req.url().path(), format!("/api/v1/account/sessions/{id}"));
        assert!(req.body().is_none());
        let change = json!({
            "operation": "changePassword",
            "data": {
                "currentPassword": "test-current-only",
                "newPassword": "test-replacement-only"
            }
        });
        assert_eq!(
            build(&t, change, false).unwrap().url().path(),
            "/api/v1/account/password"
        );
        let revoke = json!({"operation":"revokeAccountSessions","data":{}});
        assert_eq!(
            build(&t, revoke, false).unwrap().url().path(),
            "/api/v1/account/sessions/revoke"
        );
        for invalid in [
            json!({"operation":"changePassword","data":{"newPassword":"test-replacement-only"}}),
            json!({"operation":"revokeAccountSessions","data":{"accountId":id}}),
            json!({"operation":"revokeAccountSession","params":{"sessionId":"../password"}}),
        ] {
            assert!(build(&t, invalid, false).is_err());
        }
    }
    #[test]
    fn mutations_require_versions_and_permitted_idempotency_headers() {
        let t = target();
        let mut command =
            json!({"operation":"removeMember","params":{"workspaceId":t.selected,"userId":key()}});
        assert!(build(&t, command.clone(), false).is_err());
        for body in [
            json!({}),
            json!({"expectedRevision":0}),
            json!({"expectedRevision":1,"role":"OWNER"}),
        ] {
            command["data"] = body;
            assert!(build(&t, command.clone(), false).is_err());
        }
        command["data"] = json!({"expectedRevision":1});
        assert_eq!(build(&t, command, false).unwrap().method(), Method::DELETE);
        let mut run = json!({
            "operation": "triggerExecutionPlan",
            "params": {"workspaceId":t.selected,"planId":key()},
            "data": {}
        });
        assert!(build(&t, run.clone(), false).is_err());
        run["idempotencyKey"] = json!("key\r\nx: forged");
        assert!(build(&t, run.clone(), false).is_err());
        run["idempotencyKey"] = json!("request-1");
        assert_eq!(
            build(&t, run, false).unwrap().headers()["idempotency-key"],
            "request-1"
        );
    }
    #[test]
    fn turn_accepts_unicode_scalars_but_not_empty_prompts_or_unknown_steps() {
        let t = target();
        let mut command = json!({
            "operation": "streamAgentTurn",
            "params": {"workspaceId":t.selected,"sessionId":key()},
            "data": {
                "requestId": key(),
                "text": "中文 🧪",
                "domain": "AUTO",
                "delegationMode": "AUTO"
            }
        });
        assert!(build(&t, command.clone(), true).is_ok());
        command["data"]["attachments"] = json!([{
            "name": "large.txt",
            "mediaType": "text/plain",
            "dataBase64": "YWJj".repeat(34000)
        }]);
        assert!(build(&t, command.clone(), true).is_ok());
        command["data"]
            .as_object_mut()
            .unwrap()
            .remove("attachments");
        command["data"]["text"] = json!(" \t ");
        assert!(build(&t, command.clone(), true).is_err());
        command["data"]["text"] = json!("question");
        command["data"]["execute"] = json!(true);
        assert!(build(&t, command, true).is_err());
    }
}
