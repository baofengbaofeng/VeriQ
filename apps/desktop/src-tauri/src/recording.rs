//! Only the installation's approved environment may be opened. The child receives no desktop
//! session or profile credentials. A recorded module is a local draft and never runs here.
use crate::{Host, Result, Session, check, member, origin};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc,
    time::Duration,
};
use tauri::WebviewWindow;
use tokio::sync::oneshot;
use uuid::Uuid;

const DENIED: &str = "RECORDING_DENIED";
const FAILED: &str = "RECORDING_FAILED";
mod store;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    List {
        workspace: String,
        kind: String,
        page: u32,
        size: u32,
        q: String,
    },
    Version {
        workspace: String,
        id: String,
    },
    Open {
        workspace: String,
        resource: String,
        version: String,
        path: String,
    },
    Poll {
        id: String,
    },
    Mode {
        id: String,
        mode: String,
    },
    Navigate {
        id: String,
        path: String,
    },
    Close {
        id: String,
    },
}

type Operation = (Value, oneshot::Sender<Result<Value>>);
pub struct Recorder {
    id: String,
    process: Child,
    commands: mpsc::SyncSender<Operation>,
    actor: String,
    workspace: String,
}

impl Drop for Recorder {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

fn safe_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && path.len() <= 512
        && !path.split('/').any(|part| matches!(part, "." | ".."))
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'.'))
}

fn drafts(root: &Path) -> Result<PathBuf> {
    if !root.is_absolute() {
        return Err(DENIED);
    }
    let dir = root.join("recordings");
    for path in [root, dir.as_path()] {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, MetadataExt};
            if path == dir && !path.exists() {
                fs::DirBuilder::new()
                    .mode(0o700)
                    .create(path)
                    .map_err(|_| DENIED)?;
            }
            let meta = path.symlink_metadata().map_err(|_| DENIED)?;
            if !meta.is_dir()
                || meta.uid() != rustix::process::geteuid().as_raw()
                || meta.mode() & 0o077 != 0
            {
                return Err(DENIED);
            }
        }
        #[cfg(windows)]
        if path == root {
            veriq_platform_native::private_path(path, true).map_err(|_| DENIED)?;
        } else {
            veriq_platform_native::private_directory(path).map_err(|_| DENIED)?;
        }
    }
    Ok(dir)
}

impl Recorder {
    fn launch(host: &Host, actor: String) -> Result<Self> {
        let node = PathBuf::from(env::var_os("VERIQ_NODE").ok_or(DENIED)?);
        let cache = PathBuf::from(env::var_os("PLAYWRIGHT_BROWSERS_PATH").ok_or(DENIED)?);
        if !node.is_absolute() || !cache.is_absolute() {
            return Err(DENIED);
        }
        let installed = env::current_exe()
            .map_err(|_| DENIED)?
            .parent()
            .ok_or(DENIED)?
            .join("recorder/main.mjs");
        let script = if cfg!(debug_assertions) && !installed.is_file() {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/recorder/main.mjs")
        } else {
            installed
        };
        let mut cmd = Command::new(node);
        cmd.arg(script)
            .env_clear()
            .env("PLAYWRIGHT_BROWSERS_PATH", cache)
            .env("LANG", "C.UTF-8")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .current_dir(drafts(&host.profile)?);
        for key in [
            "DISPLAY",
            "WAYLAND_DISPLAY",
            "XDG_RUNTIME_DIR",
            "XAUTHORITY",
        ] {
            if let Some(value) = env::var_os(key) {
                cmd.env(key, value);
            }
        }
        let mut process = cmd.spawn().map_err(|_| FAILED)?;
        let mut input = process.stdin.take().ok_or(FAILED)?;
        let mut output = BufReader::new(process.stdout.take().ok_or(FAILED)?);
        let (commands, rx) = mpsc::sync_channel::<Operation>(1);
        std::thread::spawn(move || {
            while let Ok((command, reply)) = rx.recv() {
                let result = (|| {
                    writeln!(input, "{command}").map_err(|_| FAILED)?;
                    let mut line = Vec::new();
                    output
                        .by_ref()
                        .take(524288)
                        .read_until(b'\n', &mut line)
                        .map_err(|_| FAILED)?;
                    if line.last() != Some(&b'\n') {
                        return Err(FAILED);
                    }
                    let data: Value = serde_json::from_slice(&line).map_err(|_| FAILED)?;
                    if data.get("error").is_some() {
                        return Err(FAILED);
                    }
                    Ok(data)
                })();
                if reply.send(result).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            id: Uuid::new_v4().to_string(),
            process,
            commands,
            actor,
            workspace: host.selected.clone(),
        })
    }
    async fn call(&self, message: Value) -> Result<Value> {
        let (send, receive) = oneshot::channel();
        self.commands
            .try_send((message, send))
            .map_err(|_| FAILED)?;
        tokio::time::timeout(Duration::from_secs(50), receive)
            .await
            .map_err(|_| FAILED)?
            .map_err(|_| FAILED)?
    }
}

async fn environment(host: &Host, workspace: &str) -> Result<(String, Value)> {
    let id = env::var("VERIQ_RECORDING_VERSION").map_err(|_| DENIED)?;
    let allowed = origin(&env::var("VERIQ_RECORDING_ORIGIN").map_err(|_| DENIED)?)?;
    if allowed == host.origin
        || workspace != host.selected
        || Uuid::parse_str(workspace).is_err()
        || Uuid::parse_str(&id).is_err()
    {
        return Err(DENIED);
    }
    let request = host
        .client
        .post(format!(
            "{}/api/v1/workspaces/{workspace}/assets/get-version",
            host.origin
        ))
        .bearer_auth(host.token.as_ref().ok_or(DENIED)?)
        .json(&json!({"id":id}));
    let result = veriq_telemetry::control_request(
        &veriq_telemetry::TraceContext::new(),
        "desktop.control",
        request,
    )
    .await
    .map_err(|_| FAILED)?;
    if !result.status().is_success() || result.content_length().is_none_or(|n| n > 1024 * 1024) {
        return Err(DENIED);
    }
    let item = result.json::<Value>().await.map_err(|_| FAILED)?;
    if item["kind"] != "ENVIRONMENT"
        || item["id"] != id
        || origin(item["body"]["baseUrl"].as_str().ok_or(DENIED)?)? != allowed
    {
        return Err(DENIED);
    }
    Ok((
        allowed,
        json!({"id":id,"resourceId":id,"kind":"ENVIRONMENT","resourceName":item["title"],"versionNo":item["revision"],
        "content":{"kind":"ENVIRONMENT","document":{"roles":[]}}}),
    ))
}

#[tauri::command]
pub async fn recording(
    window: WebviewWindow,
    session: Session<'_>,
    request: Request,
) -> Result<Value> {
    check(&window)?;
    let mut host = session.lock().await;
    let authorized = host
        .identity()
        .await
        .and_then(|me| editor(&me, &host.selected));
    let Ok(actor) = authorized else {
        host.recorder = None;
        return Err(DENIED);
    };
    let (id, message) = match request {
        Request::List {
            workspace,
            kind,
            page,
            size,
            q,
        } => {
            if page == 0
                || !(1..=100).contains(&size)
                || q.len() > 512
                || workspace != host.selected
            {
                return Err(DENIED);
            }
            let mut rows = Vec::new();
            if kind == "ENVIRONMENT" {
                let (_, entry) = environment(&host, &workspace).await?;
                if entry["resourceName"]
                    .as_str()
                    .is_some_and(|v| v.to_lowercase().contains(&q.to_lowercase()))
                {
                    rows.push(entry);
                }
            }
            let total = rows.len();
            if page > 1 {
                rows.clear();
            }
            return Ok(
                json!({"page":page,"size":size,"total":total,"items":rows,"totalPages":total}),
            );
        }
        Request::Version { workspace, id } => {
            let (_, entry) = environment(&host, &workspace).await?;
            if entry["id"] != id {
                return Err(DENIED);
            }
            return Ok(entry);
        }
        Request::Open {
            workspace,
            version,
            resource,
            path,
        } => {
            let (origin, entry) = environment(&host, &workspace).await?;
            if host.recorder.is_some()
                || !safe_path(&path)
                || entry["id"] != version
                || version != resource
            {
                return Err(DENIED);
            }
            let recorder = Recorder::launch(&host, actor)?;
            recorder
                .call(json!({"op":"open","path":path,"origin":origin}))
                .await?;
            let reply = json!({"sessionId":recorder.id});
            host.recorder = Some(recorder);
            return Ok(reply);
        }
        Request::Mode { id, mode } if matches!(mode.as_str(), "paused" | "annotate" | "record") => {
            (id, json!({"op":"mode","mode":mode}))
        }
        Request::Navigate { id, path } if safe_path(&path) => {
            (id, json!({"op":"navigate","path":path}))
        }
        Request::Poll { id } => (id, json!({"op":"poll"})),
        Request::Close { id } => (id, json!({"op":"close"})),
        _ => return Err(DENIED),
    };
    let recorder = host.recorder.as_ref().ok_or(DENIED)?;
    if recorder.id != id || recorder.actor != actor || recorder.workspace != host.selected {
        return Err(DENIED);
    }
    let Ok(data) = recorder.call(message.clone()).await else {
        host.recorder = None;
        return Err(FAILED);
    };
    if message["op"] == "close" {
        host.recorder = None;
        let dir = drafts(&host.profile)?;
        let mut file = private_file(&dir.join(format!("{id}.mjs"))).map_err(|_| FAILED)?;
        file.write_all(data["source"].as_str().ok_or(FAILED)?.as_bytes())
            .map_err(|_| FAILED)?;
        file.sync_all().map_err(|_| FAILED)?;
        return Ok(json!({}));
    }
    Ok(data)
}

#[derive(Default)]
pub struct Editing {
    owner: String,
    tables: std::collections::HashMap<String, (u64, Vec<Value>)>,
}

fn page(rows: impl Iterator<Item = Value>, query: &Value, revision: u64) -> Result<Value> {
    let number = query["page"].as_u64().unwrap_or(1);
    let size = query["size"].as_u64().unwrap_or(25);
    let text = query["q"].as_str().unwrap_or("").to_lowercase();
    if !(1..=1000000).contains(&number) || !(1..=100).contains(&size) || text.len() > 512 {
        return Err(DENIED);
    }
    let start = (number - 1) * size;
    let mut total = 0u64;
    let mut items = vec![];
    for row in rows {
        let label = row["label"]
            .as_str()
            .or_else(|| row["value"]["label"].as_str())
            .unwrap_or("");
        if !label.to_lowercase().contains(&text) {
            continue;
        }
        if (start..start + size).contains(&total) {
            items.push(row);
        }
        total += 1;
    }
    Ok(
        json!({"page":number,"size":size,"items":items,"total":total,"totalPages":total.div_ceil(size),"revision":revision}),
    )
}

fn private_file(path: &Path) -> std::io::Result<fs::File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
    }
    #[cfg(windows)]
    {
        veriq_platform_native::create_private_file(path)
    }
}

fn editor(me: &Value, workspace: &str) -> Result<String> {
    let m = member(me, workspace)?;
    if !matches!(m["role"].as_str(), Some("EDITOR" | "ADMIN")) {
        return Err(DENIED);
    }
    me["accountId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or(DENIED)
}

// Only temporary option tables live in memory. The host mutex serializes profile changes,
// authorization and database operations. SQLite also fences competing host processes.
#[tauri::command]
pub async fn recording_data(
    window: WebviewWindow,
    session: Session<'_>,
    table: bool,
    mut command: Value,
) -> Result<Value> {
    check(&window)?;
    let mut host = session.lock().await;
    if command["workspaceId"] != host.selected
        || command.to_string().len() > if table { 1024 * 1024 } else { 10 * 1024 * 1024 }
    {
        return Err(DENIED);
    }
    let identity = host
        .identity()
        .await
        .and_then(|me| editor(&me, &host.selected));
    let Ok(actor) = identity else {
        host.editing = Editing::default();
        host.recorder = None;
        return Err(DENIED);
    };
    let owner = json!([host.origin, actor, host.selected]).to_string();
    if owner != host.editing.owner {
        host.editing = Editing {
            owner: owner.clone(),
            ..Default::default()
        };
    }
    if !table {
        if command["owner"] != owner {
            return Err(DENIED);
        }
        let map = command.as_object_mut().ok_or(DENIED)?;
        map.remove("owner");
        map.remove("workspaceId");
        return store::execute(&host.profile, &owner, &format!("USER:{actor}"), command).await;
    }
    let state = &mut host.editing;
    let id = command["id"].as_str().unwrap_or("");
    let action = command["action"].as_str().ok_or(DENIED)?;
    let revision = command["revision"].as_u64().unwrap_or(0);
    match action {
        "close" => {
            state.tables.remove(id);
            Ok(Value::Null)
        }
        "query" => {
            let (_, rows) = state
                .tables
                .get(id)
                .filter(|(r, _)| *r == revision)
                .ok_or(DENIED)?;
            page(rows.iter().cloned(), &command["query"], revision)
        }
        "create" | "replace" => {
            let rows = command["rows"].as_array().ok_or(DENIED)?;
            if rows.len() > 1000 || !rows.iter().all(|v| v["id"].is_string()) {
                return Err(DENIED);
            }
            let (id, revision) = if action == "create" {
                if command["kind"] != "RECORDING_CHOICES" || state.tables.len() >= 32 {
                    return Err(DENIED);
                }
                (Uuid::new_v4().to_string(), 1)
            } else {
                if state.tables.get(id).is_none_or(|(r, _)| *r != revision) {
                    return Err(DENIED);
                }
                (id.into(), revision + 1)
            };
            state.tables.insert(id.clone(), (revision, rows.clone()));
            Ok(json!({"id":id,"revision":revision}))
        }
        _ => Err(DENIED),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn destinations_and_choice_pages_are_bounded() {
        for denied in [
            "https://external",
            "//external",
            "/../next",
            "/private?token=x",
            "/token#s",
            "/%2f",
        ] {
            assert!(!safe_path(denied));
        }
        assert!(safe_path("/project-1/items"));
        let items = (0..4).map(|n| json!({"label":format!("Item {n}")}));
        let data = page(items, &json!({"page":2,"size":2,"q":"item"}), 7).unwrap();
        assert_eq!(data["total"], 4);
        assert_eq!(data["revision"], 7);
        assert_eq!(data["items"][0]["label"], "Item 2");
    }
}
