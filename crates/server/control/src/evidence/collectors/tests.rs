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
    let s = json!({"auth":"NONE","url":reqwest::Url::from_directory_path(dir).unwrap().as_str(),"role":"SOURCE","branch":"main"});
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
    let base = json!({"auth":"HTTPS_TOKEN","url":"https://code.example.test/org/repo","role":"KNOWLEDGE","branch":"dev","username":"qa"});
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
#[test]
fn logs_are_scoped_and_secrets_are_always_hidden() {
    let mut logs = Logs {
        wid: "one",
        aid: "this",
        secret: "secret-string",
        sensitive: false,
        records: vec![],
        truncated: false,
        bytes: 0,
    };
    let v = json!({"workspaceId":"one","attemptId":"this","level":"INFO","message":"visible","api_key":"hide","nested":["secret-string"]});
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
