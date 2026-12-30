//! Freeze a run matrix in the caller's workspace transaction. An immutable
//! version can be reused across rows, while authority is re-read on every trigger.
use super::*;
use sha2::{Digest, Sha256};
use sqlx::{MySqlConnection as Db, query};
use std::collections::{BTreeMap, BTreeSet};

/// Resolve logical upload paths to immutable file metadata within the same workspace as the publication.
pub mod files;
mod suite;
/// Queue a validated draft against published dependencies without publishing the draft itself.
pub mod trial;
/// Identify a suite script whose frozen source must be expanded into its constituent jobs.
pub const SUITE: &str = "VERIQ_SUITE_V1\n";
/// Identify the editor case format before interpreting the publication's stored compilation source.
pub const MAGIC: &str = "VERIQ_EDITOR_V1\n";
const ADAPTER: &str = "AUTH_ADAPTER";
const CREDENTIAL: &str = "CREDENTIAL";
const INVALID: AssetError = AssetError {
    status: 422,
    code: "INVALID_EXECUTION_SELECTION",
};
const CONFLICT: AssetError = conflict("EXECUTION_VERSION_CONFLICT");
fn checked(ok: bool, err: AssetError) -> Result<()> {
    if ok { Ok(()) } else { Err(err) }
}
fn digest(data: impl AsRef<[u8]>) -> Vec<u8> {
    Sha256::digest(data).to_vec()
}
/// Allow a selection field to be omitted via its Serde default while rejecting an explicit null. Callers
/// cannot use null to bypass the identity or row selection rules for a declared dependency.
fn required_when_present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    source: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(source).map(Some)
}

// Resolve public configuration only. Secret material stays in the credential
// vault and is unavailable to the compiler, editor and artifact reader.
/// Collect the public authentication adapters referenced by an environment and check credential
/// references against the same workspace. Draft editing permits unresolved placeholder IDs. Execution
/// must resolve every selected version, including any fixture identity.
pub async fn pins(
    db: &mut Db,
    w: i64,
    wid: &str,
    content: &Value,
    editing: bool,
) -> Result<Vec<Value>> {
    if content["kind"] != "ENVIRONMENT" {
        return Ok(vec![]);
    }
    let doc = &content["document"];
    let mut ids = BTreeSet::new();
    // Collect the fixture identity in the same pass as business roles. It has separate execution
    // authority but its adapter and credential pins require the same validation.
    let roles: Vec<_> = doc["roles"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .chain(doc.get("fixtureIdentity"))
        .collect();
    checked(roles.len() <= 100, INVALID)?;
    // The all-zero UUID denotes an unresolved editor selection. Preserve it while drafting, then
    // require a live matching row when the environment is consumed.
    let used = |v: &str| !editing || v != "00000000-0000-4000-8000-000000000000";
    for role in &roles {
        for key in ["authAdapterVersionId", "secretVersionId"] {
            let id = role[key].as_str().ok_or(INVALID)?;
            if used(id) {
                ids.insert(id);
            }
        }
    }
    // Read all distinct referenced versions under shared locks in a consistent order. A missing row is
    // detected when its particular role is checked, including when several roles share a single
    // adapter.
    let mut resolved = BTreeMap::new();
    if !ids.is_empty() {
        let rows=query("SELECT public_id,asset_key,kind,body FROM veriq_asset_versions
            WHERE workspace_id=? AND public_id IN (SELECT vid FROM JSON_TABLE(?,'$[*]' COLUMNS(vid VARCHAR(45) \
                CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs PATH '$')) AS versions)
            AND kind IN ('AUTH_ADAPTER','CREDENTIAL') AND deleted=0 ORDER BY public_id FOR SHARE")
            .bind(w).bind(json!(ids)).fetch_all(db).await?;
        for row in rows {
            resolved.insert(row.try_get::<String, _>("public_id")?, row);
        }
    }
    // Use version order to make the adapter array deterministic. The published environment records this
    // projection, so varying the order with the SQL result could invalidate a legitimate execution.
    let mut adapters = BTreeMap::new();
    for role in roles {
        let adapter = role["authAdapterVersionId"].as_str().ok_or(INVALID)?;
        if used(adapter) {
            let row = resolved.get(adapter).ok_or(INVALID)?;
            checked(row.try_get::<&str, _>("kind")? == ADAPTER, INVALID)?;
            let configuration: Value = row.try_get("body")?;
            adapters.insert(
                adapter,
                json!({
                    "workspaceId": wid,
                    "versionId": adapter,
                    "contentHash": hex::encode(editor_hash(&configuration)),
                    "configuration": configuration
                }),
            );
        }
        let secret = role["secretVersionId"].as_str().ok_or(INVALID)?;
        if used(secret) {
            let row = resolved.get(secret).ok_or(INVALID)?;
            checked(
                row.try_get::<&str, _>("kind")? == CREDENTIAL
                    && role["secretRef"] == row.try_get::<&str, _>("asset_key")?,
                INVALID,
            )?;
            let body: Value = row.try_get("body")?;
            // An environment may narrow a credential's identity set. It cannot expand that set or
            // replace it with an explicitly empty selection that another reader might interpret as
            // unrestricted.
            let permitted = body["allowedIdentities"].as_array().ok_or(INVALID)?;
            checked(
                !permitted.is_empty()
                    && role["allowedIdentityIds"].as_array().is_none_or(|ids| {
                        !ids.is_empty() && ids.iter().all(|v| permitted.contains(v))
                    }),
                INVALID,
            )?;
        }
    }
    Ok(adapters.into_values().collect())
}
/// User-selectable inputs for a single editor matrix row. The server derives the job, execution
/// namespace and frozen credentials from the selected versions after parsing this closed schema.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    environment_version_id: Uuid,
    identity: String,
    #[serde(default, deserialize_with = "required_when_present")]
    fixture_identity: Option<String>,
    #[serde(default)]
    variables: serde_json::Map<String, Value>,
    #[serde(default, deserialize_with = "required_when_present")]
    row_key: Option<String>,
}

/// Keep the authoring version and public publication identity together with their compiled source.
/// Internal version keys are used in durable bindings while public identifiers travel with the job.
struct Case {
    version: Option<i64>,
    source: Value,
    wid: String,
    public: String,
}
/// Look up an editor-backed publication. Absence of the joined version selects the ordinary payload
/// path. Once a matching version exists, archival or a mismatched script digest must fail preparation
/// rather than falling back to an unbound job.
async fn load(db: &mut Db, w: i64, p: i64) -> Result<Option<Case>> {
    let row=query("SELECT v.id,p.public_id,p.script,p.digest,r.archived,c.source FROM veriq_publications p
        JOIN veriq_resource_versions v ON v.public_id=p.public_id AND v.workspace_id=p.workspace_id
        JOIN veriq_authoring_resources r ON r.id=v.resource_id AND r.workspace_id=v.workspace_id
        JOIN veriq_compilations c ON c.workspace_id=p.workspace_id AND c.id=p.compilation_id WHERE p.id=? AND \
            p.workspace_id=? AND v.deleted=0 FOR SHARE")
        .bind(p).bind(w).fetch_optional(db).await?;
    let Some(row) = row else { return Ok(None) };
    let script: &str = row.try_get("script")?;
    checked(
        !row.try_get::<bool, _>("archived")?
            && (script.starts_with(MAGIC) || script.starts_with(SUITE))
            && digest(script) == row.try_get::<Vec<u8>, _>("digest")?,
        CONFLICT,
    )?;
    // Require agreement between the script format and the root asset. Dispatching a suite as one case
    // would skip expansion and bind a different set of inputs from the reviewed source.
    let source: Value = serde_json::from_str(row.try_get("source")?).map_err(|_| CONFLICT)?;
    checked(
        (source["assets"][0]["kind"] == "SUITE") == script.starts_with(SUITE),
        CONFLICT,
    )?;
    let wid = source["workspaceId"].as_str().ok_or(INVALID)?.to_owned();
    Ok(Some(Case {
        version: row.try_get("id")?,
        source,
        wid,
        public: row.try_get("public_id")?,
    }))
}

#[derive(Clone)]
/// Persist the exact adapter and credential versions with a digest of the selected identity. These keys
/// let later checks correlate an execution without copying the secret into the job record.
struct Grant {
    adapter: i64,
    credential: i64,
    identity: Vec<u8>,
}
/// Infer an identity only when the role itself names exactly one candidate. Choosing the first member of
/// a longer list would silently act as a different principal after a reorder.
fn single_id(role: &Value) -> Option<&str> {
    if let [value] = role["allowedIdentityIds"].as_array()?.as_slice() {
        value.as_str()
    } else {
        None
    }
}
/// Project the logical secret reference and immutable version ID into the execution document while
/// keeping vault contents outside the compiled context.
fn pin(role: &Value) -> Value {
    json!({"secretRef":role["secretRef"],"versionId":role["secretVersionId"]})
}
/// Intersect the selected environment role with the credential's live identity policy. Hold both
/// referenced versions for the caller's transaction so a revoked dependency cannot be substituted during
/// preparation.
async fn authorize(db: &mut Db, w: i64, role: &Value, identity: &str) -> Result<Grant> {
    checked(
        !identity.trim().is_empty() && identity.chars().count() <= 100,
        INVALID,
    )?;
    let secret = role["secretVersionId"].as_str().ok_or(INVALID)?;
    let adapter = role["authAdapterVersionId"].as_str().ok_or(INVALID)?;
    let grant=query("SELECT s.id AS credential,a.id AS adapter FROM veriq_asset_versions s
            JOIN veriq_asset_versions a ON a.workspace_id=s.workspace_id AND a.public_id=? AND a.deleted=0 AND \
            a.kind='AUTH_ADAPTER'
            WHERE s.workspace_id=? AND s.public_id=? AND s.kind='CREDENTIAL' AND s.deleted=0 AND \
            JSON_CONTAINS(s.body,JSON_QUOTE(?),'$.allowedIdentities') FOR SHARE")
            .bind(adapter).bind(w).bind(secret).bind(identity).fetch_optional(&mut *db).await?.ok_or(FORBIDDEN)?;
    checked(
        role["allowedIdentityIds"]
            .as_array()
            .is_none_or(|ids| ids.iter().any(|v| v == identity)),
        FORBIDDEN,
    )?;

    Ok(Grant {
        adapter: grant.try_get("adapter")?,
        credential: grant.try_get("credential")?,
        identity: digest(identity),
    })
}
#[derive(Clone)]
/// Pair a transport-ready context with the relational grants needed to verify it. A fixture grant is
/// present only when the case needs an independent setup identity.
struct Binding {
    case: Option<i64>,
    env: i64,
    primary: Grant,
    fixture: Option<Grant>,
    context: Value,
}
impl Case {
    /// Build the reusable portion of a case binding from the selected environment and identities.
    /// Job-specific variables, row values and namespace are applied later to a separate copy for each
    /// matrix position.
    async fn resolve(
        &self,
        db: &mut Db,
        w: i64,
        run: &str,
        choice: &Selection,
        override_role: Option<&str>,
    ) -> Result<Binding> {
        let row=query("SELECT v.id,d.content,d.document_hash,q.source_hash,c.source FROM veriq_resource_versions v
            JOIN veriq_authoring_resources r ON r.id=v.resource_id AND r.workspace_id=v.workspace_id
            JOIN veriq_draft_validations q ON q.id=v.validation_id AND q.workspace_id=v.workspace_id
            JOIN veriq_authoring_drafts d ON d.id=q.draft_id AND d.workspace_id=q.workspace_id
            JOIN veriq_compilations c ON c.id=q.compilation_id AND c.workspace_id=q.workspace_id
            WHERE v.workspace_id=? AND v.public_id=? AND r.kind='ENVIRONMENT' AND r.archived=0 AND v.deleted=0 \
                AND r.deleted=0 AND d.deleted=0 FOR SHARE")
            .bind(w).bind(choice.environment_version_id.to_string()).fetch_optional(&mut *db).await?.ok_or(INVALID)?;
        // Check both the source document and its compiled adapter snapshot. Matching a public
        // environment ID alone would not detect a changed draft or a different authentication
        // configuration.
        let content: Value = row.try_get("content")?;
        checked(
            editor_hash(&content) == row.try_get::<Vec<u8>, _>("document_hash")?,
            CONFLICT,
        )?;
        let adapters = pins(db, w, &self.wid, &content, false).await?;
        let frozen: Value = serde_json::from_str(row.try_get("source")?).map_err(|_| CONFLICT)?;
        checked(
            frozen["authAdapters"] == json!(adapters)
                && frozen["sourceHash"] == hex::encode(row.try_get::<Vec<u8>, _>("source_hash")?),
            CONFLICT,
        )?;
        let env = &content["document"];
        let doc = &self.source["assets"][0]["document"];
        let role = env["roles"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .find(|role| {
                role["roleKey"].as_str() == override_role.or_else(|| doc["roleKey"].as_str())
            })
            .ok_or(INVALID)?;
        // A suite role override can omit an unambiguous identity. A normal case row must supply its own
        // choice and cannot inherit a fixture principal.
        let identity = if override_role.is_some() && choice.identity.is_empty() {
            single_id(role).ok_or(INVALID)?
        } else {
            &choice.identity
        };
        let primary = authorize(db, w, role, identity).await?;
        let mut secrets = vec![pin(role)];
        // Expose only the selected business role and identity in the execution environment. The full
        // authorized environment can contain roles unrelated to this job.
        let mut scope = env.clone();
        scope["roles"] = json!([role]);
        scope["roles"][0]["allowedIdentityIds"] = json!([identity]);
        let fixture = if doc.get("fixtureVersionId").is_some() {
            // Fixture setup has its own destination and credential. Require a separate secret version
            // before binding it, even when both roles use the same adapter implementation.
            let target = env.get("fixtureIdentity").ok_or(INVALID)?;
            checked(
                env["fixtureBaseURL"].is_string()
                    && target["secretVersionId"] != role["secretVersionId"],
                INVALID,
            )?;
            let identity = choice
                .fixture_identity
                .as_deref()
                .or_else(|| single_id(target))
                .ok_or(INVALID)?;
            let grant = authorize(db, w, target, identity).await?;
            scope["fixtureIdentity"]["allowedIdentityIds"] = json!([identity]);
            secrets.push(pin(target));
            Some(grant)
        } else {
            checked(choice.fixture_identity.is_none(), INVALID)?;
            // Strip fixture configuration from jobs without fixture steps. An unused environment
            // capability should not become an execution input simply because another case needs it.
            let scoped = scope.as_object_mut().ok_or(INVALID)?;
            scoped.remove("fixtureIdentity");
            scoped.remove("fixtureBaseURL");
            None
        };
        let execution = json!({
            "schemaVersion": "1.0",
            "workspaceId": self.wid,
            "runId": run,
            "assetSourceHash": self.source["sourceHash"],
            "environmentVersionId": choice.environment_version_id,
            "environment": scope,
            "roleKey": role["roleKey"],
            "browser": "chromium",
            "secretVersions":secrets,
            "attemptNo":1,"caseVersionId":self.public,"authAdapters":adapters});
        let mut context = json!({"identity":identity,"execution":execution});
        files::bind(db, w, &self.source, &mut context).await?;
        Ok(Binding {
            case: self.version,
            env: row.try_get("id")?,
            primary,
            fixture,
            context,
        })
    }
}
impl Case {
    /// Derive isolation from the individual job so two rows of the same run cannot share a namespace.
    /// Preserve the compiled data bindings while installing this row's runtime variables.
    fn initialize(
        &self,
        execution: &mut Value,
        job: &str,
        variables: &serde_json::Map<String, Value>,
    ) {
        let doc = &self.source["assets"][0]["document"];
        execution["caseExecutionId"] = json!(job);
        execution["namespace"] = json!(format!("run_{job}"));
        execution["variables"] = json!(variables);
        if let Some(bindings) = doc.get("datasetBindings") {
            execution["datasetBindings"] = bindings.clone();
        }
    }
    /// Complete one cloned binding using only the dataset version in the frozen source. Select by the
    /// stable row key, never by a position that can change with filtering or ordering.
    fn apply(&self, binding: &mut Binding, choice: Selection, job: &str) -> Result<()> {
        let doc = &self.source["assets"][0]["document"];
        let execution = &mut binding.context["execution"];
        self.initialize(execution, job, &choice.variables);
        if let Some(vid) = doc.get("datasetVersionId") {
            let dataset = self.source["assets"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .find(|item| item["versionId"] == *vid && item["kind"] == "DATASET")
                .ok_or(INVALID)?;
            let key = choice.row_key.ok_or(INVALID)?;
            let dataset = &dataset["document"];
            // Static datasets can carry rows directly or under a source object. Both encodings must
            // produce the same execution projection, and an unavailable row set cannot be replaced with
            // live data here.
            let rows = dataset["rows"]
                .as_array()
                .or_else(|| dataset["source"]["rows"].as_array())
                .ok_or(INVALID)?;
            let data = rows.iter().find(|r| r["key"] == key).ok_or(INVALID)?;
            execution["dataRow"] = json!({"key":key,"values":data["values"]});
            execution["datasetVersionId"] = vid.clone();
        } else {
            checked(choice.row_key.is_none(), INVALID)?
        }
        checked(binding.context.to_string().len() <= 131072, INVALID)
    }
}
impl Binding {
    /// Store the final context digest alongside its exact relational grants. The caller must already
    /// have inserted the job on this transaction, including any operator-selected file substitutions.
    async fn persist(self, db: &mut Db, w: i64, uid: i64, job: i64) -> Result<()> {
        query("INSERT INTO veriq_execution_bindings(workspace_id,job_id,case_version,environment_version,\
                adapter_version,credential_version,identity_hash,context_hash,created_by,updated_by)
            VALUES(?,?,?,?,?,?,?,?,?,?)")
            .bind(w)
            .bind(job)
            .bind(self
                .case)
            .bind(self
                .env)
            .bind(self
                .primary
                .adapter)
            .bind(self
                .primary
                .credential)
            .bind(self
                .primary
                .identity)
            .bind(editor_hash(&self.context)).bind(uid).bind(uid).execute(&mut *db).await?;
        // A fixture and the primary operation can have different credential lifetimes. Record the
        // second binding explicitly so later checks can invalidate either independently.
        if let Some(f) = self.fixture {
            query("INSERT INTO veriq_fixture_bindings(workspace_id,job_id,adapter_version,credential_version,\
                    identity_hash,created_by,updated_by)
                VALUES(?,?,?,?,?,?,?)")
                .bind(w)
                .bind(job)
                .bind(f
                    .adapter)
                .bind(f
                    .credential)
                .bind(f
                    .identity)
                .bind(uid)
                .bind(uid)
                .execute(db).await?;
        }
        Ok(())
    }
}

/// One prepared matrix entry. Insert its payload and persist its bindings in the same transaction.
/// Callers must keep the original ordering when assigning matrix indexes.
pub struct Job {
    /// Use the resolved job publication, which may be a suite member rather than the submitted root.
    pub publication: i64,
    /// Use this public job ID for insertion because the execution namespace already incorporates it.
    pub id: String,
    data: Value,
    binding: Option<Binding>,
}
impl Job {
    /// Borrow the complete execution context for an editor job or the original matrix data for an
    /// ordinary script. Apply any permitted file overrides before reading this payload.
    pub fn payload(&self) -> &Value {
        self.binding.as_ref().map_or(&self.data, |b| &b.context)
    }
    /// Attach the prepared grants to the inserted job's internal primary key. Jobs without an editor
    /// context require no additional binding rows.
    pub async fn persist(self, db: &mut Db, w: i64, uid: i64, pk: i64) -> Result<()> {
        if let Some(binding) = self.binding {
            binding.persist(db, w, uid, pk).await?;
        }
        Ok(())
    }
}

/// Prepare a complete run matrix under one workspace transaction. Suite publications expand through
/// their own resolver. Reuse resolved credentials only within this invocation and keep every resulting
/// job's mutable data independent.
pub async fn prepare(
    db: &mut Db,
    w: i64,
    publication: i64,
    run: &str,
    matrix: &Value,
) -> Result<Vec<Job>> {
    let rows = matrix.as_array().ok_or(INVALID)?;
    checked((1..=100).contains(&rows.len()), INVALID)?;
    let case = load(db, w, publication).await?;
    if let Some(suite) = &case
        && suite.source["assets"][0]["kind"] == "SUITE"
    {
        return suite::expand(db, w, run, suite, rows).await;
    }
    // Share the environment lookup across matching rows in this one run. Reusing this cache between
    // triggers would bypass current credential and resource checks.
    let mut cache = BTreeMap::new();
    let mut jobs = Vec::with_capacity(rows.len());
    for data in rows {
        let id = Uuid::new_v4().to_string();
        let Some(case) = &case else {
            jobs.push(Job {
                publication,
                id,
                data: data.clone(),
                binding: None,
            });
            continue;
        };
        let choice: Selection = serde_json::from_value(data.clone()).map_err(|_| INVALID)?;
        checked(
            !choice.identity.trim().is_empty() && choice.identity.chars().count() <= 100,
            INVALID,
        )?;
        // Include both principal choices in cache identity. Variables and row keys are excluded because
        // they are applied to the cloned binding below, after authority has been resolved.
        let key = (
            choice.environment_version_id,
            choice.identity.clone(),
            choice.fixture_identity.clone(),
        );
        let mut binding = match cache.entry(key) {
            std::collections::btree_map::Entry::Vacant(v) => v
                .insert(case.resolve(db, w, run, &choice, None).await?)
                .clone(),
            std::collections::btree_map::Entry::Occupied(v) => v.get().clone(),
        };
        // Apply row-local changes only after cloning the cached value. A previous row's dataset
        // selection or execution namespace must never seed the next job.
        case.apply(&mut binding, choice, &id)?;
        jobs.push(Job {
            publication,
            id,
            data: Value::Null,
            binding: Some(binding),
        });
    }
    Ok(jobs)
}
