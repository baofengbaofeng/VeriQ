use super::*;

#[tokio::test]
async fn independent_tips_no_shared_objects_or_leftovers() {
    let src = tempfile::tempdir().unwrap();
    let dir = src.path();
    run(git(dir).args(["init", "-b", "main"])).await.unwrap();
    for name in ["first", "second"] {
        std::fs::write(dir.join("version"), name).unwrap();
        run(git(dir).args(["add", "version"])).await.unwrap();
        run(git(dir).args([
            "-c",
            "user.name=QA",
            "-c",
            "user.email=qa@example.test",
            "commit",
            "-m",
            name,
        ]))
        .await
        .unwrap();
    }
    let sha = String::from_utf8(run(git(dir).args(["rev-parse", "HEAD"])).await.unwrap()).unwrap();
    let commit = super::super::source::git(&dir.join(".git"), sha.trim(), "fixture")
        .await
        .unwrap();
    assert_eq!(commit["commit"], sha.trim());
    assert_eq!(commit["parents"].as_array().unwrap().len(), 1);
    let s = json!({
        "auth": "NONE",
        "url": reqwest::Url::from_directory_path(dir).unwrap().as_str(),
        "role": "SOURCE",
        "branch": "main",
    });
    destinations::validate("GIT", &s).unwrap();
    let g: Grant =
        serde_json::from_value(json!({"workspaceId":id(),"kind":"GIT","settings":s})).unwrap();
    let (a, b) = tokio::join!(clone_repo(&s, &g, ""), clone_repo(&s, &g, ""));
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a.data, b.data);
    let first = a.checkout.unwrap();
    let second = b.checkout.unwrap();
    let root = first.root.path().to_owned();
    let other = second.root.path().join("repo");
    assert_ne!(root, second.root.path());
    assert_eq!(
        run(git(&other).args(["rev-list", "--count", "HEAD"]))
            .await
            .unwrap(),
        b"1\n"
    );
    assert!(!other.join(".git/objects/info/alternates").exists());
    std::fs::write(root.join("repo/version"), "changed").unwrap();
    drop(first);
    assert!(!root.exists());
    assert_eq!(
        std::fs::read_to_string(other.join("version")).unwrap(),
        "second"
    );
    drop(second);
    assert!(!other.exists());
}
#[test]
fn reject_ambiguous_targets_and_credential_reuse() {
    let base = json!({
        "auth": "HTTPS_TOKEN",
        "url": "https://code.example.test/org/repo",
        "role": "KNOWLEDGE",
        "branch": "dev",
        "username": "qa",
    });
    destinations::validate("GIT", &base).unwrap();
    for (k, val) in [
        ("branch", "../dev"),
        ("branch", "--tags"),
        ("auth", "SSH_KEY"),
        ("url", "https://u:pw@code.example.test/org/repo"),
        ("url", "https://example.test/r?token=x"),
        ("extra", "yes"),
    ] {
        let mut s = base.clone();
        s[k] = json!(val);
        assert!(destinations::validate("GIT", &s).is_err());
    }
    let mut s = base.clone();
    s["username"] = json!("other");
    assert!(!destinations::same_recipient(&base, &s));
    assert!(destinations::validate("LOCAL", &json!({"paths":["/a","/a"]})).is_err());
    assert!(
        destinations::validate(
            "SSH",
            &json!({"host":"example.test","username":"test","port":22,"paths":["/tmp/file;echo"]})
        )
        .is_err()
    );
    assert!(
        destinations::validate(
            "ELK",
            &json!({"url":"https://example.test","indices":["logs-*/_search"]})
        )
        .is_err()
    );
}
/// A recoverable storage key has exactly one spelling on every supported filesystem.
#[test]
fn journal_rejects_aliases_nil_and_path_components() {
    let canonical = "b14b8e6d-89bc-4e54-a11e-43fd4a6e0ae6";
    assert!(journal::valid(canonical));
    for key in [
        canonical.to_ascii_uppercase(),
        canonical.replace('-', ""),
        format!("{{{canonical}}}"),
        format!("urn:uuid:{canonical}"),
        format!("../{canonical}"),
        format!("{canonical}/repo"),
        format!("{canonical}\n"),
        Uuid::nil().to_string(),
        String::new(),
    ] {
        assert!(!journal::valid(&key), "{key:?}");
    }
}

fn scoped_logs(sensitive: bool) -> Logs<'static> {
    Logs {
        wid: "one",
        aid: "this",
        secret: "secret-string",
        sensitive,
        records: vec![],
        truncated: false,
        bytes: 0,
    }
}

/// A connectivity check has no attempt identifier and must not retain even an empty-ID record.
#[test]
fn log_probe_has_no_authority_to_retain_rows() {
    let mut logs = scoped_logs(false);
    logs.aid = "";
    for attempt in ["", "this"] {
        logs.push(json!({"workspaceId":"one","attemptId":attempt,"message":"unrelated"}));
    }
    assert!(logs.records.is_empty());
    assert_eq!(logs.bytes, 0);
    assert!(!logs.truncated);
}

/// Unrelated events and withheld fields must not consume the matching attempt's record budget.
#[test]
fn log_record_limit_applies_after_scope_and_redaction() {
    let mut logs = scoped_logs(false);
    let row = json!({"workspaceId":"one","attemptId":"this","token":"x".repeat(65_537)});
    logs.push(json!({"workspaceId":"other","attemptId":"this","message":"x".repeat(65_537)}));
    logs.push(row);
    assert_eq!(logs.records[0]["token"], "[WITHHELD]");
    let event = json!({"workspaceId":"one","attemptId":"this"});
    for _ in 1..100 {
        logs.push(event.clone());
    }
    assert_eq!(logs.records.len(), 100);
    assert!(!logs.truncated);
    logs.push(event);
    assert!(logs.truncated);
    assert_eq!(logs.records.len(), 100);
}

/// Preserve the exact serialized byte limit, including UTF-8 and JSON envelope overhead.
#[test]
fn log_projection_counts_bytes_and_rejects_the_first_overflow() {
    let mut logs = scoped_logs(false);
    let mut row = json!({"workspaceId":"one","attemptId":"this","message":""});
    let room = 65_536 - row.to_string().len();
    row["message"] = json!("界".repeat(room / 3) + &"x".repeat(room % 3));
    assert_eq!(row.to_string().len(), 65_536);
    logs.push(row.clone());
    assert_eq!(logs.records.len(), 1);
    assert!(!logs.truncated);

    row["message"] = json!(row["message"].as_str().unwrap().to_owned() + "!");
    let mut over = scoped_logs(false);
    over.push(row);
    assert!(over.truncated);
    assert!(over.records.is_empty());
}

/// Sensitive attempts retain only enumerated levels and bounded numeric status codes.
#[test]
fn sensitive_logs_drop_unrecognized_metadata_instead_of_echoing_it() {
    let mut logs = scoped_logs(true);
    for (level, status) in [
        ("ERROR", json!(599)),
        ("unknown", json!(600)),
        ("TRACE", json!("502")),
        ("debug", json!(-1)),
    ] {
        logs.push(json!({
            "workspaceId":"one", "attemptId":"this", "level":level, "status":status,
            "message":"secret-string", "service":"private", "nested":{"token":"value"}
        }));
    }
    assert_eq!(
        json!(logs.records),
        json!([{"level":"ERROR","status":599},{},{"level":"TRACE"},{}])
    );
}

#[test]
fn logs_are_scoped_and_secrets_are_always_hidden() {
    let mut logs = scoped_logs(false);
    let v = json!({
        "workspaceId": "one",
        "attemptId": "this",
        "level": "INFO",
        "message": "visible",
        "api_key": "hide",
        "nested": ["secret-string"],
    });
    logs.push(json!({"workspaceId":"other","attemptId":"this"}));
    logs.push(json!({"workspaceId":"one","attemptId":"other"}));
    logs.push(v.clone());
    logs.sensitive = true;
    logs.push(v);
    assert_eq!(logs.records.len(), 2);
    assert_eq!(logs.records[0]["message"], "visible");
    assert_eq!(logs.records[1], json!({"level":"INFO"}));
    assert!(!json!(logs.records).to_string().contains("hide"));
    assert!(!json!(logs.records).to_string().contains("secret-string"));
}

#[test]
fn connection_check_classifies_log_errors_without_upstream_text() {
    for (status, code) in [
        (401, "EVIDENCE_SEARCH_AUTH_FAILED"),
        (403, "EVIDENCE_SEARCH_ACCESS_DENIED"),
        (404, "EVIDENCE_SEARCH_NOT_FOUND"),
        (429, "EVIDENCE_SEARCH_RATE_LIMITED"),
        (503, "EVIDENCE_SEARCH_SERVER_ERROR"),
    ] {
        let error = search_status(reqwest::StatusCode::from_u16(status).unwrap()).unwrap_err();
        assert_eq!((error.0, error.1), (502, code));
    }
    assert!(search_status(reqwest::StatusCode::OK).is_ok());
    let denied = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "private-path");
    assert_eq!(local_read_error(denied).1, "EVIDENCE_LOG_ACCESS_DENIED");
}

#[tokio::test]
async fn connection_check_distinguishes_missing_and_non_file_logs() {
    let dir = tempfile::tempdir().unwrap();
    let grant: Grant =
        serde_json::from_value(json!({"workspaceId":id(),"kind":"LOCAL","settings":{}})).unwrap();
    let missing = dir.path().join("missing.log");
    assert_eq!(
        tail("LOCAL", &json!({}), missing.to_str().unwrap(), "", &grant)
            .await
            .unwrap_err()
            .1,
        "EVIDENCE_LOG_NOT_FOUND"
    );
    assert_eq!(
        tail(
            "LOCAL",
            &json!({}),
            dir.path().to_str().unwrap(),
            "",
            &grant
        )
        .await
        .unwrap_err()
        .1,
        "EVIDENCE_LOG_INVALID_FILE"
    );
}

/// Use a separate process so cluster settings cannot leak into concurrent collector tests.
fn in_cluster(case: &str) -> Option<PathBuf> {
    if std::env::var("VERIQ_SNAPSHOT_TEST").as_deref() == Ok(case) {
        return Some(PathBuf::from(
            std::env::var_os("VERIQ_REPOSITORIES").unwrap(),
        ));
    }
    let volume = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(volume.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let outcome = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &format!("evidence::collectors::tests::{case}")])
        .env("VERIQ_SNAPSHOT_TEST", case)
        .env("VERIQ_MODE", "cluster")
        .env("VERIQ_REPOSITORIES", volume.path())
        .env("VERIQ_REPOSITORY_VOLUME_ID", id())
        .output()
        .unwrap();
    let report = String::from_utf8_lossy(&outcome.stdout);
    assert!(
        outcome.status.success() && report.contains("1 passed"),
        "{report}"
    );
    None
}

/// An empty host path is indistinguishable from an unmounted share without an independent marker.
#[test]
fn cluster_requires_expected_volume_on_every_access() {
    let Some(root) = in_cluster("cluster_requires_expected_volume_on_every_access") else {
        return;
    };
    let key = id();
    let marker = root.join(".veriq-volume");
    assert!(snapshot_path(&key).is_err(), "unmounted volume accepted");
    std::fs::write(&marker, id()).unwrap();
    assert!(snapshot_path(&key).is_err(), "unrelated volume accepted");
    let expected = std::env::var("VERIQ_REPOSITORY_VOLUME_ID").unwrap();
    std::fs::write(&marker, format!("{expected}\n")).unwrap();
    assert_eq!(snapshot_path(&key).unwrap(), root.join(&key));
    std::fs::remove_file(&marker).unwrap();
    assert!(snapshot_path(&key).is_err(), "lost mount was cached");
}

/// A dropped response future must leave the frozen tree available to a different API process.
#[test]
fn lost_commit_acknowledgement_preserves_snapshot() {
    let Some(root) = in_cluster("lost_commit_acknowledgement_preserves_snapshot") else {
        return;
    };
    std::fs::write(
        root.join(".veriq-volume"),
        std::env::var("VERIQ_REPOSITORY_VOLUME_ID").unwrap(),
    )
    .unwrap();
    let checkout = temporary().unwrap();
    let git = checkout.root.path().join("repo/.git");
    std::fs::create_dir_all(&git).unwrap();
    std::fs::write(git.join("HEAD"), "pinned").unwrap();
    std::fs::write(git.join("config"), "private URL").unwrap();
    let snapshot = checkout.freeze().unwrap();
    let frozen = root.join(&snapshot.key);
    drop(snapshot);
    assert!(
        frozen.join("repo/.git/HEAD").is_file(),
        "snapshot lost before reconciliation"
    );
    assert!(!frozen.join("repo/.git/config").exists());
}

/// An archive retry is permitted only after a prior removal attempt actually observed the tree.
#[test]
fn archive_retry_requires_durable_intent() {
    let Some(root) = in_cluster("archive_retry_requires_durable_intent") else {
        return;
    };
    let marker = root.join(".veriq-volume");
    let expected = std::env::var("VERIQ_REPOSITORY_VOLUME_ID").unwrap();
    std::fs::write(&marker, &expected).unwrap();
    assert!(snapshot_path("../outside").is_err());
    assert!(snapshot_path(&Uuid::nil().to_string()).is_err());
    let key = id();
    assert!(remove_snapshot(&key).is_err());
    std::fs::create_dir(root.join(&key)).unwrap();
    std::fs::write(&marker, id()).unwrap();
    assert!(remove_snapshot(&key).is_err());
    assert!(root.join(&key).exists());
    std::fs::write(&marker, &expected).unwrap();
    let receipt = remove_snapshot(&key).unwrap();
    assert!(!root.join(&key).exists());
    assert!(remove_snapshot(&key).is_err());
    drop(receipt);
    remove_snapshot(&key).unwrap().finish();
    assert!(remove_snapshot(&key).is_err());
}

/// Exercise a genuine Git clone and SQL transaction in a writer that exits before housekeeping.
async fn commit_in_child(pool: &MySqlPool, w: i64, attempt: i64) -> anyhow::Result<()> {
    use crate::evidence::attempts;
    let root = repository_root().unwrap();
    for commit in [false, true] {
        let mut before = pool.begin().await?;
        let mut sources = attempts::snapshot(&mut before, w).await.unwrap();
        before.commit().await?;
        let dirs = attempts::prepare(w, &mut sources).await.unwrap();
        assert_eq!(dirs.len(), 1);
        let path = root.join(&dirs[0].key);
        let mut sql = pool.begin().await?;
        attempts::attach(&mut sql, w, attempt, sources, &dirs)
            .await
            .unwrap();
        if commit {
            sql.commit().await?;
            // Abrupt exit after COMMIT leaves an unresolved journal, including the original writer lock.
            std::process::exit(43);
        }
        sql.rollback().await?;
        journal::reconcile(pool, Duration::ZERO).await.unwrap();
        assert!(path.is_dir(), "a live writer still holds the intent");
        drop(dirs);
        journal::reconcile(pool, Duration::from_secs(3600))
            .await
            .unwrap();
        assert!(path.is_dir(), "protection period was ignored");
        journal::reconcile(pool, Duration::ZERO).await.unwrap();
        assert!(!path.exists(), "aborted preparation was not reclaimed");
    }
    unreachable!()
}

/// Recovery must preserve the committed snapshot through worker restart and missing-volume failures.
async fn recover_in_child(pool: &MySqlPool, attempt: i64, run_id: i64) -> anyhow::Result<()> {
    let root = repository_root().unwrap();
    let (key, sha): (String, String) = sqlx::query_as(
        "SELECT x.storage_key,CAST(s.evidence->>'$.commit' AS CHAR) FROM veriq_repository_snapshots x
        JOIN veriq_attempt_sources s ON x.source_id=s.id
        WHERE s.attempt_id=? AND s.state='READY' AND x.cleaned_at IS NULL",
    )
    .bind(attempt)
    .fetch_one(pool)
    .await?;
    let pending = root.join(".veriq-pending").join(&key);
    let closed =
        MySqlPoolOptions::new().connect_lazy(&std::env::var("VERIQ_TEST_DATABASE_URL")?)?;
    closed.close().await;
    assert!(journal::reconcile(&closed, Duration::ZERO).await.is_err());
    assert!(pending.is_file(), "unknown SQL result lost its intent");
    journal::reconcile(pool, Duration::ZERO).await.unwrap();
    assert!(!pending.exists());
    let repo = root.join(&key).join("repo");
    let commit = run(git(&repo).args(["rev-parse", "HEAD"])).await.unwrap();
    assert_eq!(String::from_utf8(commit)?.trim(), sha);
    assert_eq!(
        run(git(&repo).args(["show", "HEAD:version"]))
            .await
            .unwrap(),
        b"evidence"
    );

    let marker = root.join(".veriq-volume");
    let cleaned = "SELECT cleaned_at FROM veriq_repository_snapshots WHERE storage_key=?";
    for present in [false, true] {
        if present {
            std::fs::write(&marker, std::env::var("VERIQ_REPOSITORY_VOLUME_ID")?)?;
        } else {
            std::fs::remove_file(&marker)?;
        }
        query(
            "INSERT INTO veriq_run_archives(workspace_id,run_id,state)
               SELECT workspace_id,id,'QUEUED' FROM veriq_runs WHERE id=?
               ON DUPLICATE KEY UPDATE state='QUEUED'",
        )
        .bind(run_id)
        .execute(pool)
        .await?;
        reports::archive::retire(pool).await.unwrap();
        let stamp: Option<PlainDateTime> = query_scalar(cleaned).bind(&key).fetch_one(pool).await?;
        assert_eq!(stamp.is_some(), present);
        assert_eq!(repo.is_dir(), !present);
        if present {
            reports::archive::retire(pool).await.unwrap();
            assert_eq!(
                query_scalar::<_, Option<PlainDateTime>>(cleaned)
                    .bind(&key)
                    .fetch_one(pool)
                    .await?,
                stamp
            );
        }
    }
    Ok(())
}

/// Use two separate processes with fresh connections and a shared private fixture volume.
#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn shared_snapshot_recovery() -> anyhow::Result<()> {
    if let Ok(stage) = std::env::var("VERIQ_SNAPSHOT_PROCESS") {
        let url = std::env::var("VERIQ_TEST_DATABASE_URL")?;
        anyhow::ensure!(url.ends_with("_test"));
        let pool = MySqlPoolOptions::new()
            .max_connections(2)
            .connect(&url)
            .await?;
        let attempt = std::env::var("VERIQ_SNAPSHOT_ATTEMPT")?.parse()?;
        return match stage.as_str() {
            "writer" => {
                commit_in_child(
                    &pool,
                    std::env::var("VERIQ_SNAPSHOT_WORKSPACE")?.parse()?,
                    attempt,
                )
                .await
            }
            "worker" => {
                recover_in_child(
                    &pool,
                    attempt,
                    std::env::var("VERIQ_SNAPSHOT_RUN")?.parse()?,
                )
                .await
            }
            _ => anyhow::bail!("unknown snapshot test stage"),
        };
    }

    let repo = tempfile::tempdir()?;
    let dir = repo.path();
    run(git(dir).args(["init", "-b", "main"])).await.unwrap();
    std::fs::write(dir.join("version"), "evidence")?;
    run(git(dir).args(["add", "version"])).await.unwrap();
    run(git(dir).args([
        "-c",
        "user.name=QA",
        "-c",
        "user.email=qa@example.test",
        "commit",
        "-m",
        "snapshot",
    ]))
    .await
    .unwrap();
    let url = reqwest::Url::from_directory_path(dir).unwrap();
    let settings = json!({"auth":"NONE","url":url.as_str(),"role":"SOURCE","branch":"main"});
    let f = run_query::fixture::Fixture::open().await?;
    let mut tx = f.pool.begin().await?;
    let (run_id, job, _) = f.failed(&mut tx).await?;
    let wid: String = query_scalar("SELECT public_id FROM veriq_workspaces WHERE id=?")
        .bind(f.w)
        .fetch_one(&mut *tx)
        .await?;
    let attempt: i64 = query_scalar("SELECT id FROM veriq_attempts WHERE job_id=?")
        .bind(job)
        .fetch_one(&mut *tx)
        .await?;
    query(
        "INSERT INTO veriq_evidence_connections
           (workspace_id,public_id,name,kind,revision,enabled,settings,created_by,updated_by)
           VALUES(?,UUID(),UUID(),'GIT',1,1,?,?,?)",
    )
    .bind(f.w)
    .bind(&settings)
    .bind(f.uid)
    .bind(f.uid)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let volume = tempfile::tempdir()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(volume.path(), std::fs::Permissions::from_mode(0o700))?;
    }
    let identity = id();
    std::fs::write(volume.path().join(".veriq-volume"), &identity)?;
    let targets = json!([{"workspaceId":wid,"kind":"GIT","settings":settings}]);
    for (stage, expected_exit) in [("writer", 43), ("worker", 0)] {
        let output = std::process::Command::new(std::env::current_exe()?)
            .args([
                "--ignored",
                "--exact",
                "evidence::collectors::tests::shared_snapshot_recovery",
            ])
            .env("VERIQ_MODE", "cluster")
            .env("VERIQ_REPOSITORIES", volume.path())
            .env("VERIQ_REPOSITORY_VOLUME_ID", &identity)
            .env("VERIQ_EVIDENCE_TARGETS", targets.to_string())
            .env("VERIQ_SNAPSHOT_PROCESS", stage)
            .env("VERIQ_SNAPSHOT_WORKSPACE", f.w.to_string())
            .env("VERIQ_SNAPSHOT_RUN", run_id.to_string())
            .env("VERIQ_SNAPSHOT_ATTEMPT", attempt.to_string())
            .output()?;
        assert_eq!(
            output.status.code(),
            Some(expected_exit),
            "{stage}: {}",
            String::from_utf8_lossy(&output.stdout)
        );
        if stage == "worker" {
            assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        }
    }
    Ok(())
}
