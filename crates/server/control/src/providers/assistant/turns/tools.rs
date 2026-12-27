//! The provider can request only bounded, read-only projections. No model-supplied
//! identity, workspace, SQL, file path or write operation enters dispatch.
use super::*;

const FIND: &str = "find_configuration_v1";
const REPORT: &str = "get_run_report_v1";
const STATUS: &str = "get_run_status_v1";
const KINDS: [&str; 8] = [
    "CASE",
    "ELEMENT_CATALOG",
    "ASSERTION",
    "DATASET",
    "FLOW",
    "FIXTURE",
    "SUITE",
    "ENVIRONMENT",
];

pub(super) fn definitions(anthropic: bool, run: bool) -> Value {
    let tool = |name: &str, description: &str, schema: Value| {
        if anthropic {
            json!({"name":name,"description":description,"input_schema":schema})
        } else {
            json!({"type":"function","function":{"name":name,"description":description,"parameters":schema}})
        }
    };
    let mut items = vec![tool(
        FIND,
        "Find current workspace resource names by literal keyword or resource kind. Supply at least one.",
        json!({
            "type": "object",
            "properties": {
                "query": {"type":"string","minLength":1,"maxLength":120},
                "kind": {"type":"string","enum":KINDS}
            },
            "additionalProperties": false
        }),
    )];
    if run {
        for (name, description) in [
            (STATUS, "Read the selected run state and outcome."),
            (REPORT, "Read the selected run case statistics."),
        ] {
            items.push(tool(
                name,
                description,
                json!({"type":"object","properties":{},"additionalProperties":false}),
            ));
        }
    }
    Value::Array(items)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Search {
    #[serde(default, deserialize_with = "required_when_present")]
    query: Option<String>,
    #[serde(default, deserialize_with = "required_when_present")]
    kind: Option<String>,
}
async fn search(db: &mut Db, a: &Access, args: &str) -> Result<Value> {
    let s: Search = serde_json::from_str(args).map_err(|_| INVALID)?;
    checked(s.kind.is_some() || s.query.is_some(), INVALID)?;
    if let Some(kind) = &s.kind {
        checked(KINDS.contains(&kind.as_str()), INVALID)?;
        checked(kind != "ENVIRONMENT" || a.environment, FORBIDDEN)?;
    }
    if let Some(q) = &s.query {
        checked(
            !q.trim().is_empty() && q.chars().count() <= 120 && !q.contains('\0'),
            INVALID,
        )?;
    }
    let rows=query("SELECT kind,LEFT(name,160) label,CAST(COUNT(*) OVER() AS SIGNED) total FROM \
            veriq_authoring_resources r
 WHERE EXISTS(SELECT 1 FROM veriq_authoring_drafts d WHERE d.workspace_id=r.workspace_id AND d.resource_id=r.id \
            AND d.deleted=0) AND workspace_id=? AND deleted=0 AND archived=0 AND (kind<>'ENVIRONMENT' OR ?)
 AND kind IN ('CASE','ELEMENT_CATALOG','ASSERTION','DATASET','FLOW','FIXTURE','SUITE','ENVIRONMENT')
 AND (? IS NULL OR kind=?) AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',resource_key,name)))>0
 ORDER BY created_at DESC,id DESC LIMIT 3")
        .bind(a
     .w)
        .bind(a
     .environment)
        .bind(&s
     .kind)
        .bind(&s
     .kind)
        .bind(s
     .query
     .unwrap_or_default()
     .trim())
        .fetch_all(db).await?;
    let count = rows.first().map_or(0, |row| row.get::<i64, _>("total"));
    let matches: Vec<_> = rows
        .iter()
        .map(|row| json!({"kind":row.get::<String,_>("kind"),"name":row.get::<String,_>("label")}))
        .collect();
    let mut result = json!({"matchCount":count,"matches":matches});
    if let Some(kind) = s.kind {
        result["kind"] = json!(kind);
    }
    Ok(json!({"configurationSearch":result}))
}

#[derive(Default)]
pub(super) struct Invocation {
    pub id: String,
    pub name: String,
    pub args: String,
}
impl Invocation {
    async fn read(&self, db: &mut Db, a: &Access, run: Option<Uuid>) -> Result<Value> {
        checked(self.args.len() <= 2048, INVALID)?;
        match self.name.as_str() {
            FIND => search(db, a, &self.args).await,
            REPORT | STATUS => {
                checked(
                    serde_json::from_str::<Value>(&self.args).ok() == Some(json!({})),
                    INVALID,
                )?;
                let rid = run.ok_or(FORBIDDEN)?;
                let (_, data) = reports::header_view(db, a.w, &rid.to_string()).await?;
                if self.name == REPORT {
                    return Ok(json!({"execution":data["statistics"]}));
                }
                Ok(json!({
                    "summary": data["run"]["outcome"].as_str().unwrap_or(data["run"]["state"].as_str().ok_or(BUSY)?)
                }))
            }
            _ => Err(FORBIDDEN),
        }
    }
    pub(super) async fn execute(
        &self,
        call: &Call,
        r: &Request<'_>,
        progress: &mut Progress,
        key: &str,
    ) -> ModelResult<Value> {
        let name = match self.name.as_str() {
            FIND => FIND,
            REPORT => REPORT,
            STATUS => STATUS,
            _ => "unknown_tool",
        };
        let mut step = json!({"id":id(),"name":name,"status":"RUNNING"});
        progress.emit(call, r, "step", step.clone()).await?;
        r.recheck().await.map_err(|_| "AI_OUTPUT_WITHHELD")?;
        let mut tx = r.app.pool.begin().await.map_err(|_| "UNAVAILABLE")?;
        let grant = call
            .gate(r, &mut tx)
            .await
            .map_err(|_| "AI_OUTPUT_WITHHELD")?;
        let result = self.read(&mut tx, &grant, call.run_id).await;
        tx.commit().await.map_err(|_| "UNAVAILABLE")?;
        let mut result = result.unwrap_or_else(|e| {
            let code = if e.1 == FORBIDDEN.1 {
                "AGENT_TOOL_DENIED"
            } else if e.1 == INVALID.1 {
                "AGENT_TOOL_INPUT"
            } else {
                "AGENT_TOOL_FAILED"
            };
            json!({"errorCode":code})
        });
        context::sanitize(&mut result, key);
        step["status"] = json!(if result.get("errorCode").is_some() {
            "FAILED"
        } else {
            "SUCCEEDED"
        });
        for (k, v) in result
            .as_object()
            .ok_or_else(|| rejected("tool", "result_shape", "AGENT_TOOL_FAILED"))?
        {
            step[k] = v.clone();
        }
        progress.emit(call, r, "step", step.clone()).await?;
        step.as_object_mut()
            .ok_or_else(|| rejected("tool", "result_shape", "AGENT_TOOL_FAILED"))?
            .remove("id");
        progress.steps.push(step);
        Ok(result)
    }
}
