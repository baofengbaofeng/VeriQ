//! Verify private revision and workspace grant metadata independently.
use super::*;

async fn body(response: Response) -> Value {
    let bytes = axum::body::to_bytes(response.into_body(), 65536)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn skill_access_scopes_and_removed_defaults() -> anyhow::Result<()> {
    let f = run_query::fixture::Fixture::open().await?;
    let app = App {
        signing: None,
        pools: None,
        shutdown: Default::default(),
        inbox_signals: Default::default(),
        exporter: None,
        oauth: None,
        pool: f.pool.clone(),
        store: storage::Store::Local(PathBuf::new()),
        origin: String::new(),
        hashers: Arc::new(tokio::sync::Semaphore::new(1)),
    };
    let token = secret();
    query("INSERT INTO sessions(account_id,token_hash,expires_at) VALUES(?,?,UTC_TIMESTAMP(6)+INTERVAL 1 HOUR)")
        .bind(f.uid).bind(digest(&token)).execute(&f.pool).await?;
    let mut headers = HeaderMap::new();
    headers.insert("authorization", format!("Bearer {token}").parse()?);
    let mut r = Request {
        employee: None,
        app: &app,
        headers: &headers,
        rid: "test",
        query: "",
        method: "POST",
        body: b"",
    };
    let wid: String = query_scalar("SELECT public_id FROM workspaces WHERE id=?")
        .bind(f.w)
        .fetch_one(&f.pool)
        .await?;
    let mut db = f.pool.acquire().await?;
    let a = auth::access(&mut db, f.uid, &wid).await.unwrap();
    let other = query(
        "INSERT INTO accounts(public_id,email,password_hash)
        VALUES(UUID(),CONCAT(UUID(),'@example.test'),'test')",
    )
    .execute(&mut *db)
    .await?
    .last_insert_id() as i64;
    query("INSERT INTO memberships(workspace_id,account_id,role) VALUES(?,?,'ADMIN')")
        .bind(f.w)
        .bind(other)
        .execute(&mut *db)
        .await?;
    let admin = auth::access(&mut db, other, &wid).await.unwrap();
    let upload = |revision: i64, name: &str| {
        serde_json::to_vec(&json!({
            "code":"PRIVATE_SKILL","name":name,"revision":revision,"description":"Review",
            "format":"MD","content":STANDARD.encode("Read only")
        }))
        .unwrap()
    };
    let old = upload(0, "First");
    r.body = &old;
    let first = body(account(&r, f.uid, &[]).await.unwrap()).await;
    let vid = first["versionId"].as_str().unwrap();
    let new = upload(1, "Second");
    r.body = &new;
    let _ = account(&r, f.uid, &[]).await.unwrap();
    r.method = "GET";
    r.body = b"";
    for query in [
        "kinds=unknown",
        "kinds=script,script",
        "sort=revision:desc,revision:asc",
        "sort=name:desc",
        "sort=kind:invalid",
    ] {
        r.query = query;
        assert!(matches!(account(&r, f.uid, &[]).await, Err(Fault(422, _))));
    }
    r.query = "kinds=script";
    assert_eq!(
        body(account(&r, f.uid, &[]).await.unwrap()).await["total"],
        0
    );
    r.query = "kinds=document,script&sort=revision:asc&size=1&page=2";
    let second = body(account(&r, f.uid, &[]).await.unwrap()).await;
    assert_eq!(second["total"], 2);
    assert_eq!(second["items"][0]["revision"], 2);
    r.query = "manage=true&kinds=document&sort=kind:asc,revision:desc&size=1";
    let managed = body(workspace(&r, &a, &wid, &[]).await.unwrap()).await;
    assert_eq!(managed["total"], 2);
    assert_eq!(managed["items"][0]["revision"], 2);
    r.query = "q=First&size=1";
    let personal = body(account(&r, f.uid, &[]).await.unwrap()).await;
    assert_eq!(personal["total"], 1);
    let item = &personal["items"][0];
    assert_eq!(item["isLatest"], false);
    assert!(item.get("hasGrant").is_none());
    let sid = item["skillId"].as_str().unwrap();
    r.query = "manage=true";
    let own = body(workspace(&r, &a, &wid, &[]).await.unwrap()).await;
    assert_eq!(own["items"][0]["hasGrant"], false);
    assert_eq!(
        body(workspace(&r, &admin, &wid, &[]).await.unwrap()).await["total"],
        0
    );
    r.method = "PUT";
    r.query = "";
    r.body = br#"{"action":"DELETE","revision":1}"#;
    assert!(matches!(
        account(&r, f.uid, &[sid]).await,
        Err(Fault(409, _))
    ));
    r.method = "POST";
    r.body = br#"{"action":"DISABLE"}"#;
    assert!(matches!(
        workspace(&r, &a, &wid, &[vid, "access"]).await,
        Err(Fault(404, _))
    ));
    r.body = br#"{"action":"SHARE"}"#;
    let _ = workspace(&r, &a, &wid, &[vid, "access"]).await.unwrap();
    r.method = "GET";
    r.body = b"";
    for manage in [false, true] {
        r.query = if manage { "manage=true" } else { "" };
        let page = body(workspace(&r, &admin, &wid, &[]).await.unwrap()).await;
        assert_eq!(page["total"], 1);
        let item = &page["items"][0];
        assert!(item.get("isLatest").is_none());
        assert_eq!(item.get("hasGrant"), manage.then_some(&Value::Bool(true)));
    }

    r.query = "";
    // The administrator may review an actively shared document, but a former
    // grant must not allow discovery, preview (including cache hits) or execution.
    assert!(fetch(&r, &admin, vid, true).await.is_ok());
    r.method = "POST";
    r.body = br#"{"action":"UNSHARE"}"#;
    let _ = workspace(&r, &a, &wid, &[vid, "access"]).await.unwrap();
    for review in [true, false] {
        assert!(matches!(
            fetch(&r, &admin, vid, review).await,
            Err(Fault(403, _))
        ));
    }
    r.body = br#"{"action":"APPROVE"}"#;
    assert!(matches!(
        workspace(&r, &a, &wid, &[vid, "access"]).await,
        Err(Fault(422, _))
    ));
    r.method = "GET";
    r.body = b"";
    r.query = "manage=true";
    assert_eq!(
        body(workspace(&r, &admin, &wid, &[]).await.unwrap()).await["total"],
        0
    );
    r.query = "";

    // An explicit empty selection bypasses a deleted default without
    // changing the original profile or reviving a previously cached bundle.
    let conversation = id();
    let cid = query(
        "INSERT INTO conversations(workspace_id,public_id,title,created_by,updated_by)
        VALUES(?,?,'Skill recovery',?,?)",
    )
    .bind(f.w)
    .bind(&conversation)
    .bind(f.uid)
    .bind(f.uid)
    .execute(&mut *db)
    .await?
    .last_insert_id();
    query("INSERT INTO conversation_profiles(conversation_id,settings,created_by,updated_by) VALUES(?,?,?,?)")
        .bind(cid).bind(json!({"defaultSkills":[vid]})).bind(f.uid).bind(f.uid).execute(&mut *db).await?;
    assert_eq!(
        prepare(&r, &a, &conversation, &None).await.unwrap().len(),
        1
    );
    let output = execution::release(&r, f.uid, &wid, vid, Ok("allowed".into()))
        .await
        .unwrap();
    assert_eq!(body(output).await["output"], "allowed");
    r.method = "PUT";
    r.query = "";
    r.body = br#"{"action":"DELETE","revision":2}"#;
    let _ = account(&r, f.uid, &[sid]).await.unwrap();
    assert!(matches!(
        execution::release(&r, f.uid, &wid, vid, Ok("secret".into())).await,
        Err(Fault(403, _))
    ));
    assert!(prepare(&r, &a, &conversation, &None).await.is_err());
    assert!(
        prepare(&r, &a, &conversation, &Some(vec![]))
            .await
            .unwrap()
            .is_empty()
    );
    assert!(prepare(&r, &a, &conversation, &None).await.is_err());
    Ok(())
}
