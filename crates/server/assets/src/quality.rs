//! Manual outcomes and defect lineage remain independent of device execution state.
//! Every observation belongs to a frozen instruction and a currently authorized assignee.

use super::*;
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Step {
    instruction: String,
    expected: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Assignment {
    publication_id: Option<Uuid>,
    assignee_id: Uuid,
    title: String,
    steps: Vec<Step>,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
enum Outcome {
    Passed,
    Failed,
    Blocked,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Record {
    id: Uuid,
    expected_revision: i64,
    index: usize,
    outcome: Outcome,
    observation: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Defect {
    title: String,
    manual_id: Option<Uuid>,
    attempt_id: Option<Uuid>,
    #[serde(default)]
    attachments: Vec<import::File>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Retest {
    id: Uuid,
    expected_revision: i64,
    manual_id: Option<Uuid>,
    attempt_id: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Dashboard {
    days: Option<i64>,
}

struct Execution {
    manual: Option<i64>,
    attempt: Option<i64>,
    publication: Option<i64>,
    outcome: String,
}

impl Execution {
    fn failed(&self) -> bool {
        matches!(self.outcome.as_str(), "FAILED" | "BLOCKED" | "ERROR")
    }
}

fn terminal(count: usize, observations: &Value) -> Result<&'static str> {
    // A blocker can prevent later steps from being attempted. Keep those
    // steps unrecorded, and never mask an already observed failure.
    let (mut failed, mut blocked, mut missing) = (false, false, false);
    for i in 0..count {
        match observations[i.to_string()]["outcome"].as_str() {
            Some("FAILED") => failed = true,
            Some("BLOCKED") => blocked = true,
            Some("PASSED") => {}
            None => missing = true,
            _ => return Err(INVALID),
        }
    }
    if missing && !blocked {
        return Err(conflict("INCOMPLETE_MANUAL_TEST"));
    }
    Ok(if failed {
        "FAILED"
    } else if blocked {
        "BLOCKED"
    } else {
        "PASSED"
    })
}

/// Create a basic assignment after the caller has authorized and locked its optional source links.
pub async fn create_assignment(
    tx: &mut MySqlConnection,
    workspace: i64,
    actor: i64,
    input: Value,
) -> Result<Value> {
    Context {
        tx,
        workspace,
        actor,
    }
    .create_assignment(parse(input)?)
    .await
}

impl Context<'_> {
    pub(super) async fn assign(&mut self, request: Assignment) -> Result<Value> {
        if request.publication_id.is_none() {
            return Err(INVALID);
        }
        self.create_assignment(request).await
    }
    async fn create_assignment(&mut self, request: Assignment) -> Result<Value> {
        readable(&request.title, 200)?;
        if !(1..=200).contains(&request.steps.len()) {
            return Err(INVALID);
        }
        for step in &request.steps {
            readable(&step.instruction, 4096)?;
            readable(&step.expected, 4096)?;
        }
        let publication = match request.publication_id {
            Some(id) => Some(self.publication(id).await?),
            None => None,
        };
        let assignee: i64 = sqlx::query_scalar(
            "SELECT a.id FROM veriq_accounts a
            JOIN veriq_effective_memberships m ON m.account_id=a.id WHERE m.workspace_id=? AND a.public_id=?
            AND a.deleted=0 AND m.deleted=0 AND NOT EXISTS(SELECT 1 FROM veriq_account_security sec WHERE \
                    sec.account_id=a.id AND sec.disabled=1 FOR SHARE) AND JSON_CONTAINS(m.permissions,\
                    JSON_QUOTE('execute')) FOR SHARE",
        )
        .bind(self.workspace)
        .bind(request.assignee_id.to_string())
        .fetch_one(&mut *self.tx)
        .await?;
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO veriq_manual_tests (workspace_id,public_id,publication_id,assignee_id,title,
            revision,steps,observations,created_by,updated_by) VALUES (?,?,?,?,?,1,?,JSON_OBJECT(),?,?)")
            .bind(self.workspace).bind(id.to_string()).bind(publication).bind(assignee)
            .bind(request.title).bind(json!(request.steps)).bind(self.actor).bind(self.actor)
            .execute(&mut *self.tx).await?;
        Ok(json!({"id":id,"revision":1}))
    }

    async fn assignment(&mut self, id: Uuid, expected: i64) -> Result<(i64, usize, Value)> {
        let row = sqlx::query(
            "SELECT id,assignee_id,revision,steps,observations,outcome
            FROM veriq_manual_tests WHERE workspace_id=? AND public_id=? AND deleted=0 FOR UPDATE",
        )
        .bind(self.workspace)
        .bind(id.to_string())
        .fetch_one(&mut *self.tx)
        .await?;
        if row.try_get::<i64, _>("assignee_id")? != self.actor {
            return Err(FORBIDDEN);
        }
        if row.try_get::<i64, _>("revision")? != expected {
            return Err(STALE);
        }
        if row.try_get::<Option<String>, _>("outcome")?.is_some() {
            return Err(conflict("MANUAL_TERMINAL"));
        }
        let steps = row.try_get::<Value, _>("steps")?;
        Ok((
            row.try_get("id")?,
            steps.as_array().ok_or(INVALID)?.len(),
            row.try_get("observations")?,
        ))
    }

    pub(super) async fn record(&mut self, request: Record) -> Result<Value> {
        if request.observation.is_empty() {
            if request.outcome != Outcome::Passed {
                return Err(INVALID);
            }
        } else {
            readable(&request.observation, 8000)?;
        }
        let (internal, count, mut observations) = self
            .assignment(request.id, request.expected_revision)
            .await?;
        if request.index >= count {
            return Err(INVALID);
        }
        observations[request.index.to_string()] =
            json!({"outcome":request.outcome,"observation":request.observation});
        sqlx::query(
            "UPDATE veriq_manual_tests SET observations=?,revision=revision+1,updated_by=? WHERE id=?",
        )
        .bind(observations)
        .bind(self.actor)
        .bind(internal)
        .execute(&mut *self.tx)
        .await?;
        Ok(json!({"id":request.id,"revision":request.expected_revision+1}))
    }

    pub(super) async fn complete(&mut self, request: Change) -> Result<Value> {
        let (internal, count, observations) = self
            .assignment(request.id, request.expected_revision)
            .await?;
        let outcome = terminal(count, &observations)?;
        sqlx::query(
            "UPDATE veriq_manual_tests SET outcome=?,revision=revision+1,updated_by=? WHERE id=?",
        )
        .bind(outcome)
        .bind(self.actor)
        .bind(internal)
        .execute(&mut *self.tx)
        .await?;
        Ok(json!({"id":request.id,"revision":request.expected_revision+1,"outcome":outcome}))
    }

    pub(super) async fn manual(&mut self, request: Id) -> Result<Value> {
        Ok(sqlx::query_scalar("SELECT JSON_OBJECT('id',m.public_id,'title',m.title,'revision',m.revision,
            'steps',m.steps,'observations',m.observations,'assigneeId',a.public_id,'outcome',m.outcome,
            'publicationId',p.public_id) FROM veriq_manual_tests m JOIN veriq_accounts a ON a.id=m.assignee_id
            LEFT JOIN veriq_publications p ON p.id=m.publication_id WHERE m.workspace_id=? AND m.public_id=? \
                AND m.deleted=0")
            .bind(self.workspace).bind(request.id.to_string()).fetch_one(&mut *self.tx).await?)
    }

    pub(super) async fn cases(&mut self, page: Page, manual: bool) -> Result<Value> {
        let query = if manual {
            "SELECT JSON_OBJECT('id',public_id,'title',title,'revision',revision,'outcome',outcome)
            FROM veriq_manual_tests WHERE workspace_id=? AND deleted=0 AND LOCATE(LOWER(?),LOWER(title))>0
            ORDER BY id DESC LIMIT ? OFFSET ?"
        } else {
            "SELECT JSON_OBJECT('id',public_id,'title',title,'revision',revision,'state',state)
            FROM veriq_defects WHERE workspace_id=? AND deleted=0 AND LOCATE(LOWER(?),LOWER(title))>0
            ORDER BY id DESC LIMIT ? OFFSET ?"
        };
        let count = if manual {
            "SELECT COUNT(*) FROM veriq_manual_tests WHERE workspace_id=? AND deleted=0 AND LOCATE(LOWER(?),\
                    LOWER(title))>0"
        } else {
            "SELECT COUNT(*) FROM veriq_defects WHERE workspace_id=? AND deleted=0 AND LOCATE(LOWER(?),LOWER(title))>0"
        };
        let total: i64 = sqlx::query_scalar(count)
            .bind(self.workspace)
            .bind(&page.q)
            .fetch_one(&mut *self.tx)
            .await?;
        let items: Vec<Value> = sqlx::query_scalar(query)
            .bind(self.workspace)
            .bind(&page.q)
            .bind(page.size)
            .bind(page.offset()?)
            .fetch_all(&mut *self.tx)
            .await?;
        Ok(json!({"items":items,"page":page.page,"size":page.size,"total":total}))
    }

    async fn execution(
        &mut self,
        manual: Option<Uuid>,
        attempt: Option<Uuid>,
    ) -> Result<Execution> {
        let (query,id)=match (manual,attempt){
            (Some(id),None)=>("SELECT id,publication_id,outcome FROM veriq_manual_tests WHERE workspace_id=?
                AND public_id=? AND deleted=0 AND outcome IS NOT NULL",id),
            (None,Some(id))=>("SELECT a.id,j.publication_id,a.outcome FROM veriq_attempts a JOIN veriq_jobs j
                ON a.job_id=j.id AND a.workspace_id=j.workspace_id
                WHERE a.workspace_id=? AND a.public_id=? AND j.debug=0 AND a.deleted=0 AND j.deleted=0
                AND a.evidence NOT IN ('RETIRING','RETIRED') AND a.outcome IN ('PASSED','ERROR','FAILED') FOR \
                    SHARE",id),
            _=>return Err(INVALID),
        };
        let (internal, publication, outcome): (i64, Option<i64>, String) = sqlx::query_as(query)
            .bind(self.workspace)
            .bind(id.to_string())
            .fetch_one(&mut *self.tx)
            .await?;
        Ok(Execution {
            manual: manual.map(|_| internal),
            attempt: attempt.map(|_| internal),
            publication,
            outcome,
        })
    }

    pub(super) async fn open(&mut self, request: Defect) -> Result<Value> {
        self.register(
            request.title,
            request.manual_id,
            request.attempt_id,
            Attachments::prepare(request.attachments)?,
        )
        .await
    }
    async fn register(
        &mut self,
        title: String,
        manual: Option<Uuid>,
        attempt: Option<Uuid>,
        files: Attachments,
    ) -> Result<Value> {
        readable(&title, 200)?;
        let source = self.execution(manual, attempt).await?;
        if !source.failed() {
            return Err(conflict("FAILURE_REQUIRED"));
        }
        let id = Uuid::new_v4();
        let internal = sqlx::query(
            "INSERT INTO veriq_defects
            (workspace_id,public_id,manual_id,attempt_id,title,revision,state,created_by,updated_by)
            VALUES (?,?,?,?,?,1,'OPEN',?,?)",
        )
        .bind(self.workspace)
        .bind(id.to_string())
        .bind(source.manual)
        .bind(source.attempt)
        .bind(title)
        .bind(self.actor)
        .bind(self.actor)
        .execute(&mut *self.tx)
        .await?
        .last_insert_id();
        for (name, content) in files.0 {
            sqlx::query("INSERT INTO veriq_defect_attachments
                (workspace_id,public_id,defect_id,filename,content,created_by,updated_by) VALUES (?,?,?,?,?,?,?)")
                .bind(self.workspace).bind(Uuid::new_v4().to_string()).bind(internal).bind(name)
                .bind(content).bind(self.actor).bind(self.actor).execute(&mut *self.tx).await?;
        }
        Ok(json!({"id":id,"revision":1,"state":"OPEN"}))
    }

    pub(super) async fn retest(&mut self, request: Retest) -> Result<Value> {
        let (internal, _, passed) = self.verify_retest(&request, false).await?;
        let state = if passed { "CLOSED" } else { "OPEN" };
        sqlx::query("UPDATE veriq_defects SET state=?,revision=revision+1,updated_by=? WHERE id=?")
            .bind(state)
            .bind(self.actor)
            .bind(internal)
            .execute(&mut *self.tx)
            .await?;
        Ok(json!({"id":request.id,"state":state,"revision":request.expected_revision+1}))
    }

    async fn verify_retest(&mut self, request: &Retest, console: bool) -> Result<(i64, i64, bool)> {
        let row = sqlx::query(
            "SELECT d.id,d.revision,d.state,d.manual_id,d.attempt_id,
            COALESCE(m.publication_id,j.publication_id) AS publication FROM veriq_defects d
            LEFT JOIN veriq_manual_tests m ON m.id=d.manual_id LEFT JOIN veriq_attempts a ON a.id=d.attempt_id
            LEFT JOIN veriq_jobs j ON j.id=a.job_id
            WHERE d.workspace_id=? AND d.public_id=? AND d.deleted=0 FOR UPDATE",
        )
        .bind(self.workspace)
        .bind(request.id.to_string())
        .fetch_one(&mut *self.tx)
        .await?;
        if row.try_get::<i64, _>("revision")? != request.expected_revision {
            return Err(STALE);
        }
        if !console
            && (row.try_get::<String, _>("state")? != "OPEN"
                || sqlx::query(
                    "SELECT id FROM veriq_defect_details WHERE workspace_id=? AND defect_id=? FOR SHARE",
                )
                .bind(self.workspace)
                .bind(row.try_get::<i64, _>("id")?)
                .fetch_optional(&mut *self.tx)
                .await?
                .is_some())
        {
            return Err(conflict("DEFECT_CLOSED"));
        }
        let execution = self
            .execution(request.manual_id, request.attempt_id)
            .await?;
        let same_channel = match (execution.manual, execution.attempt) {
            (Some(id), _) => row
                .try_get::<Option<i64>, _>("manual_id")?
                .is_some_and(|v| id > v),
            (_, Some(id)) => row
                .try_get::<Option<i64>, _>("attempt_id")?
                .is_some_and(|v| id > v),
            _ => false,
        };
        if !same_channel || row.try_get::<Option<i64>, _>("publication")? != execution.publication {
            return Err(conflict("RETEST_MISMATCH"));
        }
        if let Some(retest) = execution.manual {
            // An unlinked or unrelated passing assignment must not close a defect.
            let original: i64 = row.try_get("manual_id")?;
            let valid:i64=sqlx::query_scalar("SELECT IF(EXISTS(SELECT 1 FROM veriq_manual_sources WHERE \
                    workspace_id=? AND manual_id=?),
                EXISTS(SELECT 1 FROM veriq_manual_sources WHERE workspace_id=? AND manual_id=? AND parent_id=?),1)")
                .bind(self.workspace).bind(original).bind(self.workspace).bind(retest).bind(original)
                .fetch_one(&mut *self.tx).await?;
            if valid != 1 {
                return Err(conflict("RETEST_MISMATCH"));
            }
        }
        let internal: i64 = row.try_get("id")?;
        let state = execution.outcome == "PASSED";
        if console
            && let Some(existing) = sqlx::query_scalar(
                "SELECT id FROM veriq_retests WHERE workspace_id=? \
                AND defect_id=? AND deleted=0 AND (manual_id=? OR attempt_id=?) FOR SHARE",
            )
            .bind(self.workspace)
            .bind(internal)
            .bind(execution.manual)
            .bind(execution.attempt)
            .fetch_optional(&mut *self.tx)
            .await?
        {
            return Ok((internal, existing, state));
        }
        let result = sqlx::query(
            "INSERT INTO veriq_retests
            (workspace_id,public_id,defect_id,manual_id,attempt_id,outcome,created_by,updated_by)
            VALUES (?,?,?,?,?,?,?,?)",
        )
        .bind(self.workspace)
        .bind(Uuid::new_v4().to_string())
        .bind(internal)
        .bind(execution.manual)
        .bind(execution.attempt)
        .bind(execution.outcome)
        .bind(self.actor)
        .bind(self.actor)
        .execute(&mut *self.tx)
        .await?;
        Ok((internal, result.last_insert_id() as i64, state))
    }
    pub(super) async fn defect(&mut self, request: Id) -> Result<Value> {
        let (internal,mut result):(i64,Value)=sqlx::query_as("SELECT d.id,JSON_OBJECT('id',d.public_id,
            'title',d.title,'state',d.state,'revision',d.revision,'manualId',m.public_id,'attemptId',a.public_id)
            FROM veriq_defects d LEFT JOIN veriq_manual_tests m ON m.id=d.manual_id LEFT JOIN veriq_attempts a \
                ON a.id=d.attempt_id
            WHERE d.workspace_id=? AND d.public_id=? AND d.deleted=0")
            .bind(self.workspace).bind(request.id.to_string()).fetch_one(&mut *self.tx).await?;
        result["retests"] = Value::Array(
            sqlx::query_scalar(
                "SELECT JSON_OBJECT('id',r.public_id,
            'manualId',m.public_id,'attemptId',a.public_id,'outcome',r.outcome) FROM veriq_retests r
            LEFT JOIN veriq_manual_tests m ON m.id=r.manual_id LEFT JOIN veriq_attempts a ON a.id=r.attempt_id
            WHERE r.workspace_id=? AND r.defect_id=? ORDER BY r.id",
            )
            .bind(self.workspace)
            .bind(internal)
            .fetch_all(&mut *self.tx)
            .await?,
        );
        result["attachments"] = Value::Array(
            sqlx::query_scalar(
                "SELECT JSON_OBJECT('id',public_id,
            'name',filename,'size',OCTET_LENGTH(content)) FROM veriq_defect_attachments
            WHERE workspace_id=? AND defect_id=? AND deleted=0 ORDER BY id",
            )
            .bind(self.workspace)
            .bind(internal)
            .fetch_all(&mut *self.tx)
            .await?,
        );
        Ok(result)
    }

    pub(super) async fn dashboard(&mut self, request: Dashboard) -> Result<Value> {
        let days = request.days.unwrap_or(30);
        if !(1..=366).contains(&days) {
            return Err(INVALID);
        }
        let now: time::PlainDateTime = sqlx::query_scalar("SELECT UTC_TIMESTAMP(6)")
            .fetch_one(&mut *self.tx)
            .await?;
        let start = now.date() - time::Duration::days(days - 1);
        let outcomes =
            json!({"PENDING":0,"PASSED":0,"FAILED":0,"ERROR":0,"CANCELLED":0,"INCOMPLETE":0});
        let empty = json!({
            "manual":{"PENDING":0,"PASSED":0,"FAILED":0,"BLOCKED":0},
            "automated":outcomes,"debug":outcomes,
            "defects":{"OPEN":0,"IN_PROGRESS":0,"READY_FOR_RETEST":0,"CLOSED":0}
        });
        let mut buckets: BTreeMap<_, _> = (0..days)
            .map(|i| ((start + time::Duration::days(i)).to_string(), empty.clone()))
            .collect();
        let mut totals = empty;
        let queries=[
            ("manual","SELECT 0,DATE(created_at),COALESCE(outcome,'PENDING'),COUNT(*) FROM veriq_manual_tests
                WHERE workspace_id=? AND created_at BETWEEN ? AND ? AND deleted=0 GROUP BY 1,2,3"),
            ("defects","SELECT 0,DATE(created_at),state,COUNT(*) FROM veriq_defects
                WHERE workspace_id=? AND created_at BETWEEN ? AND ? AND deleted=0 GROUP BY 1,2,3"),
            ("automated","SELECT CAST(j.debug AS SIGNED),DATE(a.created_at),COALESCE(a.outcome,'PENDING'),\
                    COUNT(*) FROM veriq_attempts a
                JOIN veriq_jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id
                WHERE a.workspace_id=? AND a.created_at BETWEEN ? AND ? AND j.deleted=0 AND a.deleted=0 GROUP \
                    BY 1,2,3")
        ];
        for (channel, sql) in queries {
            let counts: Vec<(i64, time::Date, String, i64)> = sqlx::query_as(sql)
                .bind(self.workspace)
                .bind(start)
                .bind(now)
                .fetch_all(&mut *self.tx)
                .await?;
            for (debug, date, outcome, count) in counts {
                let channel = if debug == 0 { channel } else { "debug" };
                buckets.get_mut(&date.to_string()).ok_or(INVALID)?[channel][&outcome] =
                    json!(count);
                totals[channel][&outcome] =
                    json!(totals[channel][&outcome].as_i64().unwrap_or(0) + count);
            }
        }
        let (total,covered):(i64,i64)=sqlx::query_as("SELECT COUNT(*),COUNT(DISTINCT CASE WHEN EXISTS(
            SELECT 1 FROM veriq_case_links l WHERE l.workspace_id=v.workspace_id AND l.version_id=v.id AND l.deleted=0)
            THEN v.id END) FROM veriq_asset_versions v WHERE v.workspace_id=? AND v.kind='REQUIREMENT' AND v.deleted=0
            AND NOT EXISTS(SELECT 1 FROM veriq_asset_versions n WHERE n.workspace_id=v.workspace_id
            AND n.asset_key=v.asset_key AND n.revision>v.revision AND n.deleted=0)")
            .bind(self.workspace).fetch_one(&mut *self.tx).await?;
        Ok(
            json!({"asOf":veriq_clock::stamp(now.assume_utc()),"totals":totals,"days":buckets,
            "requirements":{"total":total,"covered":covered}}),
        )
    }
}

/// Decode each submission once outside the workspace transaction.
pub struct Attachments(Vec<(String, Vec<u8>)>);
impl Attachments {
    pub fn prepare(files: Vec<import::File>) -> Result<Self> {
        if files.len() > 10 {
            return Err(INVALID);
        }
        let mut names = std::collections::BTreeSet::new();
        let mut prepared = Vec::with_capacity(files.len());
        for file in files {
            if !names.insert(file.name.clone()) || file.name.chars().any(char::is_control) {
                return Err(INVALID);
            }
            let bytes = file.bytes()?;
            prepared.push((file.name, bytes));
        }
        Ok(Self(prepared))
    }
    pub fn entries(&self) -> impl Iterator<Item = (&str, &[u8])> {
        self.0
            .iter()
            .map(|(name, data)| (name.as_str(), data.as_slice()))
    }
}
/// Persist decoded files and the original failure together.
pub async fn open_defect(
    tx: &mut MySqlConnection,
    workspace: i64,
    actor: i64,
    title: String,
    manual: Option<Uuid>,
    attempt: Option<Uuid>,
    files: Attachments,
) -> Result<Value> {
    Context {
        tx,
        workspace,
        actor,
    }
    .register(title, manual, attempt, files)
    .await
}
/// Recheck even a previously selected result before closing. Preserve earlier evidence.
pub async fn select_retest(
    tx: &mut MySqlConnection,
    workspace: i64,
    actor: i64,
    input: Value,
) -> Result<(i64, bool)> {
    let (_, id, passed) = Context {
        tx,
        workspace,
        actor,
    }
    .verify_retest(&parse(input)?, true)
    .await?;
    Ok((id, passed))
}

#[cfg(test)]
mod observation_tests {
    use super::*;

    // A blocked step may prevent the rest from running, but does not erase
    // an earlier failure. Exercise both orders and a sparse observation map.
    #[test]
    fn a_blocker_permits_gaps_without_masking_failures() {
        for (left, right, expected) in [
            ("BLOCKED", "FAILED", "FAILED"),
            ("FAILED", "BLOCKED", "FAILED"),
            ("PASSED", "BLOCKED", "BLOCKED"),
        ] {
            let observations = json!({"0":{"outcome":left},"2":{"outcome":right}});
            assert_eq!(terminal(3, &observations), Ok(expected));
        }
        let failed = json!({"0":{"outcome":"FAILED"}});
        assert_eq!(terminal(1, &failed), Ok("FAILED"));
        assert_eq!(
            terminal(2, &failed),
            Err(conflict("INCOMPLETE_MANUAL_TEST"))
        );
        assert_eq!(
            terminal(1, &json!({"0":{"outcome":"PASSED"}})),
            Ok("PASSED")
        );
        assert_eq!(
            terminal(1, &json!({"0":{"outcome":"SKIPPED"}})),
            Err(INVALID)
        );
    }

    #[test]
    fn defect_sources_distinguish_a_failure_from_an_unfinished_or_cancelled_run() {
        for outcome in [
            "FAILED",
            "BLOCKED",
            "ERROR",
            "CANCELLED",
            "PENDING",
            "PASSED",
        ] {
            let source = Execution {
                manual: Some(1),
                attempt: None,
                publication: None,
                outcome: outcome.to_owned(),
            };
            assert_eq!(
                source.failed(),
                !["CANCELLED", "PENDING", "PASSED"].contains(&outcome)
            );
        }
    }

    fn attachment(name: &str) -> import::File {
        import::File {
            name: name.to_owned(),
            data_base64: "QUJD".to_owned(),
        }
    }

    // A rejected batch must not silently retain its valid prefix. Keep
    // display names and decoded bytes in input order, including non-ASCII.
    #[test]
    fn attachment_batches_reject_aliases_and_invalid_payloads() {
        let batch = Attachments::prepare(vec![attachment("图.txt"), attachment("A.txt")]).unwrap();
        assert_eq!(
            batch.entries().collect::<Vec<_>>(),
            [("图.txt", b"ABC".as_slice()), ("A.txt", b"ABC".as_slice())]
        );
        for name in ["first", "line\nbreak", "a/b", "a\\b", ".", "..", " ", "\0"] {
            assert!(Attachments::prepare(vec![attachment("first"), attachment(name)]).is_err());
        }
        for payload in ["", "AA?="] {
            let mut bad = attachment("second");
            bad.data_base64 = payload.to_owned();
            assert!(Attachments::prepare(vec![attachment("first"), bad]).is_err());
        }
        let files = |n| (0..n).map(|i| attachment(&i.to_string())).collect();
        assert_eq!(
            Attachments::prepare(files(10)).unwrap().entries().count(),
            10
        );
        assert!(Attachments::prepare(files(11)).is_err());
    }
}
