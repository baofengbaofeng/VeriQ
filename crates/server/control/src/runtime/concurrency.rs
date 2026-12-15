use super::*;

async fn presence(app: &App, db: &mut Db, token: &str) -> Result<Device> {
    let mut headers = HeaderMap::new();
    headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
    headers.insert("x-veriq-instance", id().parse().unwrap());
    resolve_device(
        db,
        &Request {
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
