//! Host-only device enrollment. The visible challenge is scoped to the active
//! employee and workspace. Neither the grant nor the device token enters IPC.
use crate::{Host, Result, Scope, Session, check, connection, ipc, lifecycle};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tauri::WebviewWindow;
use uuid::Uuid;
const DENIED: &str = "ENROLLMENT_DENIED";
const STORAGE: &str = "DEVICE_STORAGE_UNAVAILABLE";
const RECORD: &str = "device-binding.json";

pub(super) struct Challenge {
    id: Uuid,
    code: String,
    name: String,
    user: String,
    workspace: String,
    epoch: u64,
    at: Instant,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Approval {
    enrollment_id: Uuid,
    user_code: String,
    workspace_id: String,
    private: bool,
    shared_with_user_ids: Vec<Uuid>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    origin: String,
    scope: Scope,
}

pub(super) fn engine() -> Result<&'static str> {
    veriq_worker_contract::engine::lookup(env::consts::OS, env::consts::ARCH)
        .map(|engine| engine.id)
        .ok_or(DENIED)
}

fn save_private(path: &Path, bytes: &[u8]) -> Result<()> {
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path)
            .map_err(|_| STORAGE)?
    };
    #[cfg(windows)]
    let mut file = veriq_platform_native::create_private_file(path).map_err(|_| STORAGE)?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|_| STORAGE)
}

fn storage_enabled() -> Result<()> {
    #[cfg(target_os = "linux")]
    if env::var("VERIQ_ALLOW_PRIVATE_DEVICE_FILE").as_deref() != Ok("1") {
        return Err(STORAGE);
    }
    Ok(())
}
fn directory(root: &Path, id: &str) -> Result<PathBuf> {
    let uuid = Uuid::parse_str(id).map_err(|_| DENIED)?;
    if uuid.is_nil() || uuid.to_string() != id {
        return Err(DENIED);
    }
    let path = root.join(format!("d-{}", &uuid.simple().to_string()[..16]));
    #[cfg(unix)]
    if path.join("agent.sock").as_os_str().as_encoded_bytes().len()
        >= if cfg!(target_os = "macos") { 104 } else { 108 }
    {
        return Err(STORAGE);
    }
    Ok(path)
}

fn external() -> bool {
    [
        "VERIQ_TOKEN_FILE",
        "VERIQ_CREDENTIAL_TARGET",
        "VERIQ_DEVICE",
    ]
    .iter()
    .any(|k| env::var_os(k).is_some())
}

impl Host {
    pub(super) fn runtime(&self) -> &Path {
        self.enrolled.as_deref().unwrap_or(&self.profile)
    }
    pub(super) fn load_device(&mut self) -> Result<()> {
        self.challenge = None;
        let file = self.profile.join(RECORD);
        let meta = match file.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(STORAGE),
            Ok(m) => m,
        };
        if external() || !meta.is_file() || meta.len() > 4096 {
            return Err(DENIED);
        }
        #[cfg(windows)]
        veriq_platform_native::private_path(&file, false).map_err(|_| STORAGE)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.nlink() != 1
                || meta.mode() & 0o077 != 0
                || meta.uid() != rustix::process::geteuid().as_raw()
            {
                return Err(STORAGE);
            }
        }
        let record: Binding =
            serde_json::from_slice(&fs::read(file).map_err(|_| STORAGE)?).map_err(|_| DENIED)?;
        if record.origin != self.origin
            || Uuid::parse_str(&record.scope.user).is_err()
            || Uuid::parse_str(&record.scope.workspace).is_err()
        {
            return Err(DENIED);
        }
        let profile = directory(&self.profile, &record.scope.device)?;
        connection::verify_profile(&profile)?;
        self.selected = record.scope.workspace.clone();
        self.binding = record.scope;
        self.enrolled = Some(profile);
        Ok(())
    }
    fn vacant(&self) -> Result<()> {
        if external()
            || !self.binding.device.is_empty()
            || self
                .profile
                .join(RECORD)
                .try_exists()
                .map_err(|_| STORAGE)?
            || self
                .profile
                .join("database/runtime.db")
                .try_exists()
                .map_err(|_| STORAGE)?
        {
            return Err(DENIED);
        }
        storage_enabled()?;
        connection::verify_profile(&self.profile)?;
        engine().map(drop)
    }
    async fn enroll_user(&self) -> Result<String> {
        self.vacant()?;
        let me = self.identity().await?;
        let user = me["accountId"].as_str().ok_or(DENIED)?;
        if Uuid::parse_str(user).is_err()
            || Uuid::parse_str(&self.selected).is_err()
            || !lifecycle::manager(&me, &self.selected)
        {
            return Err(DENIED);
        }
        Ok(user.to_owned())
    }
    async fn revoke_binding(&self, device: &str) -> Result<()> {
        self.send(
            self.client
                .post(format!(
                    "{}/api/v1/workspaces/{}/devices/{device}/revoke",
                    self.origin, self.selected
                ))
                .json(&json!({})),
        )
        .await
        .map(drop)
    }
}

#[tauri::command]
pub async fn enroll(window: WebviewWindow, session: Session<'_>, name: String) -> Result<Value> {
    check(&window)?;
    let mut host = session.lock().await;
    let name = name.trim();
    if name.is_empty() || name.len() > 200 || name.chars().any(char::is_control) {
        return Err(DENIED);
    }
    let user = host.enroll_user().await?;
    let id = Uuid::new_v4();
    let code = Uuid::new_v4().simple().to_string()[..10].to_ascii_uppercase();
    host.challenge = Some(Challenge {
        id,
        code: code.clone(),
        name: name.into(),
        user,
        workspace: host.selected.clone(),
        epoch: host.streams.epoch,
        at: Instant::now(),
    });
    Ok(json!({"id":id,"userCode":code}))
}

fn matches_challenge(c: &Challenge, a: &Approval, host: &Host) -> bool {
    c.epoch == host.streams.epoch
        && c.workspace == host.selected
        && a.workspace_id == c.workspace
        && c.id == a.enrollment_id
        && c.code == a.user_code
        && a.shared_with_user_ids.is_empty()
        && c.at.elapsed() < Duration::from_secs(300)
}

async fn exchange(host: &Host, device: &str, grant: &str) -> Result<String> {
    if grant.len() != 64 || !grant.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(DENIED);
    }
    let mut reply = veriq_telemetry::control_request(
        &veriq_telemetry::TraceContext::new(),
        "desktop.control",
        host.client
            .post(format!("{}/api/v1/runtime/enroll", host.origin))
            .json(&json!({"enrollmentToken":grant})),
    )
    .await
    .map_err(|_| "HOST_UNAVAILABLE")?;
    if !reply.status().is_success() {
        return Err(DENIED);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = reply.chunk().await.map_err(|_| DENIED)? {
        if bytes.len() + chunk.len() > 4096 {
            return Err(DENIED);
        }
        bytes.extend_from_slice(&chunk);
    }
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| DENIED)?;
    let token = data["token"].as_str().ok_or(DENIED)?;
    if data["runtimeId"] != device
        || token.len() != 64
        || !token.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(DENIED);
    }
    Ok(token.to_owned())
}

fn persist(root: &Path, record: &Binding, token: &str) -> Result<()> {
    let device = &record.scope.device;
    let dir = directory(root, device)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|_| STORAGE)?;
    }
    #[cfg(windows)]
    {
        if dir.try_exists().map_err(|_| STORAGE)? {
            return Err(STORAGE);
        }
        veriq_platform_native::private_directory(&dir).map_err(|_| STORAGE)?;
        save_private(&dir.join("owner.lock"), b"")?;
    }
    save_private(&dir.join("nonce"), Uuid::new_v4().to_string().as_bytes())?;
    let temp = dir.join("binding");
    save_private(&temp, &serde_json::to_vec(record).map_err(|_| STORAGE)?)?;
    #[cfg(target_os = "linux")]
    save_private(&dir.join("device.token"), token.as_bytes())?;
    #[cfg(any(windows, target_os = "macos"))]
    veriq_platform_native::create_credential(&format!("VeriQ/{device}"), token)
        .map_err(|_| STORAGE)?;
    // Commit only after the credential and private files are durable. A second
    // desktop can win the race. Never overwrite its identity or keep our token.
    let publish = || -> std::io::Result<()> {
        #[cfg(unix)]
        {
            fs::File::open(&dir)?.sync_all()?;
            rustix::fs::renameat_with(
                rustix::fs::CWD,
                &temp,
                rustix::fs::CWD,
                root.join(RECORD),
                rustix::fs::RenameFlags::NOREPLACE,
            )?;
        }
        #[cfg(windows)]
        veriq_platform_native::rename(&temp, &root.join(RECORD))?;
        Ok(())
    };
    if publish().is_err() {
        erase(&dir, device)?;
        return Err(STORAGE);
    }
    #[cfg(unix)]
    fs::File::open(root)
        .and_then(|f| f.sync_all())
        .map_err(|_| STORAGE)?;
    Ok(())
}

fn erase(_dir: &Path, _device: &str) -> Result<()> {
    #[cfg(target_os = "linux")]
    fs::remove_file(_dir.join("device.token")).map_err(|_| STORAGE)?;
    #[cfg(any(windows, target_os = "macos"))]
    veriq_platform_native::delete_credential(&format!("VeriQ/{_device}")).map_err(|_| STORAGE)?;
    Ok(())
}

#[tauri::command]
pub async fn approve_device(
    window: WebviewWindow,
    session: Session<'_>,
    approval: Approval,
) -> Result<()> {
    check(&window)?;
    let _guard = lifecycle::STOP.try_acquire().map_err(|_| "HOST_BUSY")?;
    let challenge = {
        let mut host = session.lock().await;
        let c = host.challenge.take().ok_or(DENIED)?;
        if !matches_challenge(&c, &approval, &host) || host.enroll_user().await? != c.user {
            return Err(DENIED);
        }
        c
    };
    let mode = if approval.private {
        "私有 / Private"
    } else {
        "工作区共享 / Workspace shared"
    };
    let message = format!(
        "绑定设备 / Enroll device\n{} · {mode}\n{}\n{}\n{}",
        challenge.name,
        challenge.workspace,
        challenge.code,
        session.lock().await.origin
    );
    if !lifecycle::confirm(&window, &message).await {
        return Err(DENIED);
    }
    check(&window)?;
    let mut host = session.lock().await;
    if !matches_challenge(&challenge, &approval, &host)
        || host.enroll_user().await? != challenge.user
    {
        return Err(DENIED);
    }
    let body = json!({"engineId":engine()?,"name":challenge.name,"sharedWithWorkspace":!approval.private,"quota":1});
    let grant = host
        .send(
            host.client
                .post(format!(
                    "{}/api/v1/workspaces/{}/devices",
                    host.origin, host.selected
                ))
                .json(&body),
        )
        .await?;
    let device = Uuid::parse_str(grant["runtimeId"].as_str().ok_or(DENIED)?)
        .map_err(|_| DENIED)?
        .to_string();
    let result = async {
        let token = exchange(
            &host,
            &device,
            grant["enrollmentToken"].as_str().ok_or(DENIED)?,
        )
        .await?;
        if host.enroll_user().await? != challenge.user {
            return Err(DENIED);
        }
        let record = Binding {
            origin: host.origin.clone(),
            scope: Scope {
                user: challenge.user,
                workspace: challenge.workspace,
                device: device.clone(),
            },
        };
        persist(&host.profile, &record, &token)?;
        host.load_device()
    }
    .await;
    if let Err(error) = result {
        host.revoke_binding(&device)
            .await
            .map_err(|_| "DEVICE_REVOCATION_UNCONFIRMED")?;
        return Err(error);
    }
    Ok(())
}

fn current(host: &Host) -> Result<()> {
    let raw = host.profile.join(RECORD);
    let meta = raw.symlink_metadata().map_err(|_| STORAGE)?;
    if !meta.is_file() || meta.len() > 4096 {
        return Err(DENIED);
    }
    let record: Binding =
        serde_json::from_slice(&fs::read(raw).map_err(|_| STORAGE)?).map_err(|_| DENIED)?;
    if host.enrolled.is_none()
        || record.origin != host.origin
        || record.scope != host.binding
        || directory(&host.profile, &record.scope.device)? != host.runtime()
    {
        return Err(DENIED);
    }
    connection::verify_profile(host.runtime())
}
pub(super) fn credential_reference(host: &Host) -> Result<(Option<PathBuf>, Option<String>)> {
    current(host)?;
    storage_enabled()?;
    #[cfg(target_os = "linux")]
    return Ok((Some(host.runtime().join("device.token")), None));
    #[cfg(any(windows, target_os = "macos"))]
    return Ok((None, Some(format!("VeriQ/{}", host.binding.device))));
}

pub(super) async fn drained(profile: &Path) -> Result<()> {
    use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
    let path = profile.join("database/runtime.db");
    if !path.try_exists().map_err(|_| STORAGE)? {
        return Ok(());
    }
    if !path.symlink_metadata().map_err(|_| STORAGE)?.is_file() {
        return Err(STORAGE);
    }
    // The profile lock excludes its writer. A single read-only check cannot
    // reuse a connection after the profile has been retired.
    let opts = SqliteConnectOptions::new()
        .filename(&path)
        .read_only(true)
        .busy_timeout(Duration::from_secs(1));
    let mut db = SqliteConnection::connect_with(&opts)
        .await
        .map_err(|_| STORAGE)?;
    // The Agent owns migrations. Unbinding also runs before its first upgraded launch.
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut db)
        .await
        .map_err(|_| STORAGE)?;
    let clean: bool = sqlx::query_scalar(match version {
        1..=7 => {
            "SELECT NOT EXISTS(SELECT 1 FROM pending_claim)
        AND NOT EXISTS(SELECT 1 FROM attempt_journal WHERE phase!='CLOSED')
        AND NOT EXISTS(SELECT 1 FROM offline_queue WHERE receipt IS NULL AND deleted=0)"
        }
        8 => {
            "SELECT NOT EXISTS(SELECT 1 FROM veriq_pending_claim)
        AND NOT EXISTS(SELECT 1 FROM veriq_attempt_journal WHERE phase!='CLOSED')
        AND NOT EXISTS(SELECT 1 FROM veriq_offline_queue WHERE receipt IS NULL AND deleted=0)"
        }
        _ => return Err(STORAGE),
    })
    .fetch_one(&mut db)
    .await
    .map_err(|_| STORAGE)?;
    db.close().await.map_err(|_| STORAGE)?;
    if !clean {
        return Err("AGENT_BUSY");
    }
    Ok(())
}

#[tauri::command]
pub async fn unbind(window: WebviewWindow, session: Session<'_>) -> Result<()> {
    check(&window)?;
    let _guard = lifecycle::STOP.try_acquire().map_err(|_| "HOST_BUSY")?;
    let (scope, epoch, profile, nonce) = {
        let host = session.lock().await;
        current(&host)?;
        lifecycle::authorize(&host).await?;
        (
            host.binding.clone(),
            host.streams.epoch,
            host.runtime().to_path_buf(),
            ipc::read_nonce(host.runtime())?,
        )
    };
    let message = format!(
        "解除设备绑定 / Unbind device\n{}\n{}\n请先暂停并排空任务。将撤销设备凭据，保留原始报告。\nPause and \
                drain work first. Revokes device credentials and retains existing reports.",
        scope.workspace, scope.device
    );
    if !lifecycle::confirm(&window, &message).await {
        return Ok(());
    }
    check(&window)?;
    {
        let host = session.lock().await;
        if host.binding != scope || host.streams.epoch != epoch {
            return Err(DENIED);
        }
        current(&host)?;
        lifecycle::authorize(&host).await?;
        host.agent_pool.clear();
    }
    let mut lock = ipc::owner_file(&profile)?;
    match lock.try_lock() {
        Ok(()) => drained(&profile).await?,
        Err(std::fs::TryLockError::WouldBlock) => {
            lock = ipc::drained_maintenance(&profile, &scope, &nonce).await?.0
        }
        Err(_) => return Err(STORAGE),
    }
    check(&window)?;
    let mut host = session.lock().await;
    if host.binding != scope || host.streams.epoch != epoch || ipc::read_nonce(&profile)? != nonce {
        return Err(DENIED);
    }
    current(&host)?;
    lifecycle::authorize(&host).await?;
    host.revoke_binding(&scope.device).await?;
    fs::rename(host.profile.join(RECORD), profile.join("retired.json")).map_err(|_| STORAGE)?;
    host.agent_pool.clear();
    host.enrolled = None;
    host.binding = Scope {
        device: String::new(),
        user: String::new(),
        workspace: String::new(),
    };
    erase(&profile, &scope.device)?;
    drop(lock);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "linux")]
    use std::os::unix::fs::PermissionsExt;

    #[cfg(target_os = "linux")]
    fn fixture() -> (tempfile::TempDir, Host, Binding) {
        let root = tempfile::tempdir().unwrap();
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let mut host = Host::new(false).unwrap();
        host.profile = root.path().to_path_buf();
        let record = Binding {
            origin: host.origin.clone(),
            scope: Scope {
                workspace: Uuid::new_v4().to_string(),
                device: Uuid::new_v4().to_string(),
                user: Uuid::new_v4().to_string(),
            },
        };
        host.selected = record.scope.workspace.clone();
        (root, host, record)
    }

    #[test]
    fn challenge_is_bound_to_the_session_workspace_and_deadline() {
        let mut host = Host::new(false).unwrap();
        host.selected = Uuid::new_v4().to_string();
        let mut challenge = Challenge {
            id: Uuid::new_v4(),
            code: "ABCDE12345".into(),
            name: "computer".into(),
            user: Uuid::new_v4().to_string(),
            workspace: host.selected.clone(),
            epoch: host.streams.epoch,
            at: Instant::now(),
        };
        let mut a = Approval {
            enrollment_id: challenge.id,
            workspace_id: host.selected.clone(),
            user_code: challenge.code.clone(),
            private: true,
            shared_with_user_ids: vec![],
        };
        assert!(matches_challenge(&challenge, &a, &host));
        a.shared_with_user_ids.push(Uuid::new_v4());
        assert!(!matches_challenge(&challenge, &a, &host));
        a.shared_with_user_ids.clear();
        a.user_code.push('x');
        assert!(!matches_challenge(&challenge, &a, &host));
        a.user_code.pop();
        host.selected = Uuid::new_v4().to_string();
        assert!(!matches_challenge(&challenge, &a, &host));
        host.selected = challenge.workspace.clone();
        host.streams.clear();
        assert!(!matches_challenge(&challenge, &a, &host));
        challenge.epoch = host.streams.epoch;
        assert!(matches_challenge(&challenge, &a, &host));
        challenge.at -= Duration::from_secs(301);
        assert!(!matches_challenge(&challenge, &a, &host));
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn binding_survives_restart_and_cannot_be_redirected_or_replaced() {
        let (root, mut host, record) = fixture();
        let token = "c".repeat(64);
        persist(root.path(), &record, &token).unwrap();
        host.load_device().unwrap();
        assert!(host.binding == record.scope);
        let token_file = host.runtime().join("device.token");
        assert_eq!(fs::read_to_string(&token_file).unwrap(), token);
        assert_eq!(
            fs::metadata(&token_file).unwrap().permissions().mode() & 0o077,
            0
        );
        assert!(
            !fs::read_to_string(root.path().join(RECORD))
                .unwrap()
                .contains(&token)
        );
        assert!(persist(root.path(), &record, "abc").is_err());
        assert_eq!(fs::read_to_string(token_file).unwrap(), token);
        let mut other = record;
        other.scope.device = Uuid::new_v4().to_string();
        assert!(persist(root.path(), &other, &token).is_err());
        assert!(
            !directory(root.path(), &other.scope.device)
                .unwrap()
                .join("device.token")
                .exists()
        );
        current(&host).unwrap();
        host.origin = "https://example.org".into();
        assert!(current(&host).is_err());
        assert!(host.load_device().is_err());
        assert!(directory(root.path(), "../outside").is_err());
    }
}

#[cfg(test)]
mod journal_tests {
    use super::*;

    #[tokio::test]
    async fn unbind_requires_no_unconfirmed_attempts_or_pending_transfers() {
        use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("database");
        fs::create_dir(&dir).unwrap();
        let mut db = SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(dir.join("runtime.db"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
        assert!(drained(root.path()).await.is_err());
        sqlx::raw_sql("CREATE TABLE pending_claim(id INTEGER); CREATE TABLE attempt_journal(phase TEXT); CREATE \
                TABLE offline_queue(receipt TEXT,deleted INTEGER); PRAGMA user_version=7; INSERT INTO \
                pending_claim VALUES(1)").execute(&mut db).await.unwrap();
        assert_eq!(drained(root.path()).await, Err("AGENT_BUSY"));
        sqlx::raw_sql(
            "DELETE FROM pending_claim;
            ALTER TABLE pending_claim RENAME TO veriq_pending_claim;
            ALTER TABLE attempt_journal RENAME TO veriq_attempt_journal;
            ALTER TABLE offline_queue RENAME TO veriq_offline_queue;
            PRAGMA user_version=8",
        )
        .execute(&mut db)
        .await
        .unwrap();
        assert!(drained(root.path()).await.is_ok());
        for (insert, clear) in [
            (
                "INSERT INTO veriq_pending_claim VALUES(1)",
                "DELETE FROM veriq_pending_claim",
            ),
            (
                "INSERT INTO veriq_attempt_journal VALUES('QUARANTINED')",
                "UPDATE veriq_attempt_journal SET phase='CLOSED'",
            ),
            (
                "INSERT INTO veriq_offline_queue VALUES(NULL,0)",
                "UPDATE veriq_offline_queue SET receipt='synced'",
            ),
        ] {
            sqlx::query(insert).execute(&mut db).await.unwrap();
            assert_eq!(drained(root.path()).await, Err("AGENT_BUSY"));
            sqlx::query(clear).execute(&mut db).await.unwrap();
            drained(root.path()).await.unwrap();
        }
    }
}
