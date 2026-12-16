//! The renderer names a package or a running attempt. Only the host can
//! resolve the authenticated profile and the verified package digest.
use crate::{
    Host, Result, Session, catalog, check,
    ipc::{self, Execution},
};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::WebviewWindow;
use uuid::Uuid;

const INVALID: &str = "INVALID_LOCAL_REQUEST";

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Run {
        bundle_id: String,
        headed: bool,
        retry: bool,
        #[serde(default)]
        overrides: Empty,
    },
    Cancel {
        run_id: Option<String>,
        startup_id: Option<String>,
    },
    Upload {
        run_id: String,
    },
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

fn identifier(value: String) -> Result<String> {
    let id = Uuid::parse_str(&value).map_err(|_| INVALID)?;
    if id.is_nil() || id.to_string() != value {
        return Err(INVALID);
    }
    Ok(value)
}

fn parse(value: Value) -> Result<Request> {
    if value.get("overrides").is_some_and(|v| !v.is_object())
        || value
            .as_object()
            .is_none_or(|v| v.values().any(Value::is_null))
    {
        return Err(INVALID);
    }
    let input: Request = serde_json::from_value(value).map_err(|_| INVALID)?;
    match input {
        Request::Run { headed: true, .. } | Request::Run { retry: true, .. } => {
            Err("LOCAL_OPTIONS_UNSUPPORTED")
        }
        Request::Cancel {
            run_id: Some(_),
            startup_id: Some(_),
        }
        | Request::Cancel {
            run_id: None,
            startup_id: None,
        } => Err(INVALID),
        _ => Ok(input),
    }
}

fn prepare(host: &Host, input: Request) -> Result<Execution> {
    Ok(match input {
        Request::Run {
            bundle_id,
            overrides: Empty {},
            ..
        } => {
            let target = identifier(bundle_id)?;
            let package = catalog::load(host, &target)?;
            if package["v"] != 1 || package["packageId"] != target {
                return Err("LOCAL_PACKAGE_UNSUPPORTED");
            }
            let digest = package["packageSha256"].as_str().ok_or(INVALID)?.to_owned();
            Execution::RunPackage { target, digest }
        }
        Request::Cancel {
            run_id: Some(id),
            startup_id: None,
        } => Execution::CancelPackage {
            target: identifier(id)?,
        },
        Request::Cancel {
            run_id: None,
            startup_id: Some(id),
        } => Execution::CancelStartup {
            target: identifier(id)?,
        },
        Request::Upload { run_id } => Execution::UploadPackage {
            target: identifier(run_id)?,
        },
        _ => return Err(INVALID),
    })
}

// Do not relay arbitrary fields from the socket. "stopping" acknowledges a
// request only. "COMPLETE" requires the Agent's durable evidence receipt.
fn projection(op: &Execution, value: Value) -> Result<Value> {
    let unknown = "AGENT_RESULT_UNKNOWN";
    let id =
        |key: &str| identifier(value[key].as_str().ok_or(unknown)?.to_owned()).map_err(|_| unknown);
    let run = id("runId")?;
    if let Execution::UploadPackage { target } = op {
        if run != *target || !matches!(value["uploadState"].as_str(), Some("PENDING" | "COMPLETE"))
        {
            return Err(unknown);
        }
        return Ok(json!({"runId":run,"uploadState":value["uploadState"]}));
    }
    let startup = id("startupId")?;
    match op {
        Execution::RunPackage { target, .. } if run == *target && value["state"] == "preparing" => {
        }
        Execution::CancelPackage { target } if run == *target && value["state"] == "stopping" => {}
        Execution::CancelStartup { target }
            if startup == *target && value["state"] == "stopping" => {}
        _ => return Err(unknown),
    }
    Ok(json!({"runId":run,"startupId":startup,"state":value["state"]}))
}

#[tauri::command]
pub(super) async fn local_execution(
    window: WebviewWindow,
    session: Session<'_>,
    request: Value,
) -> Result<Value> {
    check(&window)?;
    let input = parse(request)?;
    let action = match &input {
        Request::Run { .. } => "run",
        Request::Cancel { .. } => "cancel",
        Request::Upload { .. } => "upload",
    };
    let host = session.lock().await;
    catalog::authorize(&host).await?;
    let result = async {
        let command = prepare(&host, input)?;
        projection(&command, ipc::execute(&host, &command).await?)
    }
    .await;
    catalog::audit(
        &host,
        action,
        if result.is_ok() { "success" } else { "failure" },
    )
    .await
    .map_err(|_| "AGENT_RESULT_UNKNOWN")?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_renderer_authority_and_ambiguous_targets() {
        let id = Uuid::new_v4().to_string();
        let mut run = json!({"operation":"run","bundleId":id,"headed":false,"retry":false});
        assert!(parse(run.clone()).is_ok());
        for (key, value) in [
            ("path", json!("/tmp/script")),
            ("user", json!("someone")),
            ("headed", json!(true)),
            ("retry", json!(true)),
            ("overrides", json!([])),
            ("overrides", json!({"baseURL":"https://example.org"})),
        ] {
            let mut modified = run.clone();
            modified[key] = value;
            assert!(parse(modified).is_err());
        }
        run["overrides"] = json!({});
        assert!(parse(run).is_ok());
        assert!(parse(json!({"operation":"cancel","runId":id,"startupId":id})).is_err());
        assert!(parse(json!({"operation":"cancel","runId":id,"startupId":null})).is_err());
        assert!(parse(json!({"operation":"cancel"})).is_err());
        assert!(identifier("../package".into()).is_err());
        assert!(identifier(Uuid::nil().to_string()).is_err());
    }

    #[test]
    fn cancellation_is_targeted_and_does_not_claim_completion() {
        let startup = Uuid::new_v4().to_string();
        let run = Uuid::new_v4().to_string();
        let op = Execution::CancelStartup {
            target: startup.clone(),
        };
        let mut value =
            json!({"runId":run,"startupId":startup,"state":"stopping","token":"private"});
        assert!(
            projection(&op, value.clone())
                .unwrap()
                .get("token")
                .is_none()
        );
        value["state"] = json!("stopped");
        assert!(projection(&op, value.clone()).is_err());
        value["state"] = json!("stopping");
        value["startupId"] = json!(run);
        assert!(projection(&op, value).is_err());
    }
}
