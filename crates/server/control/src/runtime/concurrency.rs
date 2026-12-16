use super::*;

async fn presence(app: &App, db: &mut Db, token: &str) -> Result<Device> {
    let mut headers = HeaderMap::new();
    headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
    headers.insert("x-veriq-instance", id().parse().unwrap());
    resolve_device(
        db,
        &Request {
            employee: None,
            app,
            rid: "test",
            headers: &headers,
            body: b"{}",
            query: "",
            method: "POST",
        },
        true,
    )
    .await
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn unrelated_devices_can_renew_while_ownership_and_workspace_are_fenced() {
    let url = std::env::var("VERIQ_TEST_DATABASE_URL").unwrap();
    assert!(url.ends_with("_test"));
    let pool = MySqlPool::connect(&url).await.unwrap();
    let app = App {
        signing: None,
        pools: None,
        exporter: None,
        oauth: None,
        pool: pool.clone(),
        store: storage::Store::Local(PathBuf::new()),
        origin: String::new(),
        hashers: Arc::new(tokio::sync::Semaphore::new(1)),
    };
    let mut seed = pool.begin().await.unwrap();
    let w = query("INSERT INTO workspaces(public_id,name) VALUES(?,'independent sessions')")
        .bind(id())
        .execute(&mut *seed)
        .await
        .unwrap()
        .last_insert_id() as i64;
    let keys = [secret(), secret()];
    for key in &keys {
        query("INSERT INTO runtimes(workspace_id,public_id,name,token_hash,engine,enrolled) VALUES(?,?,'fixture',?,?,1)").bind(w).bind(id()).bind(digest(key)).bind(ENGINE).execute(&mut *seed).await.unwrap();
    }
    seed.commit().await.unwrap();
    let mut first = pool.begin().await.unwrap();
    let mut second = pool.begin().await.unwrap();
    let device = presence(&app, &mut first, &keys[0]).await.unwrap();
    // NOWAIT tests the actual conflicting lock, independent of server load.
    for (statement, pk) in [
        ("SELECT id FROM workspaces WHERE id=? FOR UPDATE NOWAIT", w),
        (
            "SELECT id FROM runtimes WHERE id=? FOR UPDATE NOWAIT",
            device.pk,
        ),
    ] {
        let err = query(statement)
            .bind(pk)
            .fetch_one(&mut *second)
            .await
            .unwrap_err();
        assert_eq!(
            err.as_database_error()
                .unwrap()
                .try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
                .unwrap()
                .number(),
            3572
        );
    }
    query("SET innodb_lock_wait_timeout=1")
        .execute(&mut *second)
        .await
        .unwrap();
    let other = presence(&app, &mut second, &keys[1]).await;
    first.commit().await.unwrap();
    second.rollback().await.unwrap();
    let mut cleanup = pool.begin().await.unwrap();
    let contested = presence(&app, &mut cleanup, &keys[0]).await;
    query("DELETE FROM runtimes WHERE workspace_id=?")
        .bind(w)
        .execute(&mut *cleanup)
        .await
        .unwrap();
    query("DELETE FROM workspaces WHERE id=?")
        .bind(w)
        .execute(&mut *cleanup)
        .await
        .unwrap();
    cleanup.commit().await.unwrap();
    assert!(matches!(contested, Err(Fault(409, "DEVICE_BUSY"))));
    assert_ne!(other.unwrap().pk, device.pk);
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn capacity_skips_busy_resources_without_partial_or_duplicate_holds() {
    let url = std::env::var("VERIQ_TEST_DATABASE_URL").unwrap();
    assert!(url.ends_with("_test"));
    let mut db = <Db as sqlx::Connection>::connect(&url).await.unwrap();
    // Session-local tables shadow the global limits. The HTTP suite uses the real
    // foreign keys and exercises approval, expiry, stop and quota reduction.
    query("CREATE TEMPORARY TABLE capacity_pools (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,pool_key VARCHAR(255) UNIQUE,
        ceiling INT NOT NULL,occupied INT NOT NULL DEFAULT 0,frozen TINYINT DEFAULT 0,deleted TINYINT DEFAULT 0)")
        .execute(&mut db)
        .await
        .unwrap();
    query(
        "CREATE TEMPORARY TABLE capacity_reservations (
        workspace_id BIGINT,attempt_id BIGINT,pool_id BIGINT,state VARCHAR(16),
        UNIQUE(attempt_id,pool_id))",
    )
    .execute(&mut db)
    .await
    .unwrap();
    let d = Device {
        engine: ENGINE.into(),
        pk: 1,
        w: 42,
        did: id(),
        epoch: 1,
        quota: 2,
    };
    let candidates = [
        Some("busy".to_owned()),
        Some("busy".to_owned()),
        Some("free".to_owned()),
        None,
    ];
    query("INSERT INTO capacity_pools(pool_key,ceiling,occupied) VALUES('4:busy',1,1)")
        .execute(&mut db)
        .await
        .unwrap();
    let mut tx = sqlx::Connection::begin(&mut db).await.unwrap();
    let (index, pools) = select_capacity(&mut tx, &d, &candidates)
        .await
        .unwrap()
        .unwrap();
    assert_eq!((index, pools.len()), (2, 5));
    hold_capacity(&mut tx, d.w, 10, &pools).await.unwrap();
    let (index, pools) = select_capacity(&mut tx, &d, &candidates)
        .await
        .unwrap()
        .unwrap();
    assert_eq!((index, pools.len()), (3, 4));
    hold_capacity(&mut tx, d.w, 11, &pools).await.unwrap();
    assert!(
        select_capacity(&mut tx, &d, &candidates)
            .await
            .unwrap()
            .is_none()
    );
    let counts: (i64, i64) =
        sqlx::query_as("SELECT COUNT(*), CAST(SUM(occupied) AS SIGNED) FROM capacity_pools")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(counts, (6, 10));
    release(&mut tx, 10).await.unwrap();
    assert!(release(&mut tx, 10).await.is_err());
    query("UPDATE capacity_pools SET frozen=1 WHERE pool_key='4:free'")
        .execute(&mut *tx)
        .await
        .unwrap();
    assert!(
        select_capacity(&mut tx, &d, &candidates[..3])
            .await
            .unwrap()
            .is_none()
    );
    release(&mut tx, 11).await.unwrap();
    for name in [
        "0:browser".into(),
        "1:42".into(),
        format!("2:{}", d.did),
        "3:42:default".into(),
    ] {
        query("UPDATE capacity_pools SET frozen=(pool_key=?)")
            .bind(&name)
            .execute(&mut *tx)
            .await
            .unwrap();
        assert!(
            select_capacity(&mut tx, &d, &candidates)
                .await
                .unwrap()
                .is_none()
        );
    }
    assert_eq!(
        query_scalar::<_, i64>("SELECT COUNT(*) FROM capacity_reservations WHERE state='RELEASED'")
            .fetch_one(&mut *tx)
            .await
            .unwrap(),
        9
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn rotated_credentials_use_database_time_and_expire_with_their_pending_exchange() {
    let url = std::env::var("VERIQ_TEST_DATABASE_URL").unwrap();
    assert!(url.ends_with("_test"));
    let pool = MySqlPool::connect(&url).await.unwrap();
    let app = App {
        signing: None,
        pools: None,
        exporter: None,
        oauth: None,
        pool: pool.clone(),
        store: storage::Store::Local(PathBuf::new()),
        origin: String::new(),
        hashers: Arc::new(tokio::sync::Semaphore::new(1)),
    };
    let mut tx = pool.begin().await.unwrap();
    let w = query("INSERT INTO workspaces(public_id,name) VALUES(?,'credential deadlines')")
        .bind(id())
        .execute(&mut *tx)
        .await
        .unwrap()
        .last_insert_id() as i64;
    let (key, next) = (secret(), secret());
    let pk=query("INSERT INTO runtimes(workspace_id,public_id,name,token_hash,engine,enrolled) VALUES(?,?,'fixture',?,?,1)")
        .bind(w).bind(id()).bind(digest(&key)).bind(ENGINE).execute(&mut *tx).await.unwrap().last_insert_id() as i64;
    query("INSERT INTO runtime_credentials(workspace_id,runtime_id,current_version,rotation_revision,pending_hash,issued_at) VALUES (?,?,2,2,?,UTC_TIMESTAMP(6)-INTERVAL 60 DAY)")
        .bind(w).bind(pk).bind(digest(&next)).execute(&mut *tx).await.unwrap();
    let device = presence(&app, &mut tx, &key).await.unwrap();
    let result = credentials::presence(&mut tx, &device).await.unwrap();
    let bytes = axum::body::to_bytes(result.into_body(), 4096)
        .await
        .unwrap();
    let state: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(state["rotationDue"], true);
    assert_eq!(state["credentialVersion"], "2");
    query("UPDATE runtime_credentials SET issued_at=UTC_TIMESTAMP(6)-INTERVAL 90 DAY WHERE runtime_id=?")
        .bind(pk).execute(&mut *tx).await.unwrap();
    for token in [key, next] {
        assert!(matches!(
            presence(&app, &mut tx, &token).await,
            Err(Fault(401, _))
        ));
    }
    tx.rollback().await.unwrap();
}
