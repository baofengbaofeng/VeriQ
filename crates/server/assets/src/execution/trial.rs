//! A trial uses one selected device and a managed validation. Only its
//! environment and dependencies have published versions.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Trial {
    pub draft_validation_job_id: Uuid,
    pub runtime_ids: [Uuid; 1],
    environment_version_id: Uuid,
    role_keys: [String; 1],
    browsers: [String; 1],
    variables: serde_json::Map<String, Value>,
    #[serde(default, deserialize_with = "required_when_present")]
    data_row_keys: Option<Vec<String>>,
}

impl Trial {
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
            (_, Some(keys)) => keys.into_iter().map(Some).collect(),
            _ => vec![None],
        };
        let choice = Selection {
            environment_version_id: self.environment_version_id,
            identity: String::new(),
            fixture_identity: None,
            variables: self.variables,
            row_key: None,
        };
        let template = case.resolve(db, w, run, &choice, Some(role)).await?;
        for (index, row_key) in rows.into_iter().enumerate() {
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
            binding.persist(db, w, uid, pk).await?;
        }
        Ok(())
    }
}
