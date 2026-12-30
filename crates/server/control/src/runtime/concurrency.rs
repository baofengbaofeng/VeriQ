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
        shutdown: shutdown::Shutdown::default(),
        inbox_signals: Default::default(),
        exporter: None,
        settings: Default::default(),
        pool: pool.clone(),
        store: storage::Store::Local(PathBuf::new()),
        origin: String::new(),
        hashers: Arc::new(tokio::sync::Semaphore::new(1)),
    };
    let mut seed = pool.begin().await.unwrap();
    let w = query("INSERT INTO veriq_workspaces(public_id,name) VALUES(?,'independent sessions')")
        .bind(id())
        .execute(&mut *seed)
        .await
        .unwrap()
        .last_insert_id() as i64;
    let keys = [secret(), secret()];
    for key in &keys {
        query("INSERT INTO veriq_runtimes(workspace_id,public_id,name,token_hash,engine,enrolled) VALUES(?,?,\
                'fixture',?,?,1)").bind(w).bind(id()).bind(digest(key)).bind(ENGINE).execute(&mut *seed).await.unwrap();
    }
    seed.commit().await.unwrap();
    let mut first = pool.begin().await.unwrap();
    let mut second = pool.begin().await.unwrap();
    let device = presence(&app, &mut first, &keys[0]).await.unwrap();
    // NOWAIT tests the actual conflicting lock, independent of server load.
    for (statement, pk) in [
        (
            "SELECT id FROM veriq_workspaces WHERE id=? FOR UPDATE NOWAIT",
            w,
        ),
        (
            "SELECT id FROM veriq_runtimes WHERE id=? FOR UPDATE NOWAIT",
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
    query("DELETE FROM veriq_runtimes WHERE workspace_id=?")
        .bind(w)
        .execute(&mut *cleanup)
        .await
        .unwrap();
    query("DELETE FROM veriq_workspaces WHERE id=?")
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
    query("CREATE TEMPORARY TABLE veriq_capacity_pools (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,pool_key VARCHAR(255) UNIQUE,
        ceiling INT NOT NULL,occupied INT NOT NULL DEFAULT 0,frozen TINYINT DEFAULT 0,deleted TINYINT DEFAULT 0)")
        .execute(&mut db)
        .await
        .unwrap();
    query(
        "CREATE TEMPORARY TABLE veriq_capacity_reservations (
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
    query("INSERT INTO veriq_capacity_pools(pool_key,ceiling,occupied) VALUES('4:busy',1,1)")
        .execute(&mut db)
        .await
        .unwrap();
    let mut tx = sqlx::Connection::begin(&mut db).await.unwrap();
    let Capacity::Available(index, pools) =
        select_capacity(&mut tx, &d, &candidates).await.unwrap()
    else {
        panic!("an unrestricted job remains available");
    };
    assert_eq!((index, pools.len()), (2, 5));
    hold_capacity(&mut tx, d.w, 10, &pools).await.unwrap();
    let Capacity::Available(index, pools) =
        select_capacity(&mut tx, &d, &candidates).await.unwrap()
    else {
        panic!("an unrestricted job remains available");
    };
    assert_eq!((index, pools.len()), (3, 4));
    hold_capacity(&mut tx, d.w, 11, &pools).await.unwrap();
    assert!(matches!(
        select_capacity(&mut tx, &d, &candidates).await.unwrap(),
        Capacity::CommonLimit
    ));
    let counts: (i64, i64) =
        sqlx::query_as("SELECT COUNT(*), CAST(SUM(occupied) AS SIGNED) FROM veriq_capacity_pools")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(counts, (6, 10));
    release(&mut tx, 10).await.unwrap();
    assert!(release(&mut tx, 10).await.is_err());
    query("UPDATE veriq_capacity_pools SET frozen=1 WHERE pool_key='4:free'")
        .execute(&mut *tx)
        .await
        .unwrap();
    assert!(matches!(
        select_capacity(&mut tx, &d, &candidates[..3])
            .await
            .unwrap(),
        Capacity::PageBlocked
    ));
    release(&mut tx, 11).await.unwrap();
    for name in [
        "0:browser".into(),
        "1:42".into(),
        format!("2:{}", d.did),
        "3:42:default".into(),
    ] {
        query("UPDATE veriq_capacity_pools SET frozen=(pool_key=?)")
            .bind(&name)
            .execute(&mut *tx)
            .await
            .unwrap();
        assert!(matches!(
            select_capacity(&mut tx, &d, &candidates).await.unwrap(),
            Capacity::CommonLimit
        ));
    }
    assert_eq!(
        query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM veriq_capacity_reservations WHERE state='RELEASED'"
        )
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
        shutdown: shutdown::Shutdown::default(),
        inbox_signals: Default::default(),
        exporter: None,
        settings: Default::default(),
        pool: pool.clone(),
        store: storage::Store::Local(PathBuf::new()),
        origin: String::new(),
        hashers: Arc::new(tokio::sync::Semaphore::new(1)),
    };
    let mut tx = pool.begin().await.unwrap();
    let w = query("INSERT INTO veriq_workspaces(public_id,name) VALUES(?,'credential deadlines')")
        .bind(id())
        .execute(&mut *tx)
        .await
        .unwrap()
        .last_insert_id() as i64;
    let (key, next) = (secret(), secret());
    let pk=query("INSERT INTO veriq_runtimes(workspace_id,public_id,name,token_hash,engine,enrolled) VALUES(?,?,\
            'fixture',?,?,1)")
        .bind(w).bind(id()).bind(digest(&key)).bind(ENGINE).execute(&mut *tx).await.unwrap().last_insert_id() as i64;
    query("INSERT INTO veriq_runtime_credentials(workspace_id,runtime_id,current_version,rotation_revision,\
            pending_hash,issued_at) VALUES (?,?,2,2,?,UTC_TIMESTAMP(6)-INTERVAL 60 DAY)")
        .bind(w).bind(pk).bind(digest(&next)).execute(&mut *tx).await.unwrap();
    let device = presence(&app, &mut tx, &key).await.unwrap();
    let result = credentials::presence(&mut tx, &device, b"{}")
        .await
        .unwrap();
    let bytes = axum::body::to_bytes(result.into_body(), 4096)
        .await
        .unwrap();
    let state: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(state["rotationDue"], true);
    assert_eq!(state["credentialVersion"], "2");
    query("UPDATE veriq_runtime_credentials SET issued_at=UTC_TIMESTAMP(6)-INTERVAL 90 DAY WHERE runtime_id=?")
        .bind(pk).execute(&mut *tx).await.unwrap();
    for token in [key, next] {
        assert!(matches!(
            presence(&app, &mut tx, &token).await,
            Err(Fault(401, _))
        ));
    }
    tx.rollback().await.unwrap();
}

async fn poll_claim(app: &App, db: &mut Db, d: &Device, key: &str) -> Result<Option<Value>> {
    let body = serde_json::to_vec(&json!({
        "requestId": key, "runtimeId": d.did, "sessionEpoch": d.epoch.to_string(), "availableSlots": 1,
        "capabilities": {"os":"linux","arch":"x86_64","engineId":ENGINE,"headless":true,"isolation":"L2"}
    })).unwrap();
    let request = Request {
        employee: None,
        app,
        rid: "claim test",
        headers: &HeaderMap::new(),
        body: &body,
        query: "",
        method: "POST",
    };
    let result = claim(db, &request, d).await?;
    if result.status() == StatusCode::NO_CONTENT {
        return Ok(None);
    }
    assert_eq!(result.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(result.into_body(), 4096)
        .await
        .unwrap();
    Ok(Some(serde_json::from_slice(&bytes).unwrap()))
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn claims_pass_two_busy_pages_then_wrap_without_replaying_progress() -> Result<()> {
    let url = std::env::var("VERIQ_TEST_DATABASE_URL").unwrap();
    assert!(url.ends_with("_test"));
    let pool = MySqlPool::connect(&url).await?;
    let app = App {
        signing: None,
        pools: None,
        shutdown: shutdown::Shutdown::default(),
        inbox_signals: Default::default(),
        exporter: None,
        settings: Default::default(),
        pool: pool.clone(),
        store: storage::Store::Local(PathBuf::new()),
        origin: String::new(),
        hashers: Arc::new(tokio::sync::Semaphore::new(1)),
    };
    let mut seed = pool.begin().await?;
    let w = query("INSERT INTO veriq_workspaces(public_id,name) VALUES(UUID(),'claim progress')")
        .execute(&mut *seed)
        .await?
        .last_insert_id() as i64;
    let owner = query(
        "INSERT INTO veriq_accounts(public_id,email,password_hash) VALUES(UUID(),UUID(),'unused')",
    )
    .execute(&mut *seed)
    .await?
    .last_insert_id() as i64;
    query("INSERT INTO veriq_memberships(workspace_id,account_id,role) VALUES(?,?,'OWNER')")
        .bind(w)
        .bind(owner)
        .execute(&mut *seed)
        .await?;
    let token = secret();
    let runtime = query(
        "INSERT INTO veriq_runtimes(workspace_id,public_id,name,token_hash,engine,enrolled,quota)
        VALUES(?,UUID(),'claim progress',?,?,1,2)",
    )
    .bind(w)
    .bind(digest(&token))
    .bind(ENGINE)
    .execute(&mut *seed)
    .await?
    .last_insert_id() as i64;
    query("INSERT INTO veriq_device_permissions(workspace_id,runtime_id,owner_id,member_ids) VALUES(?,?,?,\
            JSON_ARRAY())")
        .bind(w).bind(runtime).bind(owner).execute(&mut *seed).await?;
    let busy = id();
    let busy_pool = format!("4:{busy}");
    query("INSERT INTO veriq_capacity_pools(pool_key,ceiling,occupied) VALUES(?,1,1)")
        .bind(&busy_pool)
        .execute(&mut *seed)
        .await?;
    // The first 200 jobs require one saturated resource. Only job 201
    // can run, and only this device is enrolled in the workspace.
    for (resource, count) in [(Some(&busy), 200), (None, 1)] {
        let compilation = query(
            "INSERT INTO veriq_compilations(
            workspace_id,public_id,title,source,dependencies,timeout_ms,state,engine,created_by)
            VALUES(?,UUID(),'fixture','test',JSON_ARRAY(),60000,'PASSED',?,?)",
        )
        .bind(w)
        .bind(ENGINE)
        .bind(owner)
        .execute(&mut *seed)
        .await?
        .last_insert_id();
        let publication = query(
            "INSERT INTO veriq_publications(workspace_id,public_id,compilation_id,revision,title,
            script,digest,inventory,frozen,resource_key,timeout_ms,engine,created_by)
            VALUES(?,UUID(),?,1,'fixture','test',?,JSON_OBJECT(),JSON_ARRAY(),?,60000,?,?)",
        )
        .bind(w)
        .bind(compilation)
        .bind(digest("test"))
        .bind(resource)
        .bind(ENGINE)
        .bind(owner)
        .execute(&mut *seed)
        .await?
        .last_insert_id();
        let run = query(
            "INSERT INTO veriq_runs(workspace_id,public_id,request_key,digest,publication_id,created_by)
            VALUES(?,UUID(),UUID(),?,?,?)",
        )
        .bind(w)
        .bind(digest("run"))
        .bind(publication)
        .bind(owner)
        .execute(&mut *seed)
        .await?
        .last_insert_id();
        let mut jobs = sqlx::QueryBuilder::<sqlx::MySql>::new(
            "INSERT INTO veriq_jobs(workspace_id,public_id,run_id,publication_id,matrix_index,payload,state,\
                    created_by) ",
        );
        jobs.push_values(0..count, |mut row, index| {
            row.push_bind(w)
                .push_bind(id())
                .push_bind(run)
                .push_bind(publication)
                .push_bind(index)
                .push("JSON_OBJECT()")
                .push("'QUEUED'")
                .push_bind(owner);
        });
        jobs.build().execute(&mut *seed).await?;
    }
    let ids: Vec<(i64, String)> =
        sqlx::query_as("SELECT id,public_id FROM veriq_jobs WHERE workspace_id=? ORDER BY id")
            .bind(w)
            .fetch_all(&mut *seed)
            .await?;
    seed.commit().await?;

    let mut first = pool.begin().await?;
    let device = presence(&app, &mut first, &token).await?;
    let empty = id();
    assert!(
        poll_claim(&app, &mut first, &device, &empty)
            .await?
            .is_none()
    );
    // A second session can lock the very next page during this poll.
    let mut other = pool.begin().await?;
    query("SELECT id FROM veriq_jobs WHERE id=? FOR UPDATE NOWAIT")
        .bind(ids[100].0)
        .fetch_one(&mut *other)
        .await?;
    other.rollback().await?;
    first.commit().await?;

    // Replaying a committed 204 and rolling back a new poll must leave the
    // next fresh request at the same position after the first hundred jobs.
    let mut aborted = pool.begin().await?;
    assert!(
        poll_claim(&app, &mut aborted, &device, &empty)
            .await?
            .is_none()
    );
    assert!(
        poll_claim(&app, &mut aborted, &device, &id())
            .await?
            .is_none()
    );
    // A different capability still starts at the head. A transaction
    // owning the only free job must prevent any grant on this pass.
    assert!(next_job(&mut aborted, &device, 1, false).await?.is_none());
    let mut contender = pool.begin().await?;
    query("SELECT id FROM veriq_jobs WHERE id=? FOR UPDATE NOWAIT")
        .bind(ids[200].0)
        .fetch_one(&mut *contender)
        .await?;
    query("SET innodb_lock_wait_timeout=1")
        .execute(&mut *aborted)
        .await?;
    assert!(
        poll_claim(&app, &mut aborted, &device, &id())
            .await?
            .is_none()
    );
    contender.rollback().await?;
    aborted.rollback().await?;
    let mut tx = pool.begin().await?;
    assert!(poll_claim(&app, &mut tx, &device, &id()).await?.is_none());
    let position: (i64, i64) =
        sqlx::query_as("SELECT after_job,through_job FROM veriq_claim_progress WHERE runtime_id=?")
            .bind(runtime)
            .fetch_one(&mut *tx)
            .await?;
    assert_eq!(position, (ids[199].0, ids[200].0));

    // New arrivals cannot extend the current pass. Its first free job
    // should win once, then a freed earlier job gets the next turn.
    query("INSERT INTO veriq_jobs(workspace_id,public_id,run_id,publication_id,matrix_index,payload,state,created_by)
        SELECT workspace_id,UUID(),run_id,publication_id,1,payload,'QUEUED',created_by FROM veriq_jobs WHERE id=?")
        .bind(ids[200].0).execute(&mut *tx).await?;
    let winning = id();
    let free = poll_claim(&app, &mut tx, &device, &winning).await?.unwrap();
    assert_eq!(free["jobId"], ids[200].1);
    let replay = poll_claim(&app, &mut tx, &device, &winning).await?.unwrap();
    assert_eq!(free["attemptId"], replay["attemptId"]);
    assert_ne!(free["leaseToken"], replay["leaseToken"]);
    query("UPDATE veriq_capacity_pools SET occupied=0 WHERE pool_key=?")
        .bind(&busy_pool)
        .execute(&mut *tx)
        .await?;
    let old = poll_claim(&app, &mut tx, &device, &id()).await?.unwrap();
    assert_eq!(old["jobId"], ids[0].1);
    assert!(poll_claim(&app, &mut tx, &device, &id()).await?.is_none());
    let counts: (i64,i64) = sqlx::query_as(
        "SELECT COUNT(DISTINCT attempt_id),COUNT(*) FROM veriq_capacity_reservations WHERE workspace_id=? AND \
                state='HELD'",
    ).bind(w).fetch_one(&mut *tx).await?;
    assert_eq!(counts, (2, 9));
    tx.rollback().await?;

    let mut cleanup = pool.begin().await?;
    for table in [
        "veriq_claim_receipts",
        "veriq_claim_progress",
        "veriq_device_permissions",
        "veriq_runtimes",
        "veriq_jobs",
        "veriq_runs",
        "veriq_publications",
        "veriq_compilations",
        "veriq_memberships",
    ] {
        query(&format!("DELETE FROM {table} WHERE workspace_id=?"))
            .bind(w)
            .execute(&mut *cleanup)
            .await?;
    }
    query("DELETE FROM veriq_capacity_pools WHERE pool_key IN (?,?,?,?)")
        .bind(busy_pool)
        .bind(format!("1:{w}"))
        .bind(format!("2:{}", device.did))
        .bind(format!("3:{w}:default"))
        .execute(&mut *cleanup)
        .await?;
    query("DELETE FROM veriq_accounts WHERE id=?")
        .bind(owner)
        .execute(&mut *cleanup)
        .await?;
    query("DELETE FROM veriq_workspaces WHERE id=?")
        .bind(w)
        .execute(&mut *cleanup)
        .await?;
    cleanup.commit().await?;
    Ok(())
}

fn fixture_app(pool: MySqlPool) -> App {
    App {
        signing: None,
        pools: None,
        shutdown: shutdown::Shutdown::default(),
        inbox_signals: Default::default(),
        exporter: None,
        settings: Default::default(),
        pool,
        store: storage::Store::Local(PathBuf::new()),
        origin: String::new(),
        hashers: Arc::new(tokio::sync::Semaphore::new(1)),
    }
}

#[tokio::test]
#[ignore = "requires an isolated disposable migrated database"]
async fn expired_lease_cannot_append_after_lock_wait() -> anyhow::Result<()> {
    let f = crate::run_query::fixture::Fixture::open().await?;
    let app = fixture_app(f.pool.clone());
    let mut a = f.pool.begin().await?;
    let (_, job, aid) = f.failed(&mut a).await?;
    query("UPDATE veriq_jobs SET state='CLAIMED' WHERE id=?")
        .bind(job)
        .execute(&mut *a)
        .await?;
    let token = secret();
    query(
        "UPDATE veriq_attempts SET phase='RUNNING',capacity='HELD',outcome=NULL,closed_at=NULL,
        lease_hash=?,expires_at=UTC_TIMESTAMP(6)+INTERVAL 1 MINUTE WHERE public_id=?",
    )
    .bind(digest(&token))
    .bind(&aid)
    .execute(&mut *a)
    .await?;
    a.commit().await?;
    let mut b = f.pool.begin().await?;
    query("SET innodb_lock_wait_timeout=3")
        .execute(&mut *b)
        .await?;
    let headers = HeaderMap::new();
    let device = Device {
        w: f.w,
        pk: f.device,
        epoch: 1,
        engine: "test".into(),
        did: id(),
        quota: 1,
    };
    let body = serde_json::to_vec(
        &json!({"sessionEpoch":"1","fencingToken":"1","leaseToken":token,
        "sequence":1,"event":{"seq":1,"type":"READY"}}),
    )?;
    let r = Request {
        app: &app,
        headers: &headers,
        body: &body,
        employee: None,
        method: "POST",
        query: "",
        rid: "lease-boundary",
    };
    let mut a = f.pool.begin().await?;
    query("UPDATE veriq_attempts SET expires_at=UTC_TIMESTAMP(6)+INTERVAL 600000 MICROSECOND WHERE public_id=?")
        .bind(&aid).execute(&mut *a).await?;
    let deadline =
        query_scalar::<_, PlainDateTime>("SELECT expires_at FROM veriq_attempts WHERE public_id=?")
            .bind(&aid)
            .fetch_one(&mut *a)
            .await?;
    let release = async {
        while query_scalar::<_, PlainDateTime>("SELECT UTC_TIMESTAMP(6)")
            .fetch_one(&mut *a)
            .await?
            < deadline
        {
            tokio::task::yield_now().await;
        }
        a.commit().await
    };
    let (unlocked, result) = tokio::join!(release, lifecycle(&mut b, &r, &device, &aid, "events"));
    unlocked?;
    let elapsed: i64 = query_scalar(
        "SELECT TIMESTAMPDIFF(MICROSECOND,expires_at,UTC_TIMESTAMP(6))
        FROM veriq_attempts WHERE public_id=?",
    )
    .bind(&aid)
    .fetch_one(&mut *b)
    .await?;
    assert!(elapsed >= 0);
    if result.is_ok() {
        b.commit().await?;
    } else {
        b.rollback().await?;
    }
    let seq: i64 = query_scalar("SELECT sequence_no FROM veriq_attempts WHERE public_id=?")
        .bind(&aid)
        .fetch_one(&f.pool)
        .await?;
    let count: i64 = query_scalar(
        "SELECT COUNT(*) FROM veriq_execution_events e JOIN veriq_attempts a
            ON a.id=e.attempt_id WHERE a.public_id=?",
    )
    .bind(&aid)
    .fetch_one(&f.pool)
    .await?;
    assert!(matches!(result, Err(Fault(409, _))));
    assert_eq!((seq, count), (0, 0));
    Ok(())
}

#[tokio::test]
#[ignore = "requires isolated database with no other pollers"]
async fn blocked_grant_read_defers_task_but_archival_revokes_it() -> anyhow::Result<()> {
    let f = crate::run_query::fixture::Fixture::open().await?;
    let mut app = fixture_app(f.pool.clone());
    // Use a short per-session wait in the task pool, keeping the lock holder on a separate connection.
    app.pool = MySqlPoolOptions::new()
        .max_connections(1)
        .after_connect(|db, _| {
            Box::pin(async move {
                query("SET innodb_lock_wait_timeout=1").execute(db).await?;
                Ok(())
            })
        })
        .connect(&std::env::var("VERIQ_TEST_DATABASE_URL")?)
        .await?;
    let mut tx = f.pool.begin().await?;
    let (run, _, _) = f.failed(&mut tx).await?;
    let cid = query(
        "INSERT INTO veriq_conversations(workspace_id,public_id,title,created_by,updated_by)
        VALUES(?,UUID(),'test',?,?)",
    )
    .bind(f.w)
    .bind(f.uid)
    .bind(f.uid)
    .execute(&mut *tx)
    .await?
    .last_insert_id();
    let tid = query(
        "INSERT INTO veriq_assistant_tasks(workspace_id,public_id,conversation_id,request_key,
        run_id,analysis_requested,mode,state,next_at,created_by,updated_by)
        VALUES(?,UUID(),?,UUID(),?,0,'MANUAL','QUEUED','2000-01-01',?,?)",
    )
    .bind(f.w)
    .bind(cid)
    .bind(run)
    .bind(f.uid)
    .bind(f.uid)
    .execute(&mut *tx)
    .await?
    .last_insert_id();
    tx.commit().await?;
    let mut a = f.pool.begin().await?;
    query("SELECT id FROM veriq_conversations WHERE id=? FOR UPDATE")
        .bind(cid)
        .fetch_one(&mut *a)
        .await?;
    let status = providers::assistant::tasks::poll(&app).await;
    a.rollback().await?;
    let read = || {
        sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT state,error_code FROM veriq_assistant_tasks WHERE id=?",
        )
        .bind(tid)
        .fetch_one(&f.pool)
    };
    assert!(matches!(status, Err(Fault(503, _))));
    assert_eq!(read().await?, ("QUEUED".into(), None));
    let count: u8 =
        query_scalar("SELECT eligibility_failures FROM veriq_assistant_tasks WHERE id=?")
            .bind(tid)
            .fetch_one(&f.pool)
            .await?;
    assert_eq!(count, 1);
    // Advance just this task to its next eligible poll, independently of the wall clock.
    query("UPDATE veriq_assistant_tasks SET next_at='2000-01-01' WHERE id=?")
        .bind(tid)
        .execute(&f.pool)
        .await?;
    providers::assistant::tasks::poll(&app).await.unwrap();
    assert_eq!(read().await?, ("COMPLETED".into(), None));
    query("UPDATE veriq_conversations SET archived=1 WHERE id=?")
        .bind(cid)
        .execute(&f.pool)
        .await?;
    query("UPDATE veriq_assistant_tasks SET state='QUEUED',next_at='2000-01-01' WHERE id=?")
        .bind(tid)
        .execute(&f.pool)
        .await?;
    providers::assistant::tasks::poll(&app).await.unwrap();
    assert_eq!(read().await?, ("FAILED".into(), Some("FORBIDDEN".into())));
    // At the retry limit even an archived conversation cannot be classified without a successful read.
    query(
        "UPDATE veriq_assistant_tasks SET eligibility_failures=5,state='QUEUED',error_code=NULL,
        next_at='2000-01-01' WHERE id=?",
    )
    .bind(tid)
    .execute(&f.pool)
    .await?;
    let mut hold = f.pool.begin().await?;
    query("SELECT id FROM veriq_conversations WHERE id=? FOR UPDATE")
        .bind(cid)
        .fetch_one(&mut *hold)
        .await?;
    let status = providers::assistant::tasks::poll(&app).await;
    hold.rollback().await?;
    assert!(matches!(status, Err(Fault(503, _))));
    assert_eq!(read().await?, ("FAILED".into(), Some("UNAVAILABLE".into())));
    Ok(())
}
