use serde_json::json;
use sqlx::{MySqlPool, query, query_scalar};
use uuid::Uuid;
use veriq_plans::{dispatch, tick};

#[tokio::test]
#[ignore = "requires a migrated isolated veriq_plans_test database"]
async fn ownership_races_revision_and_dependencies() -> anyhow::Result<()> {
    let url = std::env::var("VERIQ_TEST_DATABASE_URL")?;
    anyhow::ensure!(url.ends_with("/veriq_plans_test"));
    let pool = MySqlPool::connect(&url).await?;
    let db: String = query_scalar("SELECT DATABASE()").fetch_one(&pool).await?;
    anyhow::ensure!(db == "veriq_plans_test");
    let mut tx = pool.begin().await?;
    let uid = query(
        "INSERT INTO veriq_accounts(public_id,email,password_hash) VALUES(UUID(),CONCAT(UUID(),\
            '@example.test'),'test')",
    )
    .execute(&mut *tx)
    .await?
    .last_insert_id() as i64;
    let w = query("INSERT INTO veriq_workspaces(public_id,name) VALUES(UUID(),'isolated')")
        .execute(&mut *tx)
        .await?
        .last_insert_id() as i64;
    query("INSERT INTO veriq_memberships(workspace_id,account_id,role) VALUES(?,?,'EDITOR')")
        .bind(w)
        .bind(uid)
        .execute(&mut *tx)
        .await?;
    let compile=query("INSERT INTO veriq_compilations(public_id,workspace_id,title,source,dependencies,\
            timeout_ms,state,engine,created_by) VALUES(UUID(),?,'case','source',JSON_ARRAY(),30000,'PUBLISHED',\
            'test',?)")
        .bind(w).bind(uid).execute(&mut *tx).await?.last_insert_id();
    let publication = Uuid::new_v4();
    query("INSERT INTO veriq_publications(public_id,workspace_id,compilation_id,revision,title,script,digest,\
            inventory,frozen,timeout_ms,engine,created_by) VALUES(?,?,?,1,'case','script',UNHEX(SHA2('script',\
            256)),JSON_OBJECT(),JSON_OBJECT(),30000,'test',?)")
        .bind(publication.to_string()).bind(w).bind(compile).bind(uid).execute(&mut *tx).await?;
    let definition = json!({
        "name": "nightly",
        "at": "02:30",
        "timeZone": "America/New_York",
        "fold": "SECOND",
        "missed": "CATCH_UP",
        "publicationId":publication,"sequential":true,"matrix":[{"x":1},{"x":2},{"x":3}]});
    for (key, value) in [
        ("at", json!("26:00")),
        ("timeZone", json!("unknown")),
        ("matrix", json!([])),
        ("extra", json!(true)),
    ] {
        let mut invalid = definition.clone();
        invalid[key] = value;
        assert_eq!(
            dispatch(&mut tx, w, uid, "create", invalid)
                .await
                .unwrap_err()
                .status,
            422
        );
    }
    assert_eq!(
        dispatch(&mut tx, w, 0, "create", definition.clone())
            .await
            .unwrap_err()
            .status,
        403
    );
    let plan = dispatch(&mut tx, w, uid, "create", definition.clone()).await?;
    let paired: i64 = query_scalar(
        "SELECT COUNT(*) FROM veriq_audit_events e JOIN veriq_outbox o ON e.id=o.event_id AND \
                e.workspace_id=o.workspace_id
        WHERE e.workspace_id=? AND e.operation='plan.create' AND e.target=? AND e.request_key=e.target
        AND o.topic='workspace' AND o.state='PENDING'",
    )
    .bind(w)
    .bind(plan["planId"].as_str().unwrap())
    .fetch_one(&mut *tx)
    .await?;
    assert_eq!(paired, 1);
    let list = dispatch(&mut tx, w, uid, "list", json!({})).await?;
    assert_eq!(list["total"], 1);
    assert_eq!(list["items"][0]["at"], "02:30");
    let trigger = json!({"planId":plan["planId"],"revision":1,"requestId":Uuid::new_v4()});
    let manual = dispatch(&mut tx, w, uid, "trigger", trigger.clone()).await?;
    assert_eq!(
        dispatch(&mut tx, w, uid, "trigger", trigger.clone()).await?,
        manual
    );
    let states: Vec<String> =
        query_scalar("SELECT state FROM veriq_jobs WHERE workspace_id=? ORDER BY matrix_index")
            .bind(w)
            .fetch_all(&mut *tx)
            .await?;
    assert_eq!(states, ["QUEUED", "WAITING", "WAITING"]);
    let device = query(
        "INSERT INTO veriq_runtimes(workspace_id,public_id,name,token_hash,engine) VALUES(?,UUID(),\
            'test',UNHEX(SHA2(UUID(),256)),'test')",
    )
    .bind(w)
    .execute(&mut *tx)
    .await?
    .last_insert_id();
    tx.commit().await?;
    for (i, outcome) in ["PASSED", "FAILED"].into_iter().enumerate() {
        let mut work = pool.begin().await?;
        let job: i64 = query_scalar(
            "SELECT id FROM veriq_jobs WHERE workspace_id=? AND matrix_index=? AND state='QUEUED'",
        )
        .bind(w)
        .bind(i as i32)
        .fetch_one(&mut *work)
        .await?;
        query("UPDATE veriq_jobs SET state='CLOSED',fence=1 WHERE id=?")
            .bind(job)
            .execute(&mut *work)
            .await?;
        query("INSERT INTO veriq_attempts(workspace_id,public_id,runtime_id,job_id,epoch,fence,lease_hash,nonce,\
                expires_at,phase,capacity,evidence,outcome) VALUES(?,UUID(),?,?,1,1,UNHEX(SHA2(UUID(),256)),\
                UUID(),UTC_TIMESTAMP(),'CLOSED','RELEASED','ACKNOWLEDGED',?)")
            .bind(w).bind(device).bind(job).bind(outcome).execute(&mut *work).await?;
        let aid: String = query_scalar("SELECT public_id FROM veriq_attempts WHERE job_id=?")
            .bind(job)
            .fetch_one(&mut *work)
            .await?;
        work.commit().await?;
        let mut check = pool.begin().await?;
        assert_eq!(
            veriq_plans::retry(&mut check, w, &aid, "2")
                .await
                .unwrap_err()
                .status,
            409
        );
        veriq_plans::retry(&mut check, w, &aid, "1").await?;
        // A concurrent scheduler cannot advance a successor past a retry in progress.
        assert!(!tick(&pool).await?);
        check.rollback().await?;
        assert!(tick(&pool).await?);
        let mut check = pool.begin().await?;
        assert_eq!(
            veriq_plans::retry(&mut check, w, &aid, "1")
                .await
                .unwrap_err()
                .code,
            "RETRY_REQUIRES_NEW_RUN"
        );
        check.rollback().await?;
    }
    let last: String =
        query_scalar("SELECT state FROM veriq_jobs WHERE workspace_id=? AND matrix_index=2")
            .bind(w)
            .fetch_one(&pool)
            .await?;
    assert_eq!(last, "SKIPPED");
    query("UPDATE veriq_execution_plans SET next_at=UTC_TIMESTAMP()-INTERVAL 5 DAY WHERE workspace_id=?")
        .bind(w)
        .execute(&pool)
        .await?;
    let (a, b) = tokio::join!(tick(&pool), tick(&pool));
    assert_ne!(a?, b?);
    let receipts: i64 = query_scalar("SELECT COUNT(*) FROM veriq_plan_runs WHERE workspace_id=?")
        .bind(w)
        .fetch_one(&pool)
        .await?;
    assert_eq!(receipts, 2);
    let audits: i64 = query_scalar(
        "SELECT COUNT(*) FROM veriq_audit_events a JOIN veriq_outbox o ON \
            o.event_id=a.id WHERE a.workspace_id=? AND a.operation='plan.trigger'",
    )
    .bind(w)
    .fetch_one(&pool)
    .await?;
    assert_eq!(audits, 2);
    let mut tx = pool.begin().await?;
    let disable = json!({"planId":plan["planId"],"revision":1,"enabled":false});
    dispatch(&mut tx, w, uid, "setEnabled", disable.clone()).await?;
    for (op, body) in [("setEnabled", disable), ("trigger", trigger)] {
        assert_eq!(
            dispatch(&mut tx, w, uid, op, body)
                .await
                .unwrap_err()
                .status,
            409
        );
    }
    let mut skipped = definition.clone();
    skipped["missed"] = json!("SKIP");
    let other = dispatch(&mut tx, w, uid, "create", skipped).await?;
    let key = other["planId"].as_str().unwrap();
    query(
        "UPDATE veriq_execution_plans SET next_at=UTC_TIMESTAMP()-INTERVAL 1 DAY WHERE public_id=?",
    )
    .bind(key)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    assert!(tick(&pool).await?);
    let count: i64 = query_scalar("SELECT COUNT(*) FROM veriq_plan_runs WHERE workspace_id=?")
        .bind(w)
        .fetch_one(&pool)
        .await?;
    assert_eq!(count, 2);
    query("UPDATE veriq_memberships SET role='VIEWER' WHERE workspace_id=? AND account_id=?")
        .bind(w)
        .bind(uid)
        .execute(&pool)
        .await?;
    query("UPDATE veriq_execution_plans SET next_at=UTC_TIMESTAMP() WHERE public_id=?")
        .bind(key)
        .execute(&pool)
        .await?;
    assert!(tick(&pool).await?);
    let enabled: bool = query_scalar("SELECT enabled FROM veriq_execution_plans WHERE public_id=?")
        .bind(key)
        .fetch_one(&pool)
        .await?;
    assert!(!enabled);
    assert!(!tick(&pool).await?);
    Ok(())
}
