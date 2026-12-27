use super::*;
use ring::signature::{Ed25519KeyPair, KeyPair};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn fixture() -> (tempfile::TempDir, Host, Ed25519KeyPair, Value) {
    let dir = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
    }
    #[cfg(windows)]
    veriq_platform_native::private_directory(dir.path()).unwrap();
    let mut host = Host::new(false).unwrap();
    host.profile = dir.path().to_owned();
    host.token = None;
    host.origin = "https://example.invalid".into();
    host.binding = ipc::Scope {
        workspace: Uuid::new_v4().to_string(),
        device: Uuid::new_v4().to_string(),
        user: Uuid::new_v4().to_string(),
    };
    host.selected = host.binding.workspace.clone();
    let signing = Ed25519KeyPair::from_seed_unchecked(&[3; 32]).unwrap();
    let script = "export default async function test() { return '✓'; }";
    let now = OffsetDateTime::now_utc();
    let payload = json!({"v":1,"packageId":Uuid::new_v4(),"publicationId":Uuid::new_v4(),
        "workspaceId":host.selected,"runtimeId":host.binding.device,"user":host.binding.user,"server":host.origin,
        "engineId": enrollment::engine().unwrap(),
        "title": "Signed test",
        "sha256": hex::encode(Sha256::digest(script)),
        "script": script,
        "data": {
            "secretVersions": [],
            "publication": {
                "versionNo": 1,
                "publishedAt": veriq_clock::stamp(now),
                "resourceId": Uuid::new_v4()
            }
        },
        "issuedAt": veriq_clock::stamp(now-time::Duration::minutes(5)),
        "expiresAt": veriq_clock::stamp(now+time::Duration::minutes(10)),
        "timeoutMs": 500
    });
    (dir, host, signing, payload)
}

fn pin(host: &Host, key: &Ed25519KeyPair, revoked: bool) {
    let bytes = key.public_key().as_ref();
    let digest = hex::encode(Sha256::digest(bytes));
    let trust = OfflineTrust {
        user: host.binding.user.clone(),
        workspace: host.selected.clone(),
        device: host.binding.device.clone(),
        server: host.origin.clone(),
        issuer: "fixture".into(),
        fingerprint: digest.clone(),
        revision: 1,
        key: Some(hex::encode(bytes)),
        revoked: if revoked {
            [digest].into()
        } else {
            Default::default()
        },
    };
    let path = host.runtime().join(OfflineTrust::FILE);
    if path.exists() {
        fs::remove_file(&path).unwrap();
    }
    serde_json::to_writer(recording::private_file(&path).unwrap(), &trust).unwrap();
}

fn signed(key: &Ed25519KeyPair, payload: &Value) -> Vec<u8> {
    let text = payload.to_string();
    let signature = hex::encode(key.sign(text.as_bytes()).as_ref());
    serde_json::to_vec(&json!({"payload":text,"signature":signature})).unwrap()
}

#[tokio::test]
async fn download_then_page_read_source_and_clear() {
    let (_dir, mut host, key, mut p) = fixture();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    host.origin = format!("http://{}", listener.local_addr().unwrap());
    host.client = reqwest::Client::builder().no_proxy().build().unwrap();
    host.token = Some("test-token".into());
    p["server"] = json!(host.origin);
    pin(&host, &key, false);
    let raw = signed(&key, &p);
    let reply = raw.clone();
    let http = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = vec![];
        while !request.ends_with(b"}") {
            assert!(request.len() < 8192 && stream.read_buf(&mut request).await.unwrap() > 0);
        }
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            reply.len()
        );
        stream.write_all(response.as_bytes()).await.unwrap();
        stream.write_all(&reply).await.unwrap();
        String::from_utf8(request).unwrap()
    });
    let publication = p["publicationId"].as_str().unwrap();
    let row = download(&host, publication, false).await.unwrap();
    let request = http.await.unwrap();
    assert!(request.starts_with(&format!(
        "POST /api/v1/workspaces/{}/offline-packages ",
        host.selected
    )));
    let input: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(input["runtimeId"], host.binding.device);
    assert_eq!(input["publicationId"], publication);
    let id = row["bundleId"].as_str().unwrap();
    assert_eq!(p["packageId"], id);
    assert_eq!(fs::read(file(&host, id).unwrap()).unwrap(), raw);
    let page = query::packages(&host, &json!({"q":"sIgNeD","size":1})).unwrap();
    assert_eq!(page["items"][0], row);
    assert!(!page.to_string().contains("export default"));
    assert_eq!(
        query::packages(&host, &json!({"debug":true})).unwrap()["total"],
        0
    );
    let mut read = json!({
        "operation": "readResource",
        "workspaceId": host.selected,
        "bundleId": id,
        "collection": "resources"
    });
    let resources = dispatch(&host, "readResource", &read).await.unwrap();
    let resource = &resources["items"][0];
    assert_eq!(resource["latestVersionId"], publication);
    read["resourceId"] = resource["id"].clone();
    read["versionId"] = json!(publication);
    read["collection"] = json!("sourcePage");
    let files = dispatch(&host, "readResource", &read).await.unwrap();
    let mut source = json!({"operation":"source","workspaceId":host.selected,"bundleId":id,
        "resourceId":resource["id"],"versionId":publication,"file":files["items"][0]});
    assert_eq!(
        dispatch(&host, "source", &source).await.unwrap(),
        p["script"]
    );
    for (field, value) in [
        ("sizeBytes", json!(1)),
        ("sha256", json!("bad")),
        ("path", json!("../nonce")),
    ] {
        let mut bad = source.clone();
        bad["file"][field] = value;
        assert!(dispatch(&host, "source", &bad).await.is_err());
    }
    source["workspaceId"] = json!(Uuid::new_v4());
    assert_eq!(dispatch(&host, "source", &source).await, Err(DENIED));
    let clear = json!({"operation":"clearBundle","bundleId":id});
    dispatch(&host, "clearBundle", &clear).await.unwrap();
    assert!(load(&host, id).is_err());
    assert!(bundles(&host).unwrap().is_empty());
}

#[test]
fn rejects_tampered_expired_foreign_and_revoked_packages() {
    let (_dir, host, key, p) = fixture();
    let publication = p["publicationId"].as_str().unwrap();
    let id = p["packageId"].as_str().unwrap();
    let raw = signed(&key, &p);
    assert_eq!(store(&host, &raw, publication, false), Err(UNTRUSTED));
    pin(&host, &key, false);
    for field in [
        "workspaceId",
        "user",
        "server",
        "runtimeId",
        "sha256",
        "engineId",
    ] {
        let mut bad = p.clone();
        bad[field] = json!(Uuid::new_v4());
        assert!(store(&host, &signed(&key, &bad), publication, false).is_err());
    }
    let mut bad = p.clone();
    bad["expiresAt"] = json!(veriq_clock::stamp(
        OffsetDateTime::now_utc() - time::Duration::minutes(1)
    ));
    assert!(store(&host, &signed(&key, &bad), publication, false).is_err());
    assert_eq!(store(&host, &raw, publication, true), Err(BAD_PACKAGE));
    assert!(bundles(&host).unwrap().is_empty());
    let mut debug = p.clone();
    debug["v"] = json!(2);
    let inspect = signed(&key, &debug);
    assert!(
        offline::verify(
            &inspect,
            key.public_key().as_ref(),
            enrollment::engine().unwrap()
        )
        .is_err()
    );
    store(&host, &inspect, publication, true).unwrap();
    let path = file(&host, id).unwrap();
    let mut altered: Value = serde_json::from_slice(&raw).unwrap();
    altered["payload"] = json!(debug.to_string());
    fs::write(&path, altered.to_string()).unwrap();
    assert_eq!(load(&host, id), Err(BAD_PACKAGE));
    fs::write(path, raw).unwrap();
    pin(&host, &key, true);
    assert_eq!(load(&host, id), Err(UNTRUSTED));
    assert!(file(&host, "../nonce").is_err());
}

#[tokio::test]
async fn audit_is_durable_account_scoped_and_paginated_after_filtering() {
    let (_dir, mut host, _, _) = fixture();
    let user = host.binding.user.clone();
    audit(&host, "download", "success").await.unwrap();
    audit(&host, "setCredential", "failure").await.unwrap();
    audit(&host, "source", "success").await.unwrap();
    let q = json!({"q":"localAGENTwrite","page":2,"size":1,"sort":"outcome:asc"});
    let page = audit::page(&host, &user, &q).await.unwrap();
    assert_eq!(page["total"], 2);
    assert_eq!(page["items"][0]["outcome"], "success");
    assert_eq!(page["items"][0]["delivery"], "pending");
    assert_eq!(
        audit::page(&host, &Uuid::new_v4().to_string(), &q)
            .await
            .unwrap()["total"],
        0
    );
    host.origin = "https://other.invalid".into();
    assert_eq!(audit::page(&host, &user, &q).await.unwrap()["total"], 0);
}

#[test]
fn current_scope_and_query_limits_are_mandatory() {
    let (_dir, host, _, _) = fixture();
    let mut me = json!({
        "accountId": host.binding.user,
        "workspaces": [{
        "workspaceId": host.selected,
        "permissions": ["execute","download"]
    }]
    });
    assert!(permitted(&host, &me));
    me["workspaces"][0]["permissions"] = json!(["execute"]);
    assert!(!permitted(&host, &me));
    for q in [
        json!({"page":0}),
        json!({"size":101}),
        json!({"q":"\n"}),
        json!({"sort":"name:desc"}),
        json!({"debug":null}),
        json!({"debug":"true"}),
        json!({"sort":"createdAt:asc,createdAt:desc"}),
        json!({"path":".."}),
    ] {
        assert_eq!(query::packages(&host, &q), Err(INVALID));
    }
}

#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore = "Requires an isolated DBus session with a disposable unlocked Secret Service"]
async fn signed_inspection_package_uses_native_credential_vault() {
    assert_eq!(
        std::env::var("VERIQ_ISOLATED_SECRET_SERVICE").as_deref(),
        Ok("1")
    );
    let (_dir, mut host, key, mut package) = fixture();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    host.origin = format!("http://{}", listener.local_addr().unwrap());
    host.client = reqwest::Client::builder().no_proxy().build().unwrap();
    host.token = Some("test-token".into());
    package["server"] = json!(host.origin);
    let version = Uuid::new_v4();
    let publication = package["publicationId"].as_str().unwrap().to_string();
    package["v"] = json!(2);
    package["data"]["secretVersions"] = json!([{"secretRef":"login","versionId":version}]);
    pin(&host, &key, false);
    let row = store(&host, &signed(&key, &package), &publication, true).unwrap();
    let id = &row["bundleId"];
    let list = json!({"operation":"credentials","bundleId":id});
    let reference = json!({"workspaceId":host.selected,"issuerId":"fixture","secretRef":"login","versionId":version});
    let secret = Uuid::new_v4().to_string();
    let set = json!({"operation":"setCredential","bundleId":id,"reference":reference,"value":{"password":secret}});
    let remove = json!({"operation":"removeCredential","bundleId":id,"reference":reference});
    let lock = ipc::owner_file(host.runtime()).unwrap();
    lock.try_lock().unwrap();
    enrollment::drained(host.runtime()).await.unwrap();
    let endpoint = tokio::spawn(async move {
        for revoked in [true, false] {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![];
            while !request.ends_with(b"\r\n\r\n") {
                assert!(request.len() < 8192 && stream.read_buf(&mut request).await.unwrap() > 0);
            }
            let request = String::from_utf8(request).unwrap();
            assert!(request.contains(&format!(
                "credentials?versionId={version}&revoked=false&size=1"
            )));
            let body = json!({
                "total": 1,
                "items": [{
                "versionId": version,
                "secretRef": "login",
                "revoked": revoked
            }]
            })
            .to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        }
    });
    assert_eq!(dispatch(&host, "setCredential", &set).await, Err(DENIED));
    assert!(!host.runtime().join("credential-vault.json").exists());
    dispatch(&host, "setCredential", &set).await.unwrap();
    endpoint.await.unwrap();
    let result = dispatch(&host, "credentials", &list).await.unwrap();
    assert_eq!(result["references"][0]["configured"], true);
    assert!(!result.to_string().contains(&secret));
    dispatch(&host, "removeCredential", &remove).await.unwrap();
    assert_eq!(
        dispatch(&host, "credentials", &list).await.unwrap()["references"][0]["configured"],
        false
    );
}
