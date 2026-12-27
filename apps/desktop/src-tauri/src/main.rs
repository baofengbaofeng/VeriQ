#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod artifact;
mod auth;
mod catalog;
mod cloud;
mod connection;
mod console;
mod enrollment;
mod execution;
mod guides;
mod ipc;
mod issuer;
mod lifecycle;
mod operations;
mod preview;
mod recording;
mod restart;
mod trace;
mod update;
mod vault;

use ipc::{Command, Scope};
use reqwest::{Client, Url};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{env, path::PathBuf, time::Duration};
use tauri::{
    Manager, State, WebviewWindow,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
};
use tokio::sync::Mutex;
use uuid::Uuid;

type Result<T> = std::result::Result<T, &'static str>;

struct Host {
    streams: cloud::Directory,
    agent_pool: ipc::Pool,
    editing: recording::Editing,
    recorder: Option<recording::Recorder>,
    origin: String,
    proxy: String,
    sources: Vec<String>,
    profile: PathBuf,
    enrolled: Option<PathBuf>,
    challenge: Option<enrollment::Challenge>,
    binding: Scope,
    selected: String,
    token: Option<String>,
    login: Option<(Uuid, tokio::sync::oneshot::Sender<()>)>,
    client: Client,
    tray: bool,
}

type Session<'a> = State<'a, Mutex<Host>>;

fn origin(value: &str) -> Result<String> {
    let url = Url::parse(value).map_err(|_| "INVALID_ORIGIN")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || !(url.scheme() == "https" || (local && url.scheme() == "http"))
    {
        return Err("INVALID_ORIGIN");
    }
    Ok(url.origin().ascii_serialization())
}

fn check(window: &WebviewWindow) -> Result<()> {
    let url = window.url().map_err(|_| "WINDOW_DENIED")?;
    if window.label() == "main"
        && matches!(
            url.origin().ascii_serialization().as_str(),
            "http://tauri.localhost" | "https://tauri.localhost"
        )
        || (window.label() == "main"
            && url.scheme() == "tauri"
            && url.host_str() == Some("localhost"))
    {
        Ok(())
    } else {
        Err("WINDOW_DENIED")
    }
}

fn employee_token() -> Option<String> {
    let path = PathBuf::from(env::var_os("VERIQ_EMPLOYEE_TOKEN_FILE")?);
    let meta = path.symlink_metadata().ok()?;
    if !path.is_absolute() || !meta.is_file() || meta.len() > 4096 {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != rustix::process::geteuid().as_raw() || meta.mode() & 0o077 != 0 {
            return None;
        }
    }
    let token = std::fs::read_to_string(path).ok()?.trim().to_owned();
    (!token.is_empty() && token.bytes().all(|b| b.is_ascii_graphic())).then_some(token)
}

impl Host {
    fn forget_session(&mut self) {
        if let Some((_, stop)) = self.login.take() {
            let _ = stop.send(());
        }
        self.token = None;
        self.challenge = None;
        self.streams.clear();
        self.agent_pool.clear();
        self.editing = Default::default();
        self.recorder = None;
    }

    fn new(tray: bool) -> Result<Self> {
        let binding = Scope {
            user: env::var("VERIQ_USER").unwrap_or_default(),
            workspace: env::var("VERIQ_WORKSPACE").unwrap_or_default(),
            device: env::var("VERIQ_DEVICE").unwrap_or_default(),
        };
        let (origin, client) = connection::initial(
            &env::var("VERIQ_ORIGIN").unwrap_or_else(|_| "http://127.0.0.1:8888".into()),
        )?;
        Ok(Self {
            streams: Default::default(),
            agent_pool: Default::default(),
            recorder: None,
            editing: Default::default(),
            origin,
            proxy: String::new(),
            sources: Vec::new(),
            enrolled: None,
            challenge: None,
            profile: PathBuf::from(env::var_os("VERIQ_PROFILE").unwrap_or_default()),
            selected: binding.workspace.clone(),
            binding,
            token: employee_token(),
            login: None,
            client,
            tray,
        })
    }

    async fn request(&self, path: &str) -> Result<Value> {
        let url = format!("{}/api/v1/{path}", self.origin);
        let request = if path == "logout" {
            self.client.post(url).json(&json!({}))
        } else {
            self.client.get(url)
        };
        self.send(request).await
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> Result<Value> {
        let mut reply = veriq_telemetry::control_request(
            &veriq_telemetry::TraceContext::new(),
            "desktop.control",
            request.bearer_auth(self.token.as_ref().ok_or("SIGNED_OUT")?),
        )
        .await
        .map_err(|_| "HOST_UNAVAILABLE")?;
        if !reply.status().is_success() {
            return Err("HOST_DENIED");
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = reply.chunk().await.map_err(|_| "HOST_UNAVAILABLE")? {
            if bytes.len() + chunk.len() > 1024 * 1024 {
                return Err("INVALID_RESPONSE");
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| "INVALID_RESPONSE")
    }

    async fn identity(&self) -> Result<Value> {
        self.identity_for(&self.selected).await
    }

    async fn identity_for(&self, workspace: &str) -> Result<Value> {
        let me = if workspace.is_empty() {
            self.request("me").await?
        } else {
            let id = Uuid::parse_str(workspace).map_err(|_| "WORKSPACE_DENIED")?;
            self.request(&format!("me?workspaceId={id}")).await?
        };
        if !me["accountId"].is_string() {
            return Err("HOST_DENIED");
        }
        Ok(me)
    }
}

fn member(me: &Value, id: &str) -> Result<Value> {
    me["workspaces"]
        .as_array()
        .and_then(|list| list.iter().find(|row| row["workspaceId"] == id))
        .map(workspace)
        .ok_or("WORKSPACE_DENIED")
}

fn workspace(row: &Value) -> Value {
    // Keep archive state independent of role and permissions. An editor can still
    // read local drafts after archival, but a missing archive flag cannot authorize writes.
    json!({"id":row["workspaceId"],"key":row["key"],"name":row["name"],"role":row["role"],
        "permissions":row["permissions"],"revision":row["revision"],
        "createdAt":row["createdAt"],"archived":row["archived"],
        "archivedEnvironment":row["archivedEnvironment"]})
}

fn account_view(me: &Value) -> Value {
    json!({"id":me["accountId"],"email":me["email"],"displayName":me["displayName"],
        "createdAt":me["createdAt"],"disabled":false,"systemAdmin":me["systemAdmin"]})
}

#[test]
fn preserves_effective_permissions_and_display_fields() {
    let me = json!({"accountId":"a","email":"a@invalid.test","displayName":"Ada","systemAdmin":true,
        "workspaces":[{"workspaceId":"w","role":"ADMIN","permissions":[],"revision":19,"key":"alpha",
            "archived":true,"archivedEnvironment":true}]});
    let selected = member(&me, "w").unwrap();
    assert_eq!(selected["permissions"], json!([]));
    assert_eq!(selected["archived"], true);
    assert_eq!(selected["archivedEnvironment"], true);
    assert_eq!(selected["key"], "alpha");
    assert_eq!(selected["revision"], 19);
    let account = account_view(&me);
    assert_eq!(account["displayName"], "Ada");
    assert_eq!(account["systemAdmin"], true);
    assert!(account.get("workspaces").is_none());
}

fn host_info() -> Value {
    json!({"host":"Tauri","productVersion":env!("CARGO_PKG_VERSION"),"platform":env::consts::OS,
        "arch":env::consts::ARCH,"webView":tauri::webview_version().unwrap_or_else(|_|"—".into())})
}
fn summary(snapshot: &Value) -> Value {
    let info = &snapshot["inventory"];
    let node = info["node"].as_str().unwrap_or("—");
    let browser = info["headlessBinary"] == true && info["nodeCompatible"] == true;
    let mut data = json!({
        "pid": info["pid"].as_u64().unwrap_or(0),
        "online": snapshot["online"]==true && snapshot["paused"]==false,
        "browser":{"available":browser,"source":if browser{"Playwright"}else{""}},"node":node,"active":null,
        "historyCount":info["historyCount"].as_u64().unwrap_or(0),"bundleCount":0,
        "headedAvailable":info["headedBinary"]==true && info["display"]==true && info["nodeCompatible"]==true});
    let local = &snapshot["local"];
    if ["workspaceId", "runId", "attemptId", "startupId"]
        .iter()
        .all(|key| {
            local[*key]
                .as_str()
                .is_some_and(|id| Uuid::parse_str(id).is_ok())
        })
        && matches!(
            local["state"].as_str(),
            Some("preparing" | "running" | "stopping" | "quarantined")
        )
    {
        data["active"] = json!({
            "workspaceId": local["workspaceId"],
            "runId": local["runId"],
            "attemptId": local["attemptId"],
            "state": local["state"]
        });
        if local["state"] == "preparing" {
            data["preparing"] =
                json!({"id":local["startupId"],"operation":"run","cancelling":false});
        }
    }
    if browser && let Some(rev) = info["browserRevision"].as_u64() {
        data["browser"]["version"] = json!(format!("r{rev}"));
    }
    if snapshot["reason"] == "disk" {
        data["pausedReason"] = json!("RUNTIME_STORAGE_LOW");
    }
    data
}

// Keep the response independent of device tokens, local paths, job names and browser contents.
fn health(snapshot: &Value) -> Value {
    let mut result = json!({});
    for key in [
        "online",
        "paused",
        "available",
        "quarantined",
        "running",
        "uploadBacklog",
        "memoryMiB",
        "cpuPercent",
        "diskMiB",
        "updatedAt",
        "reason",
        "readOnly",
    ] {
        if let Some(value) = snapshot.get(key) {
            result[key] = value.clone();
        }
    }
    for key in [
        "pid",
        "platform",
        "arch",
        "engineId",
        "node",
        "nodeCompatible",
        "isolation",
        "agentVersion",
        "historyCount",
        "headlessBinary",
        "headedBinary",
        "display",
        "supervisorPresent",
        "browserRevision",
    ] {
        if let Some(value) = snapshot["inventory"].get(key) {
            result[key] = value.clone();
        }
    }
    result
}
#[tauri::command]
async fn doctor(window: WebviewWindow, session: Session<'_>) -> Result<Value> {
    check(&window)?;
    let host = session.lock().await;
    let mut answer = json!({
        "desktop": host_info(),
        "profilePrivate": connection::verify_profile(&host.profile).is_ok(),
        "customProxy": !host.proxy.is_empty()
    });
    if host.token.is_none() {
        answer["session"] = json!("SIGNED_OUT");
        return Ok(answer);
    }
    let Ok(me) = host.identity().await else {
        answer["session"] = json!("UNAVAILABLE");
        return Ok(answer);
    };
    answer["session"] = json!("AUTHENTICATED");
    if host.binding.device.is_empty() {
        answer["agentIssue"] = json!("UNBOUND");
        return Ok(answer);
    }
    if host.selected != host.binding.workspace
        || me["accountId"] != host.binding.user
        || member(&me, &host.selected).is_err()
    {
        return Err("AGENT_SCOPE_DENIED");
    }
    match ipc::send(
        &host.agent_pool,
        host.runtime(),
        &host.binding,
        Command::Status,
    )
    .await
    {
        Ok(snapshot) => answer["agent"] = health(&snapshot),
        Err(error) => answer["agentIssue"] = json!(error),
    }
    Ok(answer)
}

#[tauri::command]
async fn desktop_state(window: WebviewWindow, session: Session<'_>) -> Result<Value> {
    check(&window)?;
    let mut host = session.lock().await;
    let mut state = json!({
        "version": env!("CARGO_PKG_VERSION"),
        "origin": host.origin,
        "tray": host.tray,
        "diagnostics": host_info()
    });
    if host.sources.is_empty() {
        state["proxy"] = json!(host.proxy);
    } else {
        state["sourceWorkbench"] = json!(true);
        state["sourceOrigins"] = json!(host.sources);
    }
    let identity = host.identity().await;
    recording::refresh(&mut host, identity.as_ref().ok());
    if let Ok(me) = identity {
        state["user"] = json!({"user":account_view(&me),"expiresAt":me["expiresAt"]});
        if let Ok(selected) = member(&me, &host.selected) {
            state["workspace"] = selected;
            if me["accountId"] == host.binding.user
                && host.selected == host.binding.workspace
                && Uuid::parse_str(&host.binding.device).is_ok()
            {
                let snapshot = ipc::send(
                    &host.agent_pool,
                    host.runtime(),
                    &host.binding,
                    Command::Status,
                )
                .await
                .ok();
                state["agent"] = summary(snapshot.as_ref().unwrap_or(&Value::Null));
                state["agent"]["device"] =
                    json!({"id":host.binding.device,"workspaceId":host.selected});
                state["agent"]["workspaceId"] = json!(host.selected);
                if connection::verify_profile(host.runtime()).is_ok() {
                    if let Some(issue) = vault::issue(host.runtime(), &host.binding) {
                        state["agent"]["credentialError"] = issue;
                    }
                    if catalog::permitted(&host, &me) {
                        match catalog::bundles(&host) {
                            Ok(items) => state["agent"]["bundleCount"] = json!(items.len()),
                            Err(issue) => state["agent"]["error"] = json!(issue),
                        }
                    }
                }
                if snapshot.is_none() {
                    state["agentIssue"] = json!("AGENT_OFFLINE");
                }
            }
        }
    }
    Ok(state)
}

#[tauri::command]
async fn account(window: WebviewWindow, session: Session<'_>) -> Result<Value> {
    check(&window)?;
    Ok(account_view(&session.lock().await.identity().await?))
}

#[tauri::command]
async fn login(window: WebviewWindow, session: Session<'_>) -> Result<Value> {
    check(&window)?;
    let id = Uuid::new_v4();
    let (stop, mut cancel) = tokio::sync::oneshot::channel();
    let (origin, client) = {
        let mut host = session.lock().await;
        if host.login.is_some() {
            return Err("LOGIN_BUSY");
        }
        host.login = Some((id, stop));
        (host.origin.clone(), host.client.clone())
    };
    let result = tokio::select! {
        _=&mut cancel=>Err("LOGIN_CANCELLED"),
        result=tokio::time::timeout(Duration::from_secs(180),
            auth::authorize(origin,client))=>result.unwrap_or(Err("LOGIN_TIMEOUT")),
    };
    let mut host = session.lock().await;
    if host.login.as_ref().map(|pair| pair.0) != Some(id) {
        return Err("LOGIN_CANCELLED");
    }
    host.login = None;
    host.token = Some(result?);
    host.streams.clear();
    host.agent_pool.clear();
    host.editing = Default::default();
    host.recorder = None;
    let me = host.identity().await?;
    Ok(json!({"user":account_view(&me),"expiresAt":me["expiresAt"]}))
}

#[tauri::command]
async fn login_cancel(window: WebviewWindow, session: Session<'_>) -> Result<()> {
    check(&window)?;
    if let Some((_, stop)) = session.lock().await.login.take() {
        let _ = stop.send(());
    }
    Ok(())
}

#[tauri::command]
async fn logout(window: WebviewWindow, session: Session<'_>) -> Result<()> {
    check(&window)?;
    let mut host = session.lock().await;
    let result = host.request("logout").await;
    host.forget_session();
    result.map(|_| ())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Query {
    page: Option<u32>,
    size: Option<u8>,
    q: Option<String>,
}

#[tauri::command]
async fn workspaces(window: WebviewWindow, session: Session<'_>, query: Query) -> Result<Value> {
    check(&window)?;
    let host = session.lock().await;
    host.identity().await?;
    let (page, size) = (query.page.unwrap_or(1), query.size.unwrap_or(25));
    if page == 0 || !(1..=100).contains(&size) {
        return Err("INVALID_QUERY");
    }
    let mut path = format!("workspaces?page={page}&size={size}");
    if let Some(q) = query.q.filter(|s| !s.is_empty()) {
        if q.len() > 1024 {
            return Err("INVALID_QUERY");
        }
        path.push_str("&q=");
        path.extend(url::form_urlencoded::byte_serialize(q.as_bytes()));
    }
    let reply = host.request(&path).await?;
    let rows = reply["items"]
        .as_array()
        .ok_or("INVALID_RESPONSE")?
        .iter()
        .map(workspace)
        .collect::<Vec<_>>();
    let total = reply["total"].as_u64().ok_or("INVALID_RESPONSE")?;
    Ok(
        json!({"items":rows,"page":page,"size":size,"total":total,"totalPages":total.div_ceil(u64::from(size))}),
    )
}

#[tauri::command]
async fn workspace_detail(
    window: WebviewWindow,
    session: Session<'_>,
    workspace: String,
) -> Result<Value> {
    check(&window)?;
    member(
        &session.lock().await.identity_for(&workspace).await?,
        &workspace,
    )
}

#[tauri::command]
async fn select_workspace(
    window: WebviewWindow,
    session: Session<'_>,
    workspace: String,
) -> Result<Value> {
    check(&window)?;
    let mut host = session.lock().await;
    choose_workspace(&mut host, workspace).await
}

async fn choose_workspace(host: &mut Host, workspace: String) -> Result<Value> {
    let identity = host.identity_for(&workspace).await;
    // Reselecting the same workspace may reveal revoked rights. A failed lookup of a
    // different workspace says nothing about the session that is still selected.
    if host.selected == workspace {
        recording::refresh(host, identity.as_ref().ok());
    }
    let selected = member(&identity?, &workspace)?;
    if host.selected != workspace {
        // Discard all handles bound to the previous identity before exposing the new
        // selection to concurrent IPC commands, including a still-running recorder.
        host.challenge = None;
        host.streams.clear();
        host.agent_pool.clear();
        host.editing = Default::default();
        host.recorder = None;
    }
    host.selected = workspace;
    Ok(selected)
}

#[tauri::command]
async fn prune_cache(
    window: WebviewWindow,
    session: Session<'_>,
    workspace: String,
    policy: veriq_desktop_contract::Retention,
) -> Result<Value> {
    check(&window)?;
    if !policy.valid() || Uuid::parse_str(&workspace).is_err() {
        return Err("LOCAL_RETENTION_INPUT_INVALID");
    }
    let _permit = lifecycle::STOP
        .try_acquire()
        .map_err(|_| "LOCAL_RETENTION_ACTIVE")?;
    let (epoch, profile, scope, nonce) = {
        let host = session.lock().await;
        if host.selected != workspace {
            return Err("LOCAL_RETENTION_WORKSPACE_MISMATCH");
        }
        lifecycle::authorize(&host).await?;
        (
            host.streams.epoch,
            host.runtime().to_path_buf(),
            host.binding.clone(),
            ipc::read_nonce(host.runtime())?,
        )
    };
    let message = format!(
        "工作区 {workspace}，最多清理 {} 次已确认上传的运行缓存，成功保留 {} 天，其他保留 {} \
                天。保留元数据和离线包。\nRemove up to {} acknowledged run caches in {workspace}? Keep \
                successes for {} days and other results for {} days. Preserve metadata and offline packages.",
        policy.batch_size,
        policy.raw_success_days,
        policy.raw_failure_days,
        policy.batch_size,
        policy.raw_success_days,
        policy.raw_failure_days
    );
    if !lifecycle::confirm(&window, &message).await {
        return Err("USER_CANCELLED");
    }
    check(&window)?;
    {
        let host = session.lock().await;
        if host.streams.epoch != epoch || host.binding != scope || host.runtime() != profile {
            return Err("AGENT_SCOPE_DENIED");
        }
        lifecycle::authorize(&host).await?;
    }
    // Mutations use a fresh nonce-bound socket. Keep session and status polling
    // available throughout the batch, without automatic replay on timeout.
    ipc::send_bound(
        &ipc::Pool::default(),
        &profile,
        &scope,
        Command::Prune { policy },
        Some(&nonce),
    )
    .await
}

#[tauri::command]
async fn local_report(
    window: WebviewWindow,
    session: Session<'_>,
    request: veriq_desktop_contract::Read,
) -> Result<Value> {
    check(&window)?;
    let host = session.lock().await;
    if !request.valid(&host.selected)
        || host.selected != host.binding.workspace
        || Uuid::parse_str(&host.binding.device).is_err()
    {
        return Err("AGENT_SCOPE_DENIED");
    }
    let me = host.identity().await?;
    if me["accountId"] != host.binding.user {
        return Err("AGENT_SCOPE_DENIED");
    }
    member(&me, &host.selected)?;
    ipc::send(
        &host.agent_pool,
        host.runtime(),
        &host.binding,
        Command::Report {
            request: Box::new(request),
        },
    )
    .await
}
#[tauri::command]
async fn agent(
    window: WebviewWindow,
    session: Session<'_>,
    scope: Scope,
    command: Command,
) -> Result<Value> {
    check(&window)?;
    if matches!(command, Command::Resume) {
        return restart::resume(&window, session, scope).await;
    }
    let host = session.lock().await;
    if matches!(command, Command::Report { .. } | Command::Prune { .. })
        || host.binding != scope
        || host.selected != scope.workspace
    {
        return Err("AGENT_SCOPE_DENIED");
    }
    let me = host.identity().await?;
    if me["accountId"] != scope.user {
        return Err("AGENT_SCOPE_DENIED");
    }
    let selected = member(&me, &scope.workspace)?;
    if matches!(command, Command::Recover) && !lifecycle::manager(&me, &scope.workspace) {
        return Err("AGENT_SCOPE_DENIED");
    }
    if !matches!(command, Command::Status)
        && !matches!(selected["role"].as_str(), Some("ADMIN" | "OWNER"))
    {
        return Err("AGENT_SCOPE_DENIED");
    }
    let mut snapshot = ipc::send(&host.agent_pool, host.runtime(), &scope, command).await?;
    snapshot["readOnly"] = json!(
        snapshot["readOnly"] == true
            || !matches!(selected["role"].as_str(), Some("ADMIN" | "OWNER"))
    );
    Ok(snapshot)
}

#[tauri::command]
async fn attempt_report(
    window: WebviewWindow,
    session: Session<'_>,
    scope: Scope,
    attempt: String,
    generation: u64,
) -> Result<Value> {
    check(&window)?;
    let host = session.lock().await;
    let id = Uuid::parse_str(&attempt).map_err(|_| "INVALID_ATTEMPT")?;
    if host.binding != scope || host.selected != scope.workspace {
        return Err("AGENT_SCOPE_DENIED");
    }
    let me = host.identity().await?;
    if me["accountId"] != scope.user {
        return Err("AGENT_SCOPE_DENIED");
    }
    member(&me, &scope.workspace)?;
    let status = ipc::send(&host.agent_pool, host.runtime(), &scope, Command::Status).await?;
    if !status["slots"].as_array().is_some_and(|slots| {
        slots
            .iter()
            .any(|row| row["attempt"] == attempt && row["generation"] == generation)
    }) {
        return Err("INVALID_ATTEMPT");
    }
    let report = host.request(&format!("reports/{id}")).await?;
    if report["attemptId"] != attempt {
        return Err("INVALID_ATTEMPT");
    }
    let mut view = json!({});
    for name in [
        "attemptId",
        "jobId",
        "runId",
        "phase",
        "outcome",
        "evidence",
        "capacity",
        "receipt",
        "eventCount",
    ] {
        view[name] = report[name].clone();
    }
    Ok(view)
}

#[tauri::command]
async fn lifecycle(window: WebviewWindow, session: Session<'_>, action: String) -> Result<()> {
    check(&window)?;
    match action.as_str() {
        "hide" if session.lock().await.tray => window.hide().map_err(|_| "HOST_UNAVAILABLE"),
        "hide" => window.minimize().map_err(|_| "HOST_UNAVAILABLE"),
        "stop" => lifecycle::stop(&window, session).await,
        "quit" => {
            window.app_handle().exit(0);
            Ok(())
        }
        _ => Err("HOST_DENIED"),
    }
}

fn desktop() -> tauri::Builder<tauri::Wry> {
    tauri::Builder::default()
        .register_uri_scheme_protocol("veriq", guides::guide)
        .register_uri_scheme_protocol("evidence", preview::serve)
        .setup(|app| {
            let show = MenuItem::with_id(app, "show", "VeriQ", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show])?;
            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .on_menu_event(|app, event| {
                    if event.id() == "show"
                        && let Some(window) = app.get_webview_window("main")
                    {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                });
            // The menu bar uses the VeriQ glyph as an alpha mask. Keep the application icon for the Dock.
            #[cfg(target_os = "macos")]
            {
                tray = tray.icon_templated(tauri::include_image!("icons/tray-template.png"));
            }
            #[cfg(not(target_os = "macos"))]
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            let enabled = tray.build(app).is_ok();
            if enabled && let Some(window) = app.get_webview_window("main") {
                let handle = window.clone();
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event
                        && handle.hide().is_ok()
                    {
                        api.prevent_close();
                    }
                });
            }
            let mut host = Host::new(enabled).map_err(std::io::Error::other)?;
            if env::var_os("VERIQ_PROFILE").is_none() {
                // A standalone editor may be used before this device is bound to an Agent.
                let base = app.path().app_local_data_dir()?;
                std::fs::create_dir_all(&base)?;
                host.profile = base.join("editor-profile");
            }
            let path = &host.profile;
            #[cfg(unix)]
            if path.is_absolute() && !path.try_exists()? {
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new().mode(0o700).create(path)?;
            }
            #[cfg(windows)]
            veriq_platform_native::private_directory(path)?;
            host.load_connection().map_err(std::io::Error::other)?;
            host.load_device().map_err(std::io::Error::other)?;
            app.manage(Mutex::new(host));
            tracing::info!(target:"veriq.runtime",source="desktop",event="desktop.started");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            desktop_state,
            enrollment::enroll,
            enrollment::approve_device,
            enrollment::unbind,
            doctor,
            local_report,
            catalog::local_catalog,
            execution::local_execution,
            prune_cache,
            issuer::trust_issuer,
            connection::configure,
            connection::directory,
            console::preferences,
            artifact::artifact,
            artifact::download::save_download,
            artifact::identity::save_identity_workbook,
            artifact::identity::cancel_identity_workbook,
            artifact::download::preview_download,
            update::prepare_update,
            cloud::cloud_request,
            cloud::cloud_open,
            cloud::cloud_pull,
            cloud::cloud_close,
            recording::recording,
            recording::recording_data,
            attempt_report,
            account,
            workspaces,
            workspace_detail,
            select_workspace,
            agent,
            login,
            login_cancel,
            logout,
            lifecycle,
            #[cfg(all(test, target_os = "linux", feature = "log-probe"))]
            log_probe::evidence_window_count,
            #[cfg(all(test, target_os = "linux", feature = "log-probe"))]
            log_probe::collect_diagnostics
        ])
}

#[cfg(all(test, target_os = "linux", feature = "log-probe"))]
mod log_probe;

fn main() {
    veriq_telemetry::init();
    let builder = desktop();
    #[cfg(test)]
    drop(builder);
    #[cfg(not(test))]
    builder
        .run(tauri::generate_context!())
        .expect("desktop error");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn health_and_summary_exclude_private_agent_details() {
        let snapshot = json!({"user":"private","device":"private","workspace":"private","nonce":"private",
            "inventory":{
                "node": "24.0.0",
                "nodeCompatible": true,
                "engineId": "fixture",
                "historyCount": 5,
                "browserRevision": 1254,
            "headlessBinary":true,"headedBinary":true,"display":false,"token":"private","path":"private"},
            "slots":[{"name":"private"}],"paused":true,"online":true,"reason":"disk"});
        let result = summary(&snapshot);
        assert_eq!(result["historyCount"], 5);
        assert_eq!(result["online"], false);
        assert_eq!(result["browser"]["version"], "r1254");
        assert_eq!(result["headedAvailable"], false);
        assert_eq!(result["pausedReason"], "RUNTIME_STORAGE_LOW");
        assert!(!result.to_string().contains("private"));
        assert!(!health(&snapshot).to_string().contains("private"));
    }
    #[test]
    fn origin_and_membership_must_be_verified() {
        assert!(origin("http://platform.example").is_err());
        assert!(origin("https://employee@platform.example").is_err());
        assert!(origin("http://127.0.0.1:8080").is_ok());
        assert!(origin("https://example.net/path").is_err());
        let me = json!({"workspaces":[{"workspaceId":"one","role":"ADMIN"}]});
        assert!(member(&me, "two").is_err());
        assert!(member(&me, "one").is_ok());
    }
}
