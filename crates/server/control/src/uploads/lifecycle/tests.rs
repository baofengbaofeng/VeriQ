use super::*;

#[tokio::test]
async fn local_reclamation_only_prunes_temporary_files_in_retired_namespace() {
    let directory = std::env::temp_dir().join(id());
    tokio::fs::create_dir(&directory).await.unwrap();
    let unknown = directory.join("unexpected");
    tokio::fs::write(&unknown, b"preserve").await.unwrap();
    assert!(prune(&directory).await.is_err());
    assert_eq!(tokio::fs::read(&unknown).await.unwrap(), b"preserve");
    tokio::fs::remove_file(unknown).await.unwrap();
    tokio::fs::write(directory.join(id()), b"temporary")
        .await
        .unwrap();
    prune(&directory).await.unwrap();
    prune(&directory).await.unwrap();
    assert!(!directory.exists());
}

const SEED: &str = "
INSERT INTO veriq_workspaces(public_id,name) VALUES(UUID(),'offline recovery');
SET @w=LAST_INSERT_ID();
INSERT INTO veriq_accounts(public_id,email,password_hash) VALUES(UUID(),CONCAT(UUID(),'@example.test'),'disabled');
SET @owner=LAST_INSERT_ID();
INSERT INTO veriq_memberships(workspace_id,account_id,role) VALUES(@w,@owner,'OWNER');
INSERT INTO veriq_runtimes(workspace_id,public_id,name,token_hash,engine,enrolled,owner_hash,last_seen)
    VALUES(@w,UUID(),'offline',@token,'fixture',1,@instance,UTC_TIMESTAMP(6));
SET @d=LAST_INSERT_ID();
INSERT INTO veriq_device_permissions(workspace_id,runtime_id,owner_id,member_ids) VALUES(@w,@d,@owner,JSON_ARRAY());
INSERT INTO veriq_compilations(workspace_id,public_id,title,source,dependencies,timeout_ms,state,engine,created_by)
    VALUES(@w,UUID(),'test','',JSON_ARRAY(),30000,'PUBLISHED','fixture',@owner);
INSERT INTO veriq_publications(workspace_id,public_id,compilation_id,revision,title,script,digest,inventory,frozen,
    timeout_ms,engine) VALUES(@w,UUID(),LAST_INSERT_ID(),1,'test','',@sha,JSON_ARRAY(),JSON_ARRAY(),30000,\
        'fixture');
SET @pub=LAST_INSERT_ID(),@package=UUID();
INSERT INTO veriq_offline_reports(workspace_id,public_id,runtime_id,package_key,attempt_key,manifest,proof,\
        outcome,digest)
    VALUES(@w,@receipt,@d,@package,UUID(),JSON_OBJECT(),JSON_OBJECT(),'PASSED',@sha);
SET @report=LAST_INSERT_ID();
INSERT INTO veriq_offline_packages(workspace_id,public_id,runtime_id,publication_id,request_key,request_hash,\
        payload_hash,
    script_hash,envelope,expires_at,report_id,created_by,updated_by)
    VALUES(@w,@package,@d,@pub,UUID(),@sha,@sha,@sha,JSON_OBJECT(),UTC_TIMESTAMP(6),@report,@owner,@owner);
INSERT INTO veriq_offline_uploads(workspace_id,public_id,report_id,digest,size_bytes,chunks,created_by,updated_by)
    VALUES(@w,UUID(),@report,@sha,3,JSON_ARRAY(),@d,@d);
";

async fn advance(app: &App, w: i64) {
    query(
        "UPDATE veriq_offline_upload_generations SET last_activity_at=UTC_TIMESTAMP(6)-INTERVAL 10 DAY,
        review_at=UTC_TIMESTAMP(6)-INTERVAL 1 DAY WHERE workspace_id=?",
    )
    .bind(w)
    .execute(&app.pool)
    .await
    .unwrap();
    cleanup(app).await.unwrap();
}

async fn cursor(pool: &MySqlPool, w: i64) -> Upload {
    let row =
        query("SELECT *,report_id AS attempt_id FROM veriq_offline_uploads WHERE workspace_id=?")
            .bind(w)
            .fetch_one(pool)
            .await
            .unwrap();
    Upload::decode(&row).unwrap()
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL without concurrent workers"]
async fn offline_upload_quarantine_resume_generation_and_cleanup() {
    let url = std::env::var("VERIQ_TEST_DATABASE_URL").unwrap();
    assert!(url.ends_with("_test"));
    let pool = MySqlPool::connect(&url).await.unwrap();
    let root = std::env::temp_dir().join(id());
    let app = App {
        signing: None,
        pools: None,
        shutdown: shutdown::Shutdown::default(),
        inbox_signals: Default::default(),
        exporter: None,
        settings: Default::default(),
        pool: pool.clone(),
        store: storage::Store::Local(root.clone()),
        origin: String::new(),
        hashers: Arc::new(Semaphore::new(1)),
    };
    let instance = Uuid::new_v4();
    let token = secret();
    let hash = hex::encode(digest(b"abc"));
    let receipt = id();
    let mut db = pool.acquire().await.unwrap();
    query("SET @token=UNHEX(?),@instance=UNHEX(?),@sha=UNHEX(?),@receipt=?")
        .bind(hex::encode(digest(&token)))
        .bind(hex::encode(digest(instance.as_bytes())))
        .bind(&hash)
        .bind(&receipt)
        .execute(&mut *db)
        .await
        .unwrap();
    sqlx::raw_sql(SEED).execute(&mut *db).await.unwrap();
    let w: i64 = query_scalar("SELECT CAST(@w AS SIGNED)")
        .fetch_one(&mut *db)
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
    headers.insert("x-veriq-instance", instance.to_string().parse().unwrap());
    headers.insert("x-upload-offset", "0".parse().unwrap());
    headers.insert("x-chunk-sha256", hash.parse().unwrap());
    headers.insert("content-type", "application/octet-stream".parse().unwrap());
    let request = |method| Request {
        employee: None,
        app: &app,
        headers: &headers,
        rid: "test",
        method,
        query: "",
        body: if method == "PUT" { b"abc" } else { b"" },
    };
    let target = Target::Offline(&receipt);
    dispatch(&request("PUT"), target, &hash).await.unwrap();
    let old = cursor(&pool, w).await;
    let chunk = old.key(0);
    let orphan = format!("{w}/{}/{hash}", old.namespace);
    app.store.put(&orphan, b"abc").await.unwrap();
    let temporary = root.join(w.to_string()).join(&old.namespace).join(id());
    tokio::fs::write(&temporary, b"partial").await.unwrap();
    advance(&app, w).await;
    assert_eq!(app.store.get(&chunk).await.unwrap(), b"abc");
    dispatch(&request("GET"), target, &hash).await.unwrap();
    assert_eq!(cursor(&pool, w).await.offset, 3);
    query("UPDATE veriq_runtimes SET deleted=1 WHERE workspace_id=?")
        .bind(w)
        .execute(&pool)
        .await
        .unwrap();
    advance(&app, w).await;
    assert!(matches!(
        dispatch(&request("GET"), target, &hash).await,
        Err(Fault(401, _))
    ));
    advance(&app, w).await;
    let next = cursor(&pool, w).await;
    assert_ne!(next.namespace, old.namespace);
    assert_eq!(next.offset, 0);
    assert!(next.chunks.is_empty());
    query("UPDATE veriq_runtimes SET deleted=0,last_seen=UTC_TIMESTAMP(6) WHERE workspace_id=?")
        .bind(w)
        .execute(&pool)
        .await
        .unwrap();
    dispatch(&request("PUT"), target, &hash).await.unwrap();
    dispatch(&request("POST"), target, &hash).await.unwrap();
    let published = format!("{w}/{}/{hash}", next.namespace);
    // Simulate a delayed old write and failure to delete one reserved object.
    assert!(matches!(after_write(&pool, &old).await, Err(Fault(409, _))));
    let path = root.join(&chunk);
    tokio::fs::remove_file(&path).await.unwrap();
    tokio::fs::create_dir(&path).await.unwrap();
    assert!(cleanup(&app).await.is_err());
    tokio::fs::remove_dir(&path).await.unwrap();
    app.store.put(&chunk, b"abc").await.unwrap();
    advance(&app, w).await;
    assert!(!path.exists());
    assert!(!root.join(&orphan).exists());
    assert!(!temporary.exists());
    assert_eq!(app.store.get(&published).await.unwrap(), b"abc");
    assert!(cursor(&pool, w).await.sealed);
    let events: Vec<String> =
        query_scalar("SELECT operation FROM veriq_audit_events WHERE workspace_id=? AND target=?")
            .bind(w)
            .bind(&old.namespace)
            .fetch_all(&pool)
            .await
            .unwrap();
    for event in [
        "started",
        "resumed",
        "quarantined.REVOKED",
        "detached.REVOKED",
        "late_write",
        "cleanup_failed",
        "reclaimed",
    ] {
        assert!(
            events.contains(&format!("offline.upload.{event}")),
            "{events:?}"
        );
    }
    let states: Vec<(i64, String)> = sqlx::query_as(
        "SELECT generation,phase FROM veriq_offline_upload_generations
        WHERE workspace_id=? ORDER BY generation",
    )
    .bind(w)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        states,
        vec![(1, "RECLAIMED".to_string()), (2, "SEALED".to_string())]
    );
    tokio::fs::remove_dir_all(root).await.unwrap();
    for table in [
        "veriq_outbox",
        "veriq_audit_events",
        "veriq_offline_upload_generations",
        "veriq_offline_uploads",
        "veriq_offline_packages",
        "veriq_offline_reports",
        "veriq_publications",
        "veriq_compilations",
        "veriq_device_permissions",
        "veriq_runtimes",
        "veriq_memberships",
    ] {
        query(&format!("DELETE FROM {table} WHERE workspace_id=?"))
            .bind(w)
            .execute(&mut *db)
            .await
            .unwrap();
    }
    sqlx::raw_sql(
        "DELETE FROM veriq_accounts WHERE id=@owner; DELETE FROM veriq_workspaces WHERE id=@w;",
    )
    .execute(&mut *db)
    .await
    .unwrap();
}
