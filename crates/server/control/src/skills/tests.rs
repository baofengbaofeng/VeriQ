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
        settings: Default::default(),
        oauth: None,
        pool: f.pool.clone(),
        store: storage::Store::Local(PathBuf::new()),
        origin: String::new(),
        hashers: Arc::new(tokio::sync::Semaphore::new(1)),
    };
    let token = secret();
    query("INSERT INTO veriq_sessions(account_id,token_hash,expires_at) VALUES(?,?,UTC_TIMESTAMP(6)+INTERVAL 1 HOUR)")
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
    let wid: String = query_scalar("SELECT public_id FROM veriq_workspaces WHERE id=?")
        .bind(f.w)
        .fetch_one(&f.pool)
        .await?;
    let mut db = f.pool.acquire().await?;
    let a = auth::access(&mut db, f.uid, &wid).await.unwrap();
    let other = query(
        "INSERT INTO veriq_accounts(public_id,email,password_hash)
        VALUES(UUID(),CONCAT(UUID(),'@example.test'),'test')",
    )
    .execute(&mut *db)
    .await?
    .last_insert_id() as i64;
    query("INSERT INTO veriq_memberships(workspace_id,account_id,role) VALUES(?,?,'ADMIN')")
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
        "all=true",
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
    assert_eq!(managed["items"].as_array().unwrap().len(), 1);
    for invalid in [
        "all=true&page=1",
        "all=true&size=10",
        "all=true&all=true",
        "manage=true&all=true&page=1",
        "manage=true&all=true&size=100",
        "manage=true&all=true&all=false",
        "manage=true&all=invalid",
    ] {
        r.query = invalid;
        assert!(matches!(
            workspace(&r, &a, &wid, &[]).await,
            Err(Fault(422, _))
        ));
    }
    r.query = "manage=true&all=true&kinds=document&sort=revision:asc";
    let full = body(workspace(&r, &a, &wid, &[]).await.unwrap()).await;
    assert_eq!(full["items"].as_array().unwrap().len(), 2);
    assert_eq!(full["items"][0]["revision"], 1);
    assert_eq!(full["items"][1]["revision"], 2);
    assert_eq!(
        body(workspace(&r, &admin, &wid, &[]).await.unwrap()).await["total"],
        0
    );
    r.query = "manage=true&all=true&q=Second";
    let searched = body(workspace(&r, &a, &wid, &[]).await.unwrap()).await;
    assert_eq!(searched["total"], 1);
    assert_eq!(searched["items"][0]["revision"], 2);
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

    // The conversation picker cannot expose private revisions or management metadata.
    let member = Access {
        uid: other,
        w: f.w,
        ..Default::default()
    };
    r.query = "all=true&q=PRIVATE_SKILL";
    let shared = body(workspace(&r, &member, &wid, &[]).await.unwrap()).await;
    assert_eq!(shared["total"], 1);
    assert_eq!(shared["items"][0]["versionId"], vid);
    assert!(shared["items"][0].get("hasGrant").is_none());
    r.query = "all=true&manage=true";
    assert!(matches!(
        workspace(&r, &member, &wid, &[]).await,
        Err(Fault(403, _))
    ));
    r.query = "";
    // The administrator may review an actively shared document, but a former
    // grant must not allow discovery, preview (including cache hits) or execution.
    assert!(fetch(&r, &admin, vid, true).await.is_ok());
    r.query = "file=SKILL.md";
    let file = body(workspace(&r, &a, &wid, &[vid]).await.unwrap()).await;
    assert_eq!(file, json!({"base64": STANDARD.encode("Read only")}));
    for invalid in [
        "file=",
        "file=..%2FSKILL.md",
        "file=SKILL.md&file=x",
        "extra=1",
    ] {
        r.query = invalid;
        assert!(matches!(
            workspace(&r, &a, &wid, &[vid]).await,
            Err(Fault(422, _))
        ));
    }
    r.query = "file=missing.png";
    assert!(matches!(
        workspace(&r, &a, &wid, &[vid]).await,
        Err(Fault(404, _))
    ));
    r.query = "";
    r.method = "POST";
    r.body = br#"{"action":"UNSHARE"}"#;
    let _ = workspace(&r, &a, &wid, &[vid, "access"]).await.unwrap();
    let withdrawn = Request {
        method: "GET",
        employee: None,
        query: "file=SKILL.md",
        body: b"",
        ..r
    };
    assert!(matches!(
        workspace(&withdrawn, &admin, &wid, &[vid]).await,
        Err(Fault(403, _))
    ));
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
    r.query = "all=true";
    assert_eq!(
        body(workspace(&r, &member, &wid, &[]).await.unwrap()).await["total"],
        0
    );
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
        "INSERT INTO veriq_conversations(workspace_id,public_id,title,created_by,updated_by)
        VALUES(?,?,'Skill recovery',?,?)",
    )
    .bind(f.w)
    .bind(&conversation)
    .bind(f.uid)
    .bind(f.uid)
    .execute(&mut *db)
    .await?
    .last_insert_id();
    query("INSERT INTO veriq_conversation_profiles(conversation_id,settings,created_by,updated_by) VALUES(?,?,?,?)")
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
    // Neither full-list query may silently stop at the page-size cap.
    for revision in 0..101 {
        let data = serde_json::to_vec(&json!({
            "code":"ALL_VERSIONS","name":"Checklist","description":"",
            "revision":revision,"format":"MD","content":STANDARD.encode("Checklist")
        }))?;
        let upload = Request {
            employee: None,
            method: "POST",
            body: &data,
            query: "",
            ..r
        };
        let _ = account(&upload, f.uid, &[]).await.unwrap();
    }
    r.method = "GET";
    r.body = b"";
    r.query = "manage=true&all=true&q=ALL_VERSIONS&sort=revision:desc";
    let complete = body(workspace(&r, &a, &wid, &[]).await.unwrap()).await;
    assert_eq!(complete["total"], 101);
    assert_eq!(complete["items"].as_array().unwrap().len(), 101);
    assert_eq!(complete["items"][100]["revision"], 1);
    r.query = "all=true&q=ALL_VERSIONS";
    let choices = body(workspace(&r, &a, &wid, &[]).await.unwrap()).await;
    assert_eq!(choices["total"], 101);
    assert_eq!(choices["items"].as_array().unwrap().len(), 101);
    assert_eq!(choices["totalPages"], 1);
    r.query = "manage=true&q=ALL_VERSIONS&page=1&size=100";
    let paged = body(workspace(&r, &a, &wid, &[]).await.unwrap()).await;
    assert_eq!(paged["totalPages"], 2);
    assert_eq!(paged["items"].as_array().unwrap().len(), 100);
    Ok(())
}
