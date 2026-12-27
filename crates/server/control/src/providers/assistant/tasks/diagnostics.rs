//! Read diagnostics only for an admitted follow-up, outside its claim and publication transactions.
//! Never pass storage keys, trace bodies, headers, input values or credentials to a model.
use super::*;
use evidence::collectors;
use std::io::{Cursor, Read};

/// Compare the exact authorized evidence set before invocation and again before publication.
/// The profile revision also invalidates an earlier read when its selected files happen to be unchanged.
#[derive(Default, PartialEq)]
pub(super) struct Scope {
    repos: Vec<(String, String, String, String)>,
    traces: Vec<(String, String, Vec<u8>)>,
    revision: i64,
}
/// Keep authorization inputs separate from the bounded content that may enter a prompt.
pub(super) struct Evidence {
    /// Internal keys and digests are solely for checking that access still covers the same objects.
    pub scope: Scope,
    /// Only reduced trace summaries and filtered excerpts are candidates for model context.
    pub content: Value,
}
/// Resolve accessible artifacts and frozen Git commits under the current workspace and attempt policies.
/// Excluding archived runs prevents an old analysis from reacquiring evidence during retirement.
pub(super) async fn authorize(db: &mut Db, a: &Access, rid: &str) -> Result<Scope> {
    let mut scope = Scope::default();
    if !a.edit || !a.download || evidence::policy::sensitive(db, a.w).await? {
        return Ok(scope);
    }
    let profile = skills::current(db, a.w).await?;
    scope.revision = profile["revision"].as_i64().unwrap_or_default();
    let run: i64 = query_scalar(
        "SELECT id FROM veriq_runs WHERE workspace_id=? AND public_id=? AND deleted=0 \
        AND NOT EXISTS(SELECT 1 FROM veriq_run_archives z WHERE z.run_id=veriq_runs.id) FOR SHARE",
    )
    .bind(a.w)
    .bind(rid)
    .fetch_one(&mut *db)
    .await?;
    if profile["repositories"] == true {
        // MySQL may describe unquoted JSON scalars as binary values. Request text explicitly.
        scope.repos=sqlx::query_as("SELECT a.public_id,x.storage_key,
          CAST(s.evidence->>'$.commit' AS CHAR),CAST(s.evidence->>'$.target' AS CHAR)
          FROM veriq_jobs j JOIN veriq_attempts a ON a.workspace_id=j.workspace_id AND a.job_id=j.id \
              AND a.deleted=0
          JOIN veriq_attempt_evidence_policies p ON p.workspace_id=j.workspace_id AND p.attempt_id=a.id \
              AND p.is_sensitive=0
          JOIN veriq_attempt_sources s ON s.workspace_id=j.workspace_id AND s.attempt_id=a.id \
              AND s.state='READY'
          JOIN veriq_repository_snapshots x ON x.source_id=s.id AND x.cleaned_at IS NULL
          JOIN veriq_evidence_connections c ON c.workspace_id=j.workspace_id AND c.id=s.connection_id \
              AND c.enabled=1 AND c.deleted=0 AND c.revision=s.connection_revision AND c.kind='GIT'
          WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0 ORDER BY a.id DESC,s.id LIMIT 4 FOR SHARE")
          .bind(a.w).bind(run).fetch_all(&mut *db).await?;
    }
    if a.environment && profile["logs"] == true {
        for file in reports::timeline::query::trace_ids(db, a.w, run).await? {
            if let Some(trace)=sqlx::query_as("SELECT a.public_id,f.object_key,f.digest FROM veriq_artifacts f \
                JOIN veriq_attempts a ON a.id=f.attempt_id AND a.workspace_id=f.workspace_id \
                AND a.deleted=0 JOIN veriq_attempt_evidence_policies p ON p.attempt_id=a.id \
                AND p.workspace_id=a.workspace_id AND p.is_sensitive=0 WHERE f.workspace_id=? \
                AND f.public_id=? AND f.size_bytes BETWEEN 1 AND 16777216 AND f.deleted=0 FOR SHARE")
            .bind(a.w).bind(file).fetch_optional(&mut *db).await? {scope.traces.push(trace)}
        }
    }
    Ok(scope)
}
/// Verify the stored artifact before parsing and cap uncompressed input across the whole archive.
/// Only counts, action failure flags and HTTP error statuses may cross the trace boundary.
fn trace(data: Vec<u8>, hash: Vec<u8>) -> Result<Value> {
    checked(digest(&data) == hash, INVALID)?;
    let mut archive = zip::ZipArchive::new(Cursor::new(data)).map_err(|_| INVALID)?;
    checked(archive.len() <= 4096, INVALID)?;
    let (mut snapshots, mut actions, mut failures, mut budget) = (0, 0, vec![], 8 * 1024 * 1024u64);
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|_| INVALID)?;
        let name = entry.name().map_err(|_| INVALID)?;
        if !name.ends_with(".trace") && !name.ends_with(".network") {
            continue;
        }
        // Read at most one byte beyond the remaining shared budget. Declared archive sizes
        // alone cannot establish how much data the decompressor will produce.
        let mut bytes = vec![];
        entry
            .take(budget + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| INVALID)?;
        budget = budget.checked_sub(bytes.len() as u64).ok_or(INVALID)?;
        for line in bytes.split(|b| *b == b'\n').take(20000) {
            if line.len() > 256 * 1024 {
                continue;
            }
            let Ok(v) = serde_json::from_slice::<Value>(line) else {
                continue;
            };
            match v["type"].as_str() {
                Some("frame-snapshot") => snapshots += 1,
                Some("before") => actions += 1,
                Some("after") if !v["error"].is_null() && failures.len() < 10 => {
                    failures.push(json!({"actionFailed":true}))
                }
                Some("resource-snapshot") if failures.len() < 10 => {
                    if let Some(status @ 400..=599) = v["snapshot"]["response"]["status"].as_u64() {
                        failures.push(json!({"httpStatus":status}));
                    }
                }
                _ => {}
            }
        }
    }
    Ok(json!({"snapshots":snapshots,"actions":actions,"failures":failures}))
}
async fn excerpts(key: &str, sha: &str, terms: &[String]) -> Result<Vec<String>> {
    checked(
        matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit()),
        INVALID,
    )?;
    // A slow network mount must not occupy a runtime thread. Keep its permit until the syscall
    // returns even when the enclosing prefetch has already timed out.
    static MOUNTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = MOUNTS.try_acquire().map_err(|_| BUSY)?;
    let key = key.to_owned();
    let path = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        collectors::snapshot_path(&key)
    })
    .await
    .map_err(|_| BUSY)??
    .join("repo");
    // Search the recorded commit as literal text. Disable lazy fetching and text conversion
    // so an evidence read cannot trigger network access or a repository-configured converter.
    let mut cmd = collectors::git(&path);
    cmd.arg("-c")
        .arg(format!("safe.directory={}", path.to_str().ok_or(INVALID)?));
    cmd.env("GIT_NO_LAZY_FETCH", "1").args([
        "grep",
        "--no-textconv",
        "-I",
        "-n",
        "-F",
        "--threads=1",
        "-m",
        "2",
    ]);
    for term in terms {
        cmd.args(["-e", term]);
    }
    cmd.args([
        sha, "--", "*.md", "*.rs", "*.ts", "*.tsx", "*.js", "*.mjs", "*.java", "*.go", "*.vue",
        "*.sql", "*.cs", "*.php",
    ]);
    let bytes = collectors::run(&mut cmd).await?;
    Ok(String::from_utf8_lossy(&bytes)
        .lines()
        .filter_map(|s| s.strip_prefix(sha))
        .filter(|s| {
            let lower = s.to_ascii_lowercase();
            ![
                "credential",
                "password",
                "token",
                "secret",
                "cookie",
                "api_key",
                "apikey",
                "authorization",
                "private key",
            ]
            .iter()
            .any(|word| lower.contains(word))
        })
        .take(6)
        .map(|s| s.chars().take(200).collect())
        .collect())
}
/// Resolve only the task fenced by the caller. A later task can never inherit this context.
pub(super) async fn prefetch(app: &App, work: &Work) -> Result<Option<Evidence>> {
    let mut tx = app.pool.begin().await?;
    work.eligible(&mut tx, true).await?;
    let a = auth::access(&mut tx, work.u, &work.wid).await?;
    let scope = authorize(&mut tx, &a, &work.run).await?;
    if scope.traces.is_empty() && scope.repos.is_empty() {
        return Ok(None);
    }
    let report = context::report(&mut tx, &a, &work.run).await?;
    tx.commit().await?;
    // Derive a small set of exception names from the report after releasing the transaction.
    // Limit Git arguments independently of the number and size of diagnostic lines.
    let mut terms: Vec<_> = report
        .to_string()
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|t| {
            (5..=64).contains(&t.len())
                && (t.ends_with("Exception")
                    || t.ends_with("Error")
                    || t.starts_with("ERR_")
                    || t.contains("_FAILED"))
        })
        .take(6)
        .map(str::to_owned)
        .collect();
    if terms.is_empty() {
        terms.extend(["AssertionError".to_owned(), "TimeoutError".to_owned()]);
    }
    let mut summaries = vec![];
    for (aid, key, hash) in &scope.traces {
        let sha = hash.clone();
        if let Ok(data) = app.store.get(key).await
            && let Ok(Ok(v)) = tokio::task::spawn_blocking(move || trace(data, sha)).await
        {
            summaries.push(json!({"attempt":aid,"trace":v}));
        }
    }
    for (aid, key, sha, target) in &scope.repos {
        let lines = excerpts(key, sha, &terms).await.unwrap_or_default();
        summaries.push(json!({"attempt":aid,"commit":sha,"target":target,"lines":lines}));
    }
    Ok(Some(Evidence {
        scope,
        content: Value::Array(summaries),
    }))
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    fn summary(files: &[(&str, &[u8])]) -> Result<Value> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for &(name, contents) in files {
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            writer.start_file(name, options).unwrap();
            writer.write_all(contents).unwrap();
        }
        let bytes = writer.finish().unwrap().into_inner();
        let hash = digest(&bytes).to_vec();
        trace(bytes, hash)
    }

    /// The diagnostic budget covers every eligible member, even when individual files fit.
    #[test]
    fn trace_budget_is_shared_and_non_trace_members_do_not_consume_it() {
        let half = vec![b' '; 4 * 1024 * 1024];
        let mut members: Vec<(&str, &[u8])> = vec![
            ("ignored.json", br#"{"type":"before"}"#),
            ("one.trace", &half),
            ("two.network", &half),
        ];
        let value = summary(&members).unwrap();
        assert_eq!(value, json!({"snapshots":0,"actions":0,"failures":[]}));
        members.push(("extra.trace", b"x"));
        assert!(summary(&members).is_err());
    }

    /// An invalid line cannot hide later events or leak free-form errors into a model prompt.
    #[test]
    fn trace_retains_only_aggregate_counts_and_ten_sanitized_failures() {
        let mut text = String::from("bad-json\n");
        for row in [
            json!({"type":"frame-snapshot","html":"PRIVATE"}),
            json!({"type":"before","input":"PRIVATE"}),
            json!({"type":"after","error":null}),
            json!({"type":"after","error":"PRIVATE"}),
        ] {
            text.push_str(&format!("{row}\n"));
        }
        for status in [399, 400, 599, 600, 500, 501, 502, 503, 504, 505, 506, 507] {
            let row = json!({"type":"resource-snapshot","snapshot":{"response":{"status":status}}});
            text.push_str(&format!("{row}\n"));
        }
        let result = summary(&[("events.trace", text.as_bytes())]).unwrap();
        assert_eq!(result["snapshots"], 1);
        assert_eq!(result["actions"], 1);
        let failures = result["failures"].as_array().unwrap();
        assert_eq!(failures.len(), 10);
        assert_eq!(failures[0], json!({"actionFailed":true}));
        assert_eq!(failures[1], json!({"httpStatus":400}));
        assert_eq!(failures[2], json!({"httpStatus":599}));
        assert_eq!(failures[9], json!({"httpStatus":506}));
        assert!(!result.to_string().contains("PRIVATE"));
    }

    /// Integrity alone cannot turn a corrupt upload into valid diagnostic input.
    #[test]
    fn trace_rejects_malformed_archive_even_when_the_digest_matches() {
        let bytes = b"not a zip file".to_vec();
        let expected = digest(&bytes).to_vec();
        assert!(trace(bytes, expected).is_err());
    }

    #[test]
    fn trace_never_includes_response_body() {
        let mut writer = zip::ZipWriter::new(Cursor::new(vec![]));
        writer
            .start_file("a.network", zip::write::SimpleFileOptions::default())
            .unwrap();
        writer
            .write_all(
                br#"{"type":"resource-snapshot","snapshot":{"response":{"status":502,"body":"PRIVATE"}}}"#,
            )
            .unwrap();
        let data = writer.finish().unwrap().into_inner();
        assert!(trace(data.clone(), vec![]).is_err());
        let result = trace(data.clone(), digest(data).to_vec()).unwrap();
        assert_eq!(result["failures"][0]["httpStatus"], 502);
        assert!(!result.to_string().contains("PRIVATE"));
    }
}
