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
mod choices;
mod export;
mod store;

/// Commands accepted from the recording window. Opening supplies the resource and published
/// version IDs separately. Only the host can resolve them to an origin and launch a process.
/// Subsequent commands identify the active recording, including requests scoped to a capture.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Open {
        workspace: String,
        resource: String,
        version: String,
        path: String,
    },
    Choose {
        id: Uuid,
        target: Uuid,
        action: Annotation,
    },
    Capture {
        id: Uuid,
        capture: Uuid,
    },
    Preview {
        id: Uuid,
        capture: Uuid,
        query: PreviewQuery,
    },
    Prepare {
        id: String,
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
    /// Freeze the host-owned recording before retiring its producer. Replaying this command can
    /// confirm a prior publication after a lost reply without launching a browser or rewriting bytes.
    Close {
        id: Uuid,
    },
    /// The owner is a stale-view guard. Only the host may derive the current authorization scope.
    Pending {
        owner: String,
    },
    /// Recover from durable state using an opaque identifier. The caller supplies neither the
    /// expected digest nor a destination, even if the original recording process has exited.
    Resume {
        owner: String,
        id: Uuid,
    },
    /// Release an active producer without deleting the editor draft or any staged script.
    Leave {
        id: Uuid,
    },
}

/// The child interprets these actions against an existing target. Restricting the vocabulary
/// at the IPC boundary keeps arbitrary browser instructions out of the annotation protocol.
#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Annotation {
    Catalog,
    Click,
    Fill,
    CaptureOptions,
    BindColumn,
    ExtractData,
}

/// Optional constraints for a page of captured rows. Missing fields stay absent on the wire
/// so the child applies the same defaults for a first read and a repeated preview.
#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct PreviewQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    page: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    size: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    q: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sort: Option<String>,
}
impl PreviewQuery {
    fn valid(&self) -> bool {
        // Count UTF-16 units to match the child's JavaScript string limit for supplementary characters.
        self.page != Some(0)
            && self.size.is_none_or(|v| (1..=100).contains(&v))
            && self
                .q
                .as_ref()
                .is_none_or(|v| v.encode_utf16().count() <= 254)
            && matches!(
                self.sort.as_deref(),
                None | Some("position:asc" | "position:desc")
            )
    }
}

type Operation = (Value, oneshot::Sender<Result<Value>>);
/// Owns the process and the identity that opened it. The host discards this handle on a
/// change of authority or a broken exchange. Dropping it also reaps the child on failed open.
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
    // Only root-relative ASCII paths survive. Encoded delimiters, query strings and scheme-relative
    // destinations could otherwise change how the child's URL parser resolves the approved origin.
    path.starts_with('/')
        && !path.starts_with("//")
        && path.len() <= 512
        && !path.split('/').any(|part| matches!(part, "." | ".."))
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'.'))
}

fn drafts(root: &Path) -> Result<PathBuf> {
    // Validate the profile and its recording directory separately. A private leaf inside a
    // replaceable parent would let another account redirect the SQLite or source file writes.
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
        let (node, cache) = match veriq_platform_native::installation::engines() {
            Some(bundle) => (bundle.node, bundle.browsers),
            None => (
                PathBuf::from(env::var_os("VERIQ_NODE").ok_or(DENIED)?),
                PathBuf::from(env::var_os("PLAYWRIGHT_BROWSERS_PATH").ok_or(DENIED)?),
            ),
        };
        if !node.is_absolute() || !cache.is_absolute() {
            return Err(DENIED);
        }
        let installed = env::current_exe()
            .map_err(|_| DENIED)?
            .parent()
            .ok_or(DENIED)?
            .join("recorder/main.mjs");
        // Developer builds can run from the source tree. A packaged build must fail launch
        // when its companion script is missing, even if the build machine's path still exists.
        let script = if cfg!(debug_assertions) && !installed.is_file() {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../recorder/main.mjs")
        } else {
            installed
        };
        let mut cmd = Command::new(node);
        // Pass the display settings needed to open an interactive browser explicitly. Inheriting
        // the desktop environment would also expose service credentials and Node startup flags.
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
        // One blocking reader owns both pipes. Every accepted command consumes exactly one
        // newline-terminated response before the next command can use this child.
        let (commands, rx) = mpsc::sync_channel::<Operation>(1);
        std::thread::spawn(move || {
            while let Ok((command, reply)) = rx.recv() {
                let result = (|| {
                    writeln!(input, "{command}").map_err(|_| FAILED)?;
                    let mut line = Vec::new();
                    output
                        .by_ref()
                        // At most 200 x 12 strings of 256 UTF-16 units, including JSON escapes.
                        .take(4 * 1024 * 1024)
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
        // A late reply cannot be safely paired with a subsequent request. The caller retires
        // this recorder on transport errors, timeouts and a saturated command queue.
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

// Historical versions remain readable after archival, so the version and the current resource
// must both match before we pass the approved origin to a credential-free recorder.
fn approved_environment(
    workspace: &str,
    resource: &str,
    version: &str,
    allowed: &str,
    current: &Value,
    published: &Value,
) -> Result<()> {
    if current["workspaceId"] != workspace
        || current["id"] != resource
        || current["kind"] != "ENVIRONMENT"
        || current["status"] != "PUBLISHED"
        || published["workspaceId"] != workspace
        || published["resourceId"] != resource
        || published["id"] != version
        || published["content"]["kind"] != "ENVIRONMENT"
    {
        return Err(DENIED);
    }
    let url = published["content"]["document"]["baseURL"]
        .as_str()
        .ok_or(DENIED)?;
    if origin(url).map_err(|_| DENIED)? != allowed {
        return Err(DENIED);
    }
    Ok(())
}

async fn environment(
    host: &Host,
    workspace: &str,
    resource: &str,
    version: &str,
) -> Result<String> {
    // Both pins come from the installation. Even an otherwise valid published environment
    // must remain separate from the console that holds the operator's authenticated session.
    let pinned = env::var("VERIQ_RECORDING_VERSION").map_err(|_| DENIED)?;
    let allowed =
        origin(&env::var("VERIQ_RECORDING_ORIGIN").map_err(|_| DENIED)?).map_err(|_| DENIED)?;
    if allowed == host.origin
        || workspace != host.selected
        || version != pinned
        || [workspace, resource, version]
            .iter()
            .any(|s| Uuid::parse_str(s).is_err())
    {
        return Err(DENIED);
    }
    let path = format!("workspaces/{workspace}/resources/{resource}");
    let published = host
        .request(&format!("{path}/versions/{pinned}"))
        .await
        .map_err(|_| DENIED)?;
    let current = host.request(&path).await.map_err(|_| DENIED)?;
    approved_environment(workspace, resource, &pinned, &allowed, &current, &published)?;
    Ok(allowed)
}

/// Runs a recording command under the current host identity. Open returns an opaque session
/// ID only after the browser accepts its target. Close acknowledges the durable local write.
/// Authorization and transport errors are reported without exposing paths or child diagnostics.
#[tauri::command]
pub async fn recording(
    window: WebviewWindow,
    session: Session<'_>,
    request: Request,
) -> Result<Value> {
    check(&window)?;
    let mut host = session.lock().await;
    dispatch(&mut host, request).await
}

/// Resolve the current editor before routing any recording request. Live operations additionally require
/// the matching native child. Recovery uses the durable owner and session receipt and can proceed
/// without that child.
async fn dispatch(host: &mut Host, request: Request) -> Result<Value> {
    let actor = authorize(host).await?.editor()?;
    let (id, message) = match request {
        Request::Open {
            workspace,
            version,
            resource,
            path,
        } => {
            if host.recorder.is_some() || !safe_path(&path) {
                return Err(DENIED);
            }
            let origin = environment(host, &workspace, &resource, &version).await?;
            // The identity can change while fetching the two environment records.
            if authorize(host).await?.editor()? != actor {
                return Err(DENIED);
            }
            let recorder = Recorder::launch(host, actor)?;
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
        Request::Choose { id, target, action } => (
            id.to_string(),
            json!({"op":"choose","target":target,"action":action}),
        ),
        Request::Capture { id, capture } => {
            (id.to_string(), json!({"op":"capture","capture":capture}))
        }
        Request::Preview { id, capture, query } if query.valid() => (
            id.to_string(),
            json!({"op":"capture","capture":capture,"query":query}),
        ),
        Request::Prepare { id } => (id, json!({"op":"prepare"})),
        Request::Poll { id } => (id, json!({"op":"poll"})),
        // The renderer echoes an owner for stale-view detection. Compare it with the host's current
        // origin, account and workspace before disclosing even the presence of a pending script.
        Request::Pending { owner } if owner == owner_key(&host.origin, &actor, &host.selected) => {
            return Ok(json!({"id": export::pending(&host.profile,&owner).await?}));
        }
        Request::Resume { owner, id }
            if owner == owner_key(&host.origin, &actor, &host.selected) =>
        {
            export::publish(&host.profile, &owner, id).await?;
            return Ok(json!({}));
        }
        // Leaving is a deliberate draft-only exit. Release only the matching child, without confirming
        // or deleting a staged export that may still need recovery.
        Request::Leave { id } => {
            if let Some(recorder) = &host.recorder {
                if recorder.id != id.to_string()
                    || recorder.actor != actor
                    || recorder.workspace != host.selected
                {
                    return Err(DENIED);
                }
                host.recorder = None;
            }
            return Ok(json!({}));
        }
        // The live path snapshots once and stages before teardown. A retry may find no child after a
        // successful stage, so both paths converge on owner-scoped publication.
        Request::Close { id } => {
            let owner = owner_key(&host.origin, &actor, &host.selected);
            if let Some(recorder) = host.recorder.as_ref() {
                if recorder.id != id.to_string()
                    || recorder.actor != actor
                    || recorder.workspace != host.selected
                {
                    return Err(DENIED);
                }
                // Freeze before staging. A full disk must leave the producer available for another attempt.
                let data = recorder.call(json!({"op":"snapshot"})).await?;
                if authorize(host).await?.editor()? != actor {
                    return Err(DENIED);
                }
                // Authorization could change while waiting for the child snapshot. The recheck above
                // must succeed before its source can enter persistent storage under the captured owner.
                export::stage(
                    &host.profile,
                    &owner,
                    id,
                    data["source"].as_str().ok_or(FAILED)?,
                )
                .await?;
                // Once the private store owns the bytes, child shutdown no longer determines export
                // success. A missing close acknowledgement must not discard the durable work that can
                // now be published.
                if let Some(recorder) = host.recorder.take() {
                    let _ = recorder.call(json!({"op":"close"})).await;
                }
            }
            // A second close can arrive after the host has already closed the browser or the IPC reply was lost.
            if authorize(host).await?.editor()? != actor {
                return Err(DENIED);
            }
            export::publish(&host.profile, &owner, id).await?;
            return Ok(json!({}));
        }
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
    // A structured refusal still belongs to this command. Keep the child available for
    // correction, unlike a malformed or missing reply that leaves the stream out of sync.
    if data["denied"] == true {
        return Err(DENIED);
    }
    Ok(data)
}

/// Local state for one server, account and workspace. A change in ownership or write access
/// replaces the entire state so that old table IDs and SQLite handles cannot cross scopes.
#[derive(Default)]
pub struct Editing {
    store: store::Store,
    owner: String,
    tables: choices::Tables,
}

fn page(rows: impl Iterator<Item = Value>, query: &Value, revision: u64) -> Result<Value> {
    let query = query.as_object().ok_or(DENIED)?;
    if query
        .keys()
        .any(|k| !matches!(k.as_str(), "page" | "size" | "q"))
    {
        return Err(DENIED);
    }
    let number = query
        .get("page")
        .map_or(Some(1), Value::as_u64)
        .ok_or(DENIED)?;
    let size = query
        .get("size")
        .map_or(Some(25), Value::as_u64)
        .ok_or(DENIED)?;
    let text = query
        .get("q")
        .map_or(Some(""), Value::as_str)
        .ok_or(DENIED)?
        .trim()
        .to_lowercase();
    if !(1..=1000000).contains(&number) || !(1..=100).contains(&size) || text.len() > 512 {
        return Err(DENIED);
    }
    let start = (number - 1) * size;
    let mut total = 0u64;
    let mut items = vec![];
    // Candidate IDs already refer to the original editing order. Count every eligible match
    // while retaining only the requested page, including an empty page beyond the final row.
    for row in rows {
        let label = row["label"]
            .as_str()
            .or_else(|| row["value"]["label"].as_str())
            .unwrap_or("");
        if !label.to_lowercase().contains(&text)
            && !row["id"]
                .as_str()
                .unwrap_or("")
                .to_lowercase()
                .contains(&text)
            && !row["value"]["cells"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|cell| {
                    cell["text"]
                        .as_str()
                        .is_some_and(|v| v.to_lowercase().contains(&text))
                })
        {
            continue;
        }
        if (start..start + size).contains(&total) {
            items.push(row);
        }
        total += 1;
    }
    Ok(json!({
        "page": number,
        "size": size,
        "items": items,
        "total": total,
        "totalPages": total.div_ceil(size),
        "revision": revision
    }))
}

/// Creates a new private file at a host-derived path. Existing entries are never truncated.
/// A caller reopening a draft database must independently validate the existing file.
pub(super) fn private_file(path: &Path) -> std::io::Result<fs::File> {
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

struct Access {
    actor: String,
    writable: bool,
}

impl Access {
    fn editor(self) -> Result<String> {
        self.writable.then_some(self.actor).ok_or(DENIED)
    }
}

// An archived membership retains its original role. The effective grants on this exact
// workspace decide whether the same employee can still restore or edit a local draft.
fn access(me: &Value, workspace: &str) -> Result<Access> {
    let m = member(me, workspace)?;
    let grants = m["permissions"].as_array().ok_or(DENIED)?;
    if !matches!(m["role"].as_str(), Some("EDITOR" | "ADMIN"))
        || !grants.iter().any(|p| p == "view")
    {
        return Err(DENIED);
    }
    let actor = me["accountId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .ok_or(DENIED)?;
    Ok(Access {
        actor,
        writable: m["archived"] == false && grants.iter().any(|p| p == "edit"),
    })
}

// SQLite and the renderer both use the compact JSON array as a text key. Preserve
// component order and escaping when matching a live session against a stored draft.
fn owner_key(origin: &str, actor: &str, workspace: &str) -> String {
    json!([origin, actor, workspace]).to_string()
}

// Drop the old child and any writable SQLite connection as soon as the host learns that
// the editor lost access. Re-granting a permission cannot resurrect a retired session.
fn reconcile(host: &mut Host, current: Option<&Access>) {
    if current.is_none_or(|a| !a.writable)
        || host.recorder.as_ref().is_some_and(|r| {
            current.is_none_or(|a| a.actor != r.actor) || r.workspace != host.selected
        })
    {
        host.recorder = None;
    }
    if !host.editing.owner.is_empty()
        && current.is_none_or(|a| {
            host.editing.owner != owner_key(&host.origin, &a.actor, &host.selected)
                || host.editing.store.writable() != a.writable
        })
    {
        host.editing = Editing::default();
    }
}

/// Applies the latest identity snapshot to open recording state. A missing or unreadable
/// membership retires the session even when the selected workspace ID has not changed.
pub(super) fn refresh(host: &mut Host, me: Option<&Value>) {
    let current = me.and_then(|identity| access(identity, &host.selected).ok());
    reconcile(host, current.as_ref());
}

async fn authorize(host: &mut Host) -> Result<Access> {
    let current = host
        .identity()
        .await
        .and_then(|me| access(&me, &host.selected));
    reconcile(host, current.as_ref().ok());
    current.map_err(|_| DENIED)
}

/// Reads or changes local drafts and temporary selector tables. The host mutex serializes
/// profile changes, authorization and database operations. SQLite fences competing processes.
/// Recovery may list or read existing drafts. Temporary tables require current edit access.
#[tauri::command]
pub async fn recording_data(
    window: WebviewWindow,
    session: Session<'_>,
    table: bool,
    command: Value,
) -> Result<Value> {
    check(&window)?;
    let mut host = session.lock().await;
    data(&mut host, table, command).await
}

async fn data(host: &mut Host, table: bool, mut command: Value) -> Result<Value> {
    if command["workspaceId"] != host.selected
        || command.to_string().len() > if table { 1024 * 1024 } else { 10 * 1024 * 1024 }
    {
        return Err(DENIED);
    }
    let Access { actor, writable } = authorize(host).await?;
    if table && !writable {
        return Err(DENIED);
    }
    let owner = owner_key(&host.origin, &actor, &host.selected);
    if owner != host.editing.owner {
        host.editing = Editing {
            owner: owner.clone(),
            store: store::Store::new(writable),
            ..Default::default()
        };
    }
    if !table {
        // The renderer echoes its original owner to catch delayed requests after sign-in.
        // Only the independently derived key is used in the database and migration ledger.
        if command["owner"] != owner {
            return Err(DENIED);
        }
        let map = command.as_object_mut().ok_or(DENIED)?;
        map.remove("owner");
        map.remove("workspaceId");
        return store::execute(
            &host.editing.store,
            &host.profile,
            &owner,
            &format!("USER:{actor}"),
            command,
        )
        .await;
    }
    command.as_object_mut().ok_or(DENIED)?.remove("workspaceId");
    host.editing.tables.run(command)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recording_owner_matches_existing_text_keys_and_separates_each_scope() {
        let base = "https://example.test";
        let owner = owner_key(base, "actor", "space");
        assert_eq!(owner, r#"["https://example.test","actor","space"]"#);
        assert_ne!(owner, owner_key("https://other.test", "actor", "space"));
        assert_ne!(owner, owner_key(base, "other", "space"));
        assert_ne!(owner, owner_key(base, "actor", "other"));
        assert_eq!(
            owner_key(base, "a\"b", "c\\d"),
            r#"["https://example.test","a\"b","c\\d"]"#
        );
    }

    #[test]
    fn recording_access_requires_current_grants_in_addition_to_the_original_role() {
        let identity = |role: &str, archived: Value, grants: Value| {
            json!({"accountId":"actor","workspaces":[{
                "workspaceId":"space","role":role,"permissions":grants,"archived":archived
            }]})
        };
        let both = json!(["view", "edit"]);
        for role in ["EDITOR", "ADMIN"] {
            let me = identity(role, json!(false), both.clone());
            assert_eq!(access(&me, "space").unwrap().editor().unwrap(), "actor");
            assert!(access(&me, "other").is_err());
            for stale in [
                identity(role, json!(true), both.clone()),
                identity(role, Value::Null, both.clone()),
                identity(role, json!("false"), both.clone()),
                identity(role, json!(false), json!(["view"])),
            ] {
                assert_eq!(access(&stale, "space").unwrap().editor(), Err(DENIED));
            }
            for missing in [json!([]), json!(["edit"]), Value::Null, json!("view edit")] {
                assert!(access(&identity(role, json!(false), missing), "space").is_err());
            }
        }
        for role in ["VIEWER", "EXECUTOR", "OWNER"] {
            assert!(access(&identity(role, json!(false), both.clone()), "space").is_err());
        }
    }

    #[test]
    fn recording_requires_an_exact_published_environment_from_the_approved_origin() {
        let allowed = "https://example.test";
        let current = json!({"id":"a","kind":"ENVIRONMENT","workspaceId":"w","status":"PUBLISHED"});
        let published = json!({"id":"v","workspaceId":"w","resourceId":"a",
            "content":{"kind":"ENVIRONMENT","document":{"baseURL":"https://example.test/"}}});
        let check = |item, version| approved_environment("w", "a", "v", allowed, &item, &version);
        assert!(check(current.clone(), published.clone()).is_ok());
        for (field, value) in [
            ("id", "v"),
            ("workspaceId", "other"),
            ("kind", "CASE"),
            ("status", "ARCHIVED"),
            ("status", "DRAFT"),
            ("status", ""),
        ] {
            let mut invalid = current.clone();
            invalid[field] = json!(value);
            assert_eq!(check(invalid, published.clone()), Err(DENIED));
        }
        for (field, value) in [
            ("/workspaceId", "other"),
            ("/resourceId", "v"),
            ("/id", "a"),
            ("/content/kind", "CASE"),
            ("/content/document/baseURL", "https://other.test"),
            ("/content/document/baseURL", "https://user@example.test"),
            ("/content/document/baseURL", "https://example.test:9443"),
            ("/content/document/baseURL", "https://example.test/path"),
            ("/content/document/baseURL", "https://example.test/?query"),
        ] {
            let mut invalid = published.clone();
            *invalid.pointer_mut(field).unwrap() = json!(value);
            assert_eq!(check(current.clone(), invalid), Err(DENIED));
        }
        assert_eq!(
            check(current, json!({"id":"v","body":{"baseUrl":allowed}})),
            Err(DENIED)
        );
    }

    #[test]
    fn annotation_reads_require_typed_ids_actions_and_bounded_preview() {
        let id = Uuid::new_v4();
        for action in [
            "catalog",
            "click",
            "fill",
            "captureOptions",
            "bindColumn",
            "extractData",
        ] {
            assert!(
                serde_json::from_value::<Request>(
                    json!({"op":"choose","id":id,"target":id,"action":action})
                )
                .is_ok()
            );
        }
        for bad in [
            json!({"op":"choose","id":id,"target":id,"action":"evaluate"}),
            json!({"op":"capture","id":id,"capture":id,"selector":"input"}),
            json!({"op":"capture","id":id,"capture":"../private"}),
            json!({"op":"preview","id":id,"capture":id,"query":null}),
            json!({"op":"preview","id":id,"capture":id,"query":{"offset":3}}),
        ] {
            assert!(serde_json::from_value::<Request>(bad).is_err());
        }
        for q in [
            json!({"page":0}),
            json!({"size":101}),
            json!({"q":"😀".repeat(128)}),
            json!({"sort":"key:asc"}),
        ] {
            assert!(!serde_json::from_value::<PreviewQuery>(q).unwrap().valid());
        }
        let valid = json!({"page":2,"size":25,"sort":"position:desc"});
        let query = serde_json::from_value::<PreviewQuery>(valid.clone()).unwrap();
        assert!(query.valid());
        assert_eq!(json!(query), valid);
    }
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
