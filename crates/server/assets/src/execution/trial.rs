//! A trial uses one selected device and a managed validation. Only its
//! environment and dependencies have published versions.
use super::*;

/// Select one managed validation and one execution target. The fixed-length arrays preserve the run form
/// wire format but rule out a device, browser or role matrix at deserialization time. Only dataset rows
/// can fan out into multiple jobs.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Trial {
    /// Public compilation identifier used to locate the requesting actor’s validation receipt. The
    /// server must also match that receipt to the current draft snapshot.
    pub draft_validation_job_id: Uuid,
    /// The selected device must still permit managed runs and credential delivery when the run is
    /// created.
    pub runtime_ids: [Uuid; 1],
    environment_version_id: Uuid,
    role_keys: [String; 1],
    browsers: [String; 1],
    variables: serde_json::Map<String, Value>,
    // Omitting the selection delegates expansion to the frozen dataset. An explicit null would be
    // ambiguous with a caller attempting to clear a previous selection.
    #[serde(default, deserialize_with = "required_when_present")]
    data_row_keys: Option<Vec<String>>,
}

impl Trial {
    /// Check the form before accessing a validation receipt. A valid form still needs a matching case
    /// role and, for explicit keys, a matching frozen dataset. Duplicate keys would otherwise repeat a
    /// row under different job IDs.
    /// The deserializer checks cardinality and nullability before the domain checks for repeated keys.
    /// ```
    /// use serde_json::{from_value, json};
    /// use veriq_assets::execution::trial::Trial;
    /// let mut form = json!({
    ///     "draftValidationJobId": "2ff19acd-31e3-49cc-a41c-1657ddc20f52",
    ///     "runtimeIds": ["09d52ca5-cdfb-40d2-92be-69a2ac21d26e"],
    ///     "environmentVersionId": "9359cba8-684a-43b5-b4c2-10ffce822a50",
    ///     "roleKeys": ["REVIEWER"], "browsers": ["chromium"], "variables": {}
    /// });
    /// assert!(from_value::<Trial>(form.clone())?.validate().is_ok());
    /// form["dataRowKeys"] = json!(null);
    /// assert!(from_value::<Trial>(form.clone()).is_err());
    /// form["dataRowKeys"] = json!(["west", "west"]);
    /// assert!(from_value::<Trial>(form.clone())?.validate().is_err());
    /// form["dataRowKeys"] = json!(["west", "east"]);
    /// assert!(from_value::<Trial>(form.clone())?.validate().is_ok());
    /// form["browsers"] = json!(["chromium", "chromium"]);
    /// assert!(from_value::<Trial>(form).is_err());
    /// # Ok::<(), serde_json::Error>(())
    /// ```
    pub fn validate(&self) -> Result<()> {
        checked(
            !self.draft_validation_job_id.is_nil()
                && !self.runtime_ids[0].is_nil()
                && !self.environment_version_id.is_nil()
                && self.browsers[0] == "chromium"
                && !self.role_keys[0].trim().is_empty()
                && self.role_keys[0].chars().count() <= 100
                && self.data_row_keys.as_ref().is_none_or(|keys| {
                    (1..=100).contains(&keys.len())
                        && keys
                            .iter()
                            .all(|k| !k.trim().is_empty() && k.chars().count() <= 100)
                        && keys.iter().collect::<BTreeSet<_>>().len() == keys.len()
                }),
            INVALID,
        )
    }

    /// Expand a previously authorized trial in the transaction that created its run. Pass the locked
    /// snapshot input as the source, with the public run ID for the execution context and the internal
    /// key for job ownership. Roll back the complete transaction on any error, including a failure on a
    /// later row.
    pub async fn enqueue(
        self,
        db: &mut Db,
        w: i64,
        uid: i64,
        run: &str,
        run_id: i64,
        source: Value,
    ) -> Result<()> {
        self.validate()?;
        let asset = &source["assets"][0];
        let role = &self.role_keys[0];
        checked(
            asset["kind"] == "CASE" && asset["document"]["roleKey"] == *role,
            INVALID,
        )?;
        // The candidate has a public version identifier in the snapshot but no published case row.
        // Leave the relational version absent so the binding cannot be mistaken for a published case.
        let case = Case {
            version: None,
            wid: source["workspaceId"].as_str().ok_or(INVALID)?.into(),
            public: asset["versionId"].as_str().ok_or(INVALID)?.into(),
            source,
        };
        let rows = match (
            case.source["assets"][0]["document"].get("datasetVersionId"),
            self.data_row_keys,
        ) {
            // Use the dataset embedded in this snapshot and preserve its row order. Reading a newer
            // table here could change both the number of jobs and the values in the approved draft.
            (Some(version), None) => {
                let table = case.source["assets"]
                    .as_array()
                    .ok_or(INVALID)?
                    .iter()
                    .find(|item| item["versionId"] == *version && item["kind"] == "DATASET")
                    .ok_or(INVALID)?;
                let dataset = &table["document"];
                let rows = dataset["rows"]
                    .as_array()
                    .or_else(|| dataset["source"]["rows"].as_array())
                    .ok_or(INVALID)?;
                checked((1..=100).contains(&rows.len()), INVALID)?;
                rows.iter()
                    .map(|v| v["key"].as_str().map(|k| Some(k.to_owned())).ok_or(INVALID))
                    .collect::<Result<Vec<_>>>()?
            }
            // Preserve the operator’s order. Applying a row below checks that each key exists and that
            // the case actually uses a dataset.
            (_, Some(keys)) => keys.into_iter().map(Some).collect(),
            _ => vec![None],
        };
        // The trial form names a role, without an identity picker. Resolution must find an unambiguous
        // authorized identity before creating the first job.
        let choice = Selection {
            environment_version_id: self.environment_version_id,
            identity: String::new(),
            fixture_identity: None,
            variables: self.variables,
            row_key: None,
        };
        let template = case.resolve(db, w, run, &choice, Some(role)).await?;
        for (index, row_key) in rows.into_iter().enumerate() {
            // Share the resolved version pins across the trial but isolate each row’s values, namespace
            // and context digest. The matrix position follows selection order even if jobs later finish
            // out of order.
            let mut binding = template.clone();
            let job = Uuid::new_v4().to_string();
            case.apply(
                &mut binding,
                Selection {
                    row_key,
                    ..choice.clone()
                },
                &job,
            )?;
            let pk=query("INSERT INTO veriq_jobs(workspace_id,public_id,run_id,matrix_index,payload,state,debug,\
                    created_by) VALUES(?,?,?,?,?,'QUEUED',1,?)")
                .bind(w)
                .bind(job)
                .bind(run_id)
                .bind(index as i32)
                .bind(&binding
                    .context)
                .bind(uid)
                .execute(&mut *db).await?
                .last_insert_id() as i64;
            // The binding references the database key just allocated for this row. A queued job without
            // its corresponding authorization record must never become visible to workers.
            binding.persist(db, w, uid, pk).await?;
        }
        Ok(())
    }
}
