use super::*;

// Fix the server clock to distinguish equality from even one microsecond.
// A connection-local table cannot touch an existing generation ledger.
#[tokio::test]
#[ignore = "requires a disposable VERIQ_TEST_DATABASE_URL"]
async fn generation_deadline_and_cancellation_keep_billing_consistent() {
    let pool = MySqlPool::connect(&std::env::var("VERIQ_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let mut tx = pool.begin().await.unwrap();
    query("SET timestamp=1800000000")
        .execute(&mut *tx)
        .await
        .unwrap();
    query(
        "CREATE TEMPORARY TABLE workspace_generations(
        id BIGINT PRIMARY KEY,workspace_id BIGINT,public_id VARCHAR(45),created_by BIGINT,
        state VARCHAR(16),deadline DATETIME(6),result JSON,cost_micros BIGINT,
        input_tokens BIGINT,output_tokens BIGINT)",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    for delta in [-1, 0, 1] {
        for cleanup_first in [false, true] {
            query(
                "INSERT INTO workspace_generations VALUES
              (1,1,'gid',2,'RUNNING',UTC_TIMESTAMP(6)+INTERVAL ? MICROSECOND,NULL,NULL,NULL,NULL)",
            )
            .bind(delta)
            .execute(&mut *tx)
            .await
            .unwrap();
            if cleanup_first {
                expire_locked(&mut tx, 1).await.unwrap();
            }
            let won = settle(
                &mut tx,
                1,
                "gid",
                2,
                "SUCCEEDED",
                json!({"output":"answer"}),
                Some((3, 4, 5)),
            )
            .await
            .unwrap();
            assert_eq!(won, delta > 0);
            expire_locked(&mut tx, 1).await.unwrap();
            let (state, result, cost): (String, Value, Option<i64>) =
                sqlx::query_as("SELECT state,result,cost_micros FROM workspace_generations")
                    .fetch_one(&mut *tx)
                    .await
                    .unwrap();
            if delta > 0 {
                assert_eq!(state, "SUCCEEDED");
                assert_eq!(cost, Some(5));
                assert_eq!(result["output"], "answer");
            } else {
                assert_eq!(state, "FAILED");
                assert_eq!(result, json!({"errorCode":"AI_GENERATION_EXPIRED"}));
                assert!(cost.is_none());
            }
            query("DELETE FROM workspace_generations")
                .execute(&mut *tx)
                .await
                .unwrap();
        }
    }
    query(
        "INSERT INTO workspace_generations VALUES
         (1,1,'gid',2,'CANCELLED',UTC_TIMESTAMP(6),NULL,NULL,NULL,NULL)",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    for cost in [5, 9] {
        assert!(
            !settle(
                &mut tx,
                1,
                "gid",
                2,
                "SUCCEEDED",
                json!({"output":"answer"}),
                Some((3, 4, cost))
            )
            .await
            .unwrap()
        );
    }
    let actual: (String, Option<Value>, Option<i64>) =
        sqlx::query_as("SELECT state,result,cost_micros FROM workspace_generations")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(actual, ("CANCELLED".to_owned(), None, Some(5)));
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn a_committed_cancel_suppresses_concurrent_settlement_and_only_cost_replaces_hold()
-> anyhow::Result<()> {
    let f = crate::run_query::fixture::Fixture::open().await?;
    let (w, u) = (f.w, f.uid);
    let provider = query(
        "INSERT INTO workspace_providers(workspace_id,public_id,revision,enabled,settings,sealed_key,created_by,updated_by)
        VALUES(?,UUID(),1,1,JSON_OBJECT(),'fixture',?,?)"
    ).bind(w).bind(u).bind(u).execute(&f.pool).await?.last_insert_id() as i64;
    let cancelled = id();
    let expired = id();
    for (gid, seconds) in [(&cancelled, 90), (&expired, -1)] {
        query(
            "INSERT INTO workspace_generations(workspace_id,public_id,provider_id,provider_revision,request_key,request_hash,
            purpose,state,budget_month,reserved_micros,deadline,pricing,context_json,created_by,updated_by)
            VALUES(?,?,?,1,UUID(),UNHEX(SHA2(UUID(),256)),'CONNECTION_TEST','RUNNING',
            DATE_FORMAT(UTC_TIMESTAMP(6),'%Y-%m'),100,UTC_TIMESTAMP(6)+INTERVAL ? SECOND,JSON_OBJECT(),JSON_OBJECT(),?,?)"
        ).bind(w).bind(gid).bind(provider).bind(seconds).bind(u).bind(u).execute(&f.pool).await?;
    }
    let mut cancel = f.pool.begin().await?;
    query("UPDATE workspace_generations SET state='CANCELLED' WHERE public_id=?")
        .bind(&cancelled)
        .execute(&mut *cancel)
        .await?;
    let retry = || async {
        let mut tx = f.pool.begin().await.unwrap();
        let won = settle(
            &mut tx,
            w,
            &cancelled,
            u,
            "SUCCEEDED",
            json!({"output":"secret"}),
            Some((1, 2, 5)),
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        assert!(!won);
    };
    let ((), (), commit) = tokio::join!(retry(), retry(), cancel.commit());
    commit?;
    let mut tx = f.pool.begin().await?;
    expire(&mut tx, w, provider).await.unwrap();
    assert!(
        !settle(
            &mut tx,
            w,
            &expired,
            u,
            "SUCCEEDED",
            json!({"output":"secret"}),
            Some((1, 2, 9))
        )
        .await
        .unwrap()
    );
    let usage = budget(&mut tx, w, provider).await.unwrap();
    assert_eq!((usage.used, usage.held), (5, 100));
    let (state, result): (String, Option<Value>) =
        sqlx::query_as("SELECT state,result FROM workspace_generations WHERE public_id=?")
            .bind(&cancelled)
            .fetch_one(&mut *tx)
            .await?;
    assert_eq!((state, result), ("CANCELLED".to_owned(), None));
    tx.commit().await?;
    Ok(())
}
