//! Only named mirrors and structured local log exports managed by the operator are
//! accepted. No request can supply a URL, file path, command or free-form log filter.
use super::*;
use std::{collections::HashMap, process::Stdio};
use time::OffsetDateTime;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const UNAVAILABLE: Fault = Fault(502, "EVIDENCE_SOURCE_UNAVAILABLE");
const LIMIT: Fault = Fault(413, "EVIDENCE_SOURCE_LIMIT");
const MAX_BYTES: usize = 4 * 1024 * 1024;
static READERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

#[derive(Deserialize, serde::Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub(super) struct Selection {
    pub source: String,
    commit: Option<String>,
    #[serde(default, with = "veriq_clock::option")]
    start: Option<OffsetDateTime>,
    #[serde(default, with = "veriq_clock::option")]
    end: Option<OffsetDateTime>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Source {
    workspace_id: Uuid,
    target: String,
    kind: String,
    path: PathBuf,
    commit: Option<String>,
    events: Option<Vec<String>>,
    repository: Option<repair::Repository>,
}

fn label(s: &str) -> bool {
    (1..=80).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))
}
fn object_id(s: &str) -> bool {
    matches!(s.len(), 40 | 64)
        && s.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

pub(super) fn registered(workspace: Uuid, selection: &Selection) -> Result<Source> {
    checked(label(&selection.source), INVALID)?;
    let config = std::env::var("VERIQ_EVIDENCE_SOURCES").map_err(|_| FORBIDDEN)?;
    let mut sources: HashMap<String, Source> =
        serde_json::from_str(&config).map_err(|_| UNAVAILABLE)?;
    let source = sources
        .remove(&selection.source)
        .filter(|s| s.workspace_id == workspace)
        .ok_or(FORBIDDEN)?;
    checked(
        label(&source.target) && source.path.is_absolute(),
        UNAVAILABLE,
    )?;
    match (
        &*source.kind,
        selection.commit.as_deref(),
        selection.start,
        selection.end,
    ) {
        ("GIT", Some(commit), None, None) => {
            checked(object_id(commit), INVALID)?;
            checked(
                source.commit.as_deref() == Some(commit) && source.events.is_none(),
                FORBIDDEN,
            )?;
        }
        ("LOG", None, Some(start), Some(end)) => {
            checked(
                start < end && end - start <= time::Duration::hours(1),
                INVALID,
            )?;
            checked(
                source.commit.is_none()
                    && source.repository.is_none()
                    && source.events.as_ref().is_some_and(|v| {
                        !v.is_empty() && v.len() <= 100 && v.iter().all(|event| label(event))
                    }),
                UNAVAILABLE,
            )?;
        }
        _ => return Err(INVALID),
    }
    Ok(source)
}

impl Source {
    pub(super) async fn read(&self, workspace: Uuid, s: &Selection) -> Result<Value> {
        let permit = READERS
            .try_acquire()
            .map_err(|_| Fault(429, "EVIDENCE_SOURCE_BUSY"))?;
        let read = async {
            let canonical = tokio::fs::canonicalize(&self.path)
                .await
                .map_err(|_| UNAVAILABLE)?;
            checked(canonical == self.path, UNAVAILABLE)?;
            let meta = tokio::fs::metadata(&canonical)
                .await
                .map_err(|_| UNAVAILABLE)?;
            if let Some(commit) = &s.commit {
                checked(meta.is_dir(), UNAVAILABLE)?;
                let result = git(&canonical, commit, &self.target).await;
                drop(permit);
                return result;
            }
            checked(meta.is_file(), UNAVAILABLE)?;
            checked(meta.len() <= MAX_BYTES as u64, LIMIT)?;
            let mut bytes = Vec::new();
            tokio::fs::File::open(&canonical)
                .await
                .map_err(|_| UNAVAILABLE)?
                .take(MAX_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .await
                .map_err(|_| UNAVAILABLE)?;
            checked(bytes.len() <= MAX_BYTES, LIMIT)?;
            let events = self.events.clone().ok_or(UNAVAILABLE)?;
            let target = self.target.clone();
            let (start, end) = (s.start.ok_or(INVALID)?, s.end.ok_or(INVALID)?);
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                logs(&bytes, workspace, &target, &events, start, end)
            })
            .await
            .map_err(|_| UNAVAILABLE)?
        };
        tokio::time::timeout(Duration::from_secs(5), read)
            .await
            .map_err(|_| Fault(504, "EVIDENCE_SOURCE_TIMEOUT"))?
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    workspace_id: Uuid,
    target: String,
    #[serde(with = "veriq_clock")]
    timestamp: OffsetDateTime,
    level: String,
    event: String,
    status: Option<u16>,
}

fn logs(
    bytes: &[u8],
    workspace: Uuid,
    target: &str,
    events: &[String],
    start: OffsetDateTime,
    end: OffsetDateTime,
) -> Result<Value> {
    let mut records = Vec::new();
    for (i, line) in std::str::from_utf8(bytes)
        .map_err(|_| UNAVAILABLE)?
        .lines()
        .enumerate()
    {
        checked(i < 20000 && line.len() <= 16384, LIMIT)?;
        let r: Record = serde_json::from_str(line).map_err(|_| UNAVAILABLE)?;
        if r.workspace_id != workspace
            || r.target != target
            || r.timestamp < start
            || r.timestamp >= end
            || !events.contains(&r.event)
        {
            continue;
        }
        checked(records.len() < 1000, LIMIT)?;
        checked(
            matches!(
                r.level.as_str(),
                "FATAL" | "ERROR" | "WARNING" | "NOTICE" | "TRACE" | "DEBUG" | "STRACE"
            ),
            UNAVAILABLE,
        )?;
        // Do not forward messages, command lines, personal data, headers or free-form fields.
        records.push(
            json!({"timestamp":veriq_clock::stamp(r.timestamp),"level":r.level,"event":r.event,"status":r.status}),
        );
    }
    Ok(json!({
        "kind": "LOG",
        "target": target,
        "start": veriq_clock::stamp(start),
        "end": veriq_clock::stamp(end),
        "records": records
    }))
}

pub(super) async fn git(dir: &std::path::Path, commit: &str, target: &str) -> Result<Value> {
    verify_commit(&batch(dir, commit).await?, commit, target)
}
mod repair;
pub(crate) use repair::context;

async fn batch(dir: &std::path::Path, object: &str) -> Result<Vec<u8>> {
    // Batch mode exposes the exact object type without peeling a tag or evaluating a ref.
    let mut child = tokio::process::Command::new("git")
        .env_clear()
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_DIR", dir)
        .args(["--no-replace-objects", "cat-file", "--batch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| UNAVAILABLE)?;
    child
        .stdin
        .take()
        .ok_or(UNAVAILABLE)?
        .write_all(format!("{object}\n").as_bytes())
        .await
        .map_err(|_| UNAVAILABLE)?;
    let mut bytes = Vec::new();
    child
        .stdout
        .take()
        .ok_or(UNAVAILABLE)?
        .take(65537)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| UNAVAILABLE)?;
    checked(bytes.len() <= 65536, LIMIT)?;
    checked(
        child.wait().await.map_err(|_| UNAVAILABLE)?.success(),
        UNAVAILABLE,
    )?;
    Ok(bytes)
}

fn verify_commit(bytes: &[u8], commit: &str, target: &str) -> Result<Value> {
    let header_end = bytes.iter().position(|&b| b == b'\n').ok_or(UNAVAILABLE)?;
    let body = bytes[header_end + 1..]
        .strip_suffix(b"\n")
        .ok_or(UNAVAILABLE)?;
    checked(
        bytes[..header_end] == *format!("{commit} commit {}", body.len()).as_bytes(),
        UNAVAILABLE,
    )?;
    let mut object = format!("commit {}\0", body.len()).into_bytes();
    object.extend_from_slice(body);
    let actual = match commit.len() {
        40 => hex::encode(sha1::Sha1::digest(&object)),
        64 => hex::encode(Sha256::digest(&object)),
        _ => return Err(INVALID),
    };
    checked(actual == commit, UNAVAILABLE)?;
    let mut headers = body.split(|&b| b == b'\n');
    let tree = headers
        .next()
        .and_then(|line| line.strip_prefix(b"tree "))
        .and_then(|b| std::str::from_utf8(b).ok())
        .ok_or(UNAVAILABLE)?;
    checked(object_id(tree) && tree.len() == commit.len(), UNAVAILABLE)?;
    let mut parents = Vec::new();
    for line in headers {
        let Some(parent) = line.strip_prefix(b"parent ") else {
            break;
        };
        let hash = std::str::from_utf8(parent).map_err(|_| UNAVAILABLE)?;
        checked(hash.len() == commit.len() && object_id(hash), UNAVAILABLE)?;
        checked(parents.len() < 64, LIMIT)?;
        parents.push(hash);
    }
    Ok(json!({"kind":"GIT","target":target,"commit":commit,"tree":tree,"parents":parents}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn verify_raw_git_object_before_export() {
        let body = format!("tree {}\n\nprivate fixture\n", "0".repeat(64));
        let hash = hex::encode(Sha256::digest(format!("commit {}\0{body}", body.len())));
        let mut bytes = format!("{hash} commit {}\n{body}\n", body.len()).into_bytes();
        let result = verify_commit(&bytes, &hash, "test").unwrap();
        assert_eq!(result["commit"], hash);
        assert!(!result.to_string().contains("private"));
        let offset = bytes.len() - 3;
        bytes[offset] ^= 1;
        assert!(verify_commit(&bytes, &hash, "test").is_err());
    }
    #[test]
    fn do_not_silently_truncate_log_evidence() {
        let workspace = Uuid::new_v4();
        let end = OffsetDateTime::now_utc();
        let start = end - time::Duration::minutes(5);
        let input = format!(
            "{}\n",
            json!({
                "workspaceId": workspace,
                "timestamp": veriq_clock::stamp(start),
                "level": "ERROR",
                "event": "example",
                "target": "local"
            })
        );
        let select =
            |bytes: &[u8]| logs(bytes, workspace, "local", &["example".into()], start, end);
        assert_eq!(
            select(input.repeat(1000).as_bytes()).unwrap()["records"]
                .as_array()
                .unwrap()
                .len(),
            1000
        );
        assert!(matches!(
            select(input.repeat(1001).as_bytes()),
            Err(Fault(413, _))
        ));
        assert!(select(b"malformed").is_err());
        assert!(select(&vec![b' '; 16385]).is_err());
    }
}
