//! Derive a small, read-only diagnostic projection before taking the task lock.
//! Never pass storage keys, trace bodies, headers, input values or credentials to a model.
use super::*;
use evidence::collectors;
use std::io::{Cursor, Read};

#[derive(Default, PartialEq)]
pub(super) struct Scope {
    repos: Vec<(String, String, String, String)>,
    traces: Vec<(String, String, Vec<u8>)>,
    revision: i64,
}
pub(super) struct Evidence {
    pub task: i64,
    pub scope: Scope,
    pub content: Value,
}
pub(super) async fn authorize(db: &mut Db, a: &Access, rid: &str) -> Result<Scope> {
    let mut scope = Scope::default();
    if !a.edit || !a.download || evidence::policy::sensitive(db, a.w).await? {
        return Ok(scope);
    }
    let profile = skills::current(db, a.w).await?;
    scope.revision = profile["revision"].as_i64().unwrap_or_default();
    let run:i64=query_scalar("SELECT id FROM runs WHERE workspace_id=? AND public_id=? AND deleted=0 AND NOT EXISTS(SELECT 1 FROM run_archives z WHERE z.run_id=runs.id) FOR SHARE")
    .bind(a.w).bind(rid).fetch_one(&mut *db).await?;
    if profile["repositories"] == true {
        scope.repos=sqlx::query_as("SELECT a.public_id,x.storage_key,s.evidence->>'$.commit',s.evidence->>'$.target'
          FROM jobs j JOIN attempts a ON a.workspace_id=j.workspace_id AND a.job_id=j.id AND a.deleted=0
          JOIN attempt_evidence_policies p ON p.workspace_id=j.workspace_id AND p.attempt_id=a.id AND p.is_sensitive=0
          JOIN attempt_sources s ON s.workspace_id=j.workspace_id AND s.attempt_id=a.id AND s.state='READY'
          JOIN repository_snapshots x ON x.source_id=s.id AND x.cleaned_at IS NULL
          JOIN evidence_connections c ON c.workspace_id=j.workspace_id AND c.id=s.connection_id AND c.enabled=1 AND c.deleted=0 AND c.revision=s.connection_revision AND c.kind='GIT'
          WHERE j.workspace_id=? AND j.run_id=? AND j.deleted=0 ORDER BY a.id DESC,s.id LIMIT 4 FOR SHARE")
          .bind(a.w).bind(run).fetch_all(&mut *db).await?;
    }
    if a.environment && profile["logs"] == true {
        let files =
            reports::timeline::artifacts(db, a.w, run, None, "kinds=TRACE&states=AVAILABLE&size=2")
                .await?;
        for file in files["items"].as_array().ok_or(BUSY)? {
            if let Some(trace)=sqlx::query_as("SELECT a.public_id,f.object_key,f.digest FROM artifacts f JOIN attempts a ON a.id=f.attempt_id AND a.workspace_id=f.workspace_id AND a.deleted=0 JOIN attempt_evidence_policies p ON p.attempt_id=a.id AND p.workspace_id=a.workspace_id AND p.is_sensitive=0 WHERE f.workspace_id=? AND f.public_id=? AND f.size_bytes BETWEEN 1 AND 16777216 AND f.deleted=0 FOR SHARE")
            .bind(a.w).bind(file["id"].as_str().ok_or(BUSY)?).fetch_optional(&mut *db).await? {scope.traces.push(trace)}
        }
    }
    Ok(scope)
}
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
    let path = collectors::snapshot_path(key)?.join("repo");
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
        sha, "--", "*.md", "*.rs", "*.ts", "*.tsx", "*.js", "*.py", "*.java", "*.go", "*.vue",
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
pub(super) async fn prefetch(app: &App) -> Result<Option<Evidence>> {
    let mut tx = app.pool.begin().await?;
    let Some((task,user,wid,rid))=sqlx::query_as::<_,(i64,i64,String,String)>("SELECT t.id,t.created_by,w.public_id,r.public_id FROM assistant_tasks t JOIN runs r ON r.workspace_id=t.workspace_id AND r.id=t.run_id AND r.deleted=0 JOIN workspaces w ON w.id=t.workspace_id AND w.deleted=0 WHERE t.state IN ('QUEUED','FOLLOWING') AND t.analysis_requested=1 AND t.next_at<=UTC_TIMESTAMP(6) AND t.deleted=0 ORDER BY t.next_at,t.id LIMIT 1").fetch_optional(&mut *tx).await? else{return Ok(None)};
    let a = auth::access(&mut tx, user, &wid).await?;
    let scope = authorize(&mut tx, &a, &rid).await?;
    if scope.traces.is_empty() && scope.repos.is_empty() {
        return Ok(None);
    }
    let report = context::report(&mut tx, &a, &rid).await?;
    tx.commit().await?;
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
        task,
        scope,
        content: Value::Array(summaries),
    }))
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn trace_never_includes_response_body() {
        let mut writer = zip::ZipWriter::new(Cursor::new(vec![]));
        writer
            .start_file("a.network", zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(br#"{"type":"resource-snapshot","snapshot":{"response":{"status":502,"body":"PRIVATE"}}}"#).unwrap();
        let data = writer.finish().unwrap().into_inner();
        assert!(trace(data.clone(), vec![]).is_err());
        let result = trace(data.clone(), digest(data).to_vec()).unwrap();
        assert_eq!(result["failures"][0]["httpStatus"], 502);
        assert!(!result.to_string().contains("PRIVATE"));
    }
}
