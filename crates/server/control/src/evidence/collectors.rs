//! Collect a bounded view of one authorized source without passing process credentials to subprocesses.
//! Temporary clones, frozen evidence and journal records have distinct lifetimes. Only a database
//! transaction can establish ownership of a frozen tree after the writer loses its connection.

use super::*;
mod journal;
/// Keep recovery and retirement on the same volume validation path as normal reads.
pub(crate) use journal::{remove_snapshot, sweep};
#[cfg(test)]
mod tests;
use destinations::Grant;
use std::{path::Path, process::Stdio};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt},
    process::Command,
};

const FAILED: Fault = Fault(502, "EVIDENCE_SOURCE_UNAVAILABLE");
const LIMIT: Fault = Fault(413, "EVIDENCE_SOURCE_LIMIT");
const MAX: u64 = 4 * 1024 * 1024;
static READERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

/// A connectivity check may discard this result. A running attempt freezes any checkout before registration.
pub(super) struct Capture {
    /// Persist only the scoped log projection or the identity of the selected Git commit.
    pub data: Value,
    /// Log sources have no repository. A Git clone remains private until explicitly frozen.
    pub checkout: Option<Checkout>,
}

/// A private clone may contain authentication helpers and must never become the shared evidence directory.
/// Holding the owner file lock keeps startup cleanup from mistaking a long clone for an abandoned one.
pub(crate) struct Checkout {
    _lock: std::fs::File,
    root: TempDir,
}
/// Cluster volume identity is checked at each use, including retries of interrupted archive work.
pub(crate) fn repository_root() -> Result<PathBuf> {
    if let Some(p) = std::env::var_os("VERIQ_REPOSITORIES") {
        let path = PathBuf::from(p);
        checked(path.is_absolute(), INVALID)?;
        if std::env::var("VERIQ_MODE").as_deref() == Ok("cluster") {
            journal::verify_volume(&path)?;
        }
        return Ok(path);
    }
    checked(
        std::env::var("VERIQ_MODE").as_deref() != Ok("cluster"),
        FAILED,
    )?;
    Ok(
        PathBuf::from(std::env::var("VERIQ_STORE").unwrap_or_else(|_| "work/artifacts".into()))
            .join("repositories"),
    )
}
/// Refuse alternate UUID spellings and paths that are not server-issued snapshot identifiers.
pub(crate) fn snapshot_path(key: &str) -> Result<PathBuf> {
    checked(journal::valid(key), FAILED)?;
    Ok(repository_root()?.join(key))
}
/// A durable copy awaiting its database outcome. Dropping it releases the lock but retains the journal.
pub(crate) struct Snapshot {
    /// This server-generated identifier links the directory, its journal and its SQL owner.
    pub key: String,
    /// Count copied Git metadata and objects only, excluding the temporary worktree and authentication files.
    pub bytes: i64,
    // Keep the writer lock until the transaction completes or its future is dropped.
    pending: journal::Intent,
}
impl Snapshot {
    /// A confirmed commit releases the intent, never the directory already owned by SQL.
    pub(crate) fn committed(self) {
        self.pending.finish();
    }
}
impl Checkout {
    /// Preserve a credential-free immutable checkout across a lost SQL acknowledgement.
    pub(crate) fn freeze(self) -> Result<Snapshot> {
        use std::fs;
        let base = repository_root()?;
        if std::env::var("VERIQ_MODE").as_deref() != Ok("cluster") {
            fs::create_dir_all(&base).map_err(|_| FAILED)?;
        }
        let key = id();
        #[cfg(unix)]
        let shared = {
            use std::os::unix::fs::MetadataExt;
            let mode = fs::symlink_metadata(&base).map_err(|_| FAILED)?.mode();
            let enabled = mode & 0o2000 != 0 && std::env::var_os("VERIQ_REPOSITORIES").is_some();
            checked(!enabled || mode & 0o777 == 0o770, FAILED)?;
            enabled
        };
        let path = base.join(&key);
        checked(!path.try_exists().map_err(|_| FAILED)?, FAILED)?;
        // Reserve the key before creating its tree. The journal must survive even when a crash
        // interrupts the copy before the attempt has an opportunity to insert its SQL row.
        let pending = journal::Intent::begin(&base, &key)?;
        let dir = tempfile::Builder::new()
            .prefix(&key)
            .rand_bytes(0)
            .tempdir_in(&base)
            .map_err(|_| FAILED)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(
                &path,
                fs::Permissions::from_mode(if shared { 0o2770 } else { 0o700 }),
            )
            .map_err(|_| FAILED)?;
        }
        let from = self.root.path().join("repo");
        let dest = path.join("repo");
        // Never retain credentials, working tree symlinks or a remote URL.
        fs::create_dir(&dest).map_err(|_| FAILED)?;
        #[cfg(unix)]
        if shared {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dest, fs::Permissions::from_mode(0o2770)).map_err(|_| FAILED)?;
        }
        let mut stack = vec![(from.join(".git"), dest.join(".git"))];
        let mut bytes = 0i64;
        while let Some((src, out)) = stack.pop() {
            fs::create_dir(&out).map_err(|_| FAILED)?;
            #[cfg(unix)]
            if shared {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&out, fs::Permissions::from_mode(0o2770))
                    .map_err(|_| FAILED)?;
            }
            for item in fs::read_dir(&src).map_err(|_| FAILED)? {
                let item = item.map_err(|_| FAILED)?;
                let kind = item.file_type().map_err(|_| FAILED)?;
                let target = out.join(item.file_name());
                if kind.is_dir() {
                    stack.push((item.path(), target));
                } else if kind.is_file() && item.file_name() != "config" {
                    bytes += fs::copy(item.path(), &target).map_err(|_| FAILED)? as i64;
                    #[cfg(unix)]
                    if shared {
                        use std::os::unix::fs::PermissionsExt;
                        fs::set_permissions(&target, fs::Permissions::from_mode(0o440))
                            .map_err(|_| FAILED)?;
                    }
                }
            }
        }
        // Resolve the volume again after a potentially slow copy. A vanished or replaced mount
        // cannot authorize registration of evidence written through a different directory.
        checked(repository_root()? == base, FAILED)?;
        journal::sync_directory(&base)?;
        // From here on, a dropped future cannot tell us whether MySQL accepted COMMIT.
        let _ = dir.keep();
        Ok(Snapshot {
            key,
            bytes,
            pending,
        })
    }
}
/// Keep credentials under the process-private temporary root, even on shared-storage deployments.
fn temporary() -> Result<Checkout> {
    let root = tempfile::Builder::new()
        .prefix("veriq-checkout-")
        .tempdir()
        .map_err(|_| FAILED)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o700))
            .map_err(|_| FAILED)?;
    }
    let file = std::fs::File::create_new(root.path().join(".owner")).map_err(|_| FAILED)?;
    file.try_lock().map_err(|_| FAILED)?;
    Ok(Checkout { root, _lock: file })
}

/// Reclaim only old, private checkouts owned by this process account after obtaining their owner lock.
/// A frozen snapshot has a separate recovery protocol that requires a database ownership check.
#[cfg(unix)]
pub(crate) fn reap() {
    use std::os::unix::fs::MetadataExt;
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry
            .file_name()
            .to_string_lossy()
            .starts_with("veriq-checkout-")
        {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        // SAFETY: geteuid reads the uid of this process without arguments.
        if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
            continue;
        }
        let Ok(lock) = std::fs::File::open(entry.path().join(".owner")) else {
            continue;
        };
        if lock.try_lock().is_ok()
            && meta
                .modified()
                .ok()
                .and_then(|m| m.elapsed().ok())
                .is_some_and(|d| d.as_secs() > 60)
        {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}
fn private(path: &Path, value: &str, executable: bool) -> Result<()> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(if executable { 0o700 } else { 0o600 });
    }
    opts.write(true)
        .create_new(true)
        .open(path)
        .and_then(|mut f| writeln!(f, "{value}"))
        .map_err(|_| FAILED)
}
/// Build a noninteractive child with its own home and a fixed search path.
/// Inherited proxy, credential helper and SSH agent variables could override the authorized destination.
fn command(program: &str, root: &Path) -> Command {
    let mut c = Command::new(program);
    c.env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin")
        .env("HOME", root)
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    c.process_group(0);
    c
}
#[cfg(unix)]
struct Group(i32);
#[cfg(unix)]
impl Drop for Group {
    fn drop(&mut self) {
        // SAFETY: only signal the private group of this still-owned subprocess.
        unsafe {
            libc::kill(-self.0, libc::SIGKILL);
        }
    }
}
/// Execute a collector command within the output budget and expose only locally classified failures.
/// On Unix, cancellation must terminate its helpers as well as the direct child holding the stdout pipe.
pub(crate) async fn run(cmd: &mut Command) -> Result<Vec<u8>> {
    let ssh = cmd.as_std().get_program() == "ssh";
    let mut child = cmd.spawn().map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound if ssh => Fault(502, "EVIDENCE_SSH_MISSING"),
        _ => FAILED,
    })?;
    #[cfg(unix)]
    let group = Group(child.id().ok_or(FAILED)? as i32);
    // One extra byte distinguishes a complete response at the limit from a truncated success.
    // Returning on overflow drops the process guard before a blocked producer can stall this worker.
    let mut bytes = Vec::new();
    child
        .stdout
        .take()
        .ok_or(FAILED)?
        .take(MAX + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| FAILED)?;
    checked(bytes.len() <= MAX as usize, LIMIT)?;
    let status = child.wait().await.map_err(|_| FAILED)?;
    #[cfg(unix)]
    std::mem::forget(group);
    // SSH reports transport errors as 255 and otherwise returns the remote
    // command's status. Do not capture stderr or reveal the remote path.
    if ssh && !status.success() {
        return Err(match status.code() {
            Some(255) | None => Fault(502, "EVIDENCE_SSH_CONNECT_FAILED"),
            Some(_) => Fault(502, "EVIDENCE_SSH_READ_FAILED"),
        });
    }
    checked(status.success(), FAILED)?;
    Ok(bytes)
}
const SSH: &[&str] = &[
    "-F",
    "/dev/null",
    "-oBatchMode=yes",
    "-oIdentitiesOnly=yes",
    "-oStrictHostKeyChecking=yes",
    "-oGlobalKnownHostsFile=/dev/null",
    "-oConnectTimeout=5",
    "-oForwardAgent=no",
    "-oClearAllForwardings=yes",
];
/// Start with all transfer protocols disabled. Only a validated clone may enable its selected protocol.
/// A reader of existing evidence cannot silently obtain missing objects from a configured remote.
pub(crate) fn git(root: &Path) -> Command {
    let mut cmd = command("git", root);
    cmd.env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ALLOW_PROTOCOL", "")
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "http.followRedirects=false",
            "-c",
            "credential.helper=",
            "-c",
            "fetch.fsckObjects=true",
        ]);
    cmd
}
async fn clone_repo(s: &Value, grant: &Grant, secret: &str) -> Result<Capture> {
    let checkout = temporary()?;
    let root = checkout.root.path();
    let auth = root.join("auth");
    std::fs::create_dir(&auth).map_err(|_| FAILED)?;
    let branch = s["branch"].as_str().ok_or(INVALID)?;
    let mut url = reqwest::Url::parse(s["url"].as_str().ok_or(INVALID)?).map_err(|_| INVALID)?;
    let mut c = git(root);
    if let Some(ca) = &grant.ca_file {
        c.env("GIT_SSL_CAINFO", ca);
    }
    match s["auth"].as_str() {
        Some("SSH_KEY") => {
            if let Some(user) = s["username"].as_str() {
                url.set_username(user).map_err(|_| INVALID)?;
            }
            private(&auth.join("key"), secret.trim_end(), false)?;
            c.env("VQ_KEY", auth.join("key"))
                .env("VQ_HOSTS", grant.known_hosts.as_ref().ok_or(FORBIDDEN)?)
                .env("GIT_SSH_VARIANT", "ssh")
                .env(
                    "GIT_SSH_COMMAND",
                    format!(
                        r#"ssh {} -i "$VQ_KEY" -o "UserKnownHostsFile=$VQ_HOSTS""#,
                        SSH.join(" ")
                    ),
                );
        }
        Some("HTTPS_TOKEN") => {
            private(&auth.join("password"), secret, false)?;
            private(
                &auth.join("user"),
                s["username"].as_str().unwrap_or("git"),
                false,
            )?;
            private(
                &auth.join("ask"),
                "#!/bin/sh\ncase \"$1\" in Username*) cat \"$HOME/auth/user\" ;; Password*) cat \
                    \"$HOME/auth/password\" ;; *) exit 1 ;; esac",
                true,
            )?;
            c.env("GIT_ASKPASS", auth.join("ask")).env("LC_ALL", "C");
        }
        _ => {}
    }
    run(c.env("GIT_ALLOW_PROTOCOL", url.scheme()).args([
        "clone",
        "--depth=1",
        "--single-branch",
        "--no-tags",
        "--no-local",
        "--no-recurse-submodules",
        "--branch",
        branch,
        "--",
        url.as_str(),
        "repo",
    ]))
    .await?;
    std::fs::remove_dir_all(auth).map_err(|_| FAILED)?;
    let repo = root.join("repo");
    let head = run(git(&repo).args(["symbolic-ref", "HEAD"])).await?;
    checked(head == format!("refs/heads/{branch}\n").as_bytes(), FAILED)?;
    let rev = run(git(&repo).args(["rev-parse", "--verify", "HEAD"])).await?;
    let sha = std::str::from_utf8(&rev).map_err(|_| FAILED)?.trim();
    let mut data = source::git(&repo.join(".git"), sha, s["role"].as_str().ok_or(INVALID)?).await?;
    data["branch"] = s["branch"].clone();
    Ok(Capture {
        data,
        checkout: Some(checkout),
    })
}

fn local_read_error(error: std::io::Error) -> Fault {
    match error.kind() {
        std::io::ErrorKind::NotFound => Fault(502, "EVIDENCE_LOG_NOT_FOUND"),
        std::io::ErrorKind::PermissionDenied => Fault(502, "EVIDENCE_LOG_ACCESS_DENIED"),
        _ => FAILED,
    }
}

async fn tail(kind: &str, s: &Value, path: &str, secret: &str, g: &Grant) -> Result<Vec<u8>> {
    if kind == "SSH" {
        let dir = temporary()?;
        let root = dir.root.path();
        private(&root.join("key"), secret.trim_end(), false)?;
        let mut ssh = command("ssh", root);
        return run(ssh
            .args(SSH)
            .arg(format!(
                "-oUserKnownHostsFile={}",
                g.known_hosts.as_ref().ok_or(FORBIDDEN)?.display()
            ))
            .args([
                "-i",
                "key",
                "-p",
                &s["port"].to_string(),
                "-l",
                s["username"].as_str().ok_or(INVALID)?,
                "--",
                s["host"].as_str().ok_or(INVALID)?,
                &format!("tail -c {MAX} -- {path}"),
            ]))
        .await;
    }
    let target = tokio::fs::canonicalize(path)
        .await
        .map_err(local_read_error)?;
    let invalid_file = Fault(403, "EVIDENCE_LOG_INVALID_FILE");
    checked(
        target == Path::new(path)
            && tokio::fs::metadata(&target)
                .await
                .map_err(local_read_error)?
                .is_file(),
        invalid_file,
    )?;
    let mut open = tokio::fs::OpenOptions::new();
    #[cfg(unix)]
    open.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let mut f = open
        .read(true)
        .open(target)
        .await
        .map_err(local_read_error)?;
    let meta = f.metadata().await.map_err(local_read_error)?;
    checked(meta.is_file(), invalid_file)?;
    f.seek(std::io::SeekFrom::Start(meta.len().saturating_sub(MAX)))
        .await
        .map_err(|_| FAILED)?;
    let mut data = Vec::new();
    f.take(MAX)
        .read_to_end(&mut data)
        .await
        .map_err(|_| FAILED)?;
    Ok(data)
}

// Classify responses locally. Never forward an upstream body, URL or credential.
fn search_status(status: reqwest::StatusCode) -> Result<()> {
    match status.as_u16() {
        200..=299 => Ok(()),
        401 => Err(Fault(502, "EVIDENCE_SEARCH_AUTH_FAILED")),
        403 => Err(Fault(502, "EVIDENCE_SEARCH_ACCESS_DENIED")),
        404 => Err(Fault(502, "EVIDENCE_SEARCH_NOT_FOUND")),
        429 => Err(Fault(502, "EVIDENCE_SEARCH_RATE_LIMITED")),
        500..=599 => Err(Fault(502, "EVIDENCE_SEARCH_SERVER_ERROR")),
        _ => Err(FAILED),
    }
}

async fn search(s: &Value, g: &Grant, secret: &str, wid: &str, aid: &str) -> Result<Vec<Value>> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true);
    if let Some(ca) = &g.ca_file {
        let invalid_ca = Fault(502, "EVIDENCE_SEARCH_CA_INVALID");
        let bytes = tokio::fs::read(ca).await.map_err(|_| invalid_ca)?;
        builder = builder
            .add_root_certificate(reqwest::Certificate::from_pem(&bytes).map_err(|_| invalid_ca)?);
    }
    let base = s["url"].as_str().ok_or(INVALID)?.trim_end_matches('/');
    let indices = s["indices"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(",");
    let mut req = builder
        .build()
        .map_err(|_| FAILED)?
        .post(format!("{base}/{indices}/_search"));
    if s["auth"] == "BASIC" {
        req = req.basic_auth(s["username"].as_str().ok_or(INVALID)?, Some(secret));
    }
    if s["auth"] == "API_KEY" {
        req = req.header("authorization", format!("ApiKey {secret}"));
    }
    let mut response = req
        .json(&json!({
            "size": if aid.is_empty() { 0 } else { 101 },
            "query": {"bool":{"filter":[{"term":{"workspaceId":wid}},{"term":{"attemptId":aid}}]}}
        }))
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                CHECK_TIMEOUT
            } else if error.is_connect() {
                Fault(502, "EVIDENCE_SEARCH_CONNECT_FAILED")
            } else {
                FAILED
            }
        })?;
    search_status(response.status())?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| FAILED)? {
        checked(bytes.len() + chunk.len() <= MAX as usize, LIMIT)?;
        bytes.extend_from_slice(&chunk);
    }
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| FAILED)?;
    checked(body["timed_out"] != true, CHECK_TIMEOUT)?;
    checked(
        body["_shards"]["failed"].as_u64().unwrap_or_default() == 0,
        Fault(502, "EVIDENCE_SEARCH_SHARD_FAILED"),
    )?;
    body["hits"]["hits"]
        .as_array()
        .ok_or(FAILED)?
        .iter()
        .map(|h| h.get("_source").cloned().ok_or(FAILED))
        .collect()
}

struct Logs<'a> {
    wid: &'a str,
    aid: &'a str,
    secret: &'a str,
    sensitive: bool,
    records: Vec<Value>,
    truncated: bool,
    bytes: usize,
}
impl Logs<'_> {
    /// Apply workspace and attempt correlation before consuming either record or byte capacity.
    /// Sensitive attempts keep only enumerated metadata, even if the workspace policy has since relaxed.
    fn push(&mut self, mut v: Value) {
        if self.aid.is_empty() || v["workspaceId"] != self.wid || v["attemptId"] != self.aid {
            return;
        }
        if self.sensitive {
            let mut record = json!({});
            if let Some(
                level @ ("INFO" | "WARN" | "WARNING" | "DEBUG" | "ERROR" | "TRACE" | "FATAL"),
            ) = v["level"].as_str()
            {
                record["level"] = json!(level);
            }
            if let Some(status) = v["status"].as_u64().filter(|v| *v <= 599) {
                record["status"] = json!(status);
            }
            v = record;
        } else {
            providers::sanitize(
                &mut v,
                if self.secret.is_empty() {
                    "\0"
                } else {
                    self.secret
                },
            );
        }
        self.bytes += v.to_string().len();
        if self.bytes > 65536 || self.records.len() >= 100 {
            self.truncated = true;
            return;
        }
        self.records.push(v);
    }
}
/// Revalidate the approved destination and current settings before accessing local or remote evidence.
/// A check without an attempt may test connectivity but cannot collect a matching log record.
/// Callers release their SQL transaction first and recheck the connection revision before publishing.
pub(super) async fn capture(
    w: i64,
    wid: &str,
    key: &str,
    kind: &str,
    s: &Value,
    sealed: Option<&[u8]>,
    scope: Option<(&str, bool)>,
) -> Result<Capture> {
    checked(veriq_settings::current().await, FORBIDDEN)?;
    let grant = destinations::authorize(wid, kind, s)?;
    let _slot = READERS.acquire().await.map_err(|_| BUSY)?;
    let decoded = sealed
        .map(|b| veriq_assets::connection_secret(w, key, b))
        .transpose()?;
    let secret = decoded.as_ref().map_or("", |v| v.as_str());
    checked(
        destinations::secret_required(kind, s) != secret.is_empty(),
        INVALID,
    )?;
    if kind == "GIT" {
        return clone_repo(s, &grant, secret).await;
    }
    let (aid, sensitive) = scope.unwrap_or(("", true));
    let mut logs = Logs {
        wid,
        aid,
        sensitive,
        secret,
        records: vec![],
        truncated: false,
        bytes: 0,
    };
    if kind == "ELK" {
        for record in search(s, &grant, secret, wid, aid).await? {
            logs.push(record);
        }
    } else {
        for path in s["paths"].as_array().ok_or(INVALID)? {
            let bytes = tail(kind, s, path.as_str().ok_or(INVALID)?, secret, &grant).await?;
            logs.truncated |= bytes.len() == MAX as usize;
            for line in bytes.split(|b| *b == b'\n') {
                if line.is_empty() {
                    continue;
                }
                if let Ok(value) = serde_json::from_slice(line) {
                    logs.push(value)
                } else {
                    logs.truncated = true
                }
            }
        }
    }
    Ok(Capture {
        data: json!({
            "kind": kind,
            "records": logs.records,
            "display": logs.records.iter().map(super::logs::display).collect::<Vec<_>>(),
            "truncated": logs.truncated,
            "sensitive": sensitive,
        }),
        checkout: None,
    })
}
