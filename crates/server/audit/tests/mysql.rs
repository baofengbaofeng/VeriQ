//! Deliberately fail the second insert on a private connection. Temporary tables
//! shadow real tables only in this session and disappear on disconnect.
use sqlx::{Connection, MySqlConnection, query, query_scalar};
use veriq_audit::{Keys, record};

#[tokio::test]
#[ignore = "requires VERIQ_TEST_DATABASE_URL with a disposable test database"]
async fn paired_events_and_rollback() -> Result<(), sqlx::Error> {
    let url = std::env::var("VERIQ_TEST_DATABASE_URL").unwrap();
    assert!(url.ends_with("/veriq_audit_test") || url.ends_with("/veriq_plans_test"));
    // Keep a single physical connection throughout. Releasing it to a pool between setup and the
    // assertions could select the installation tables instead of the temporary ones.
    let mut db = MySqlConnection::connect(&url).await?;
    query("CREATE TEMPORARY TABLE veriq_audit_events (
        id BIGINT PRIMARY KEY AUTO_INCREMENT, workspace_id BIGINT NOT NULL, public_id VARCHAR(45) UNIQUE,
        actor VARCHAR(100), operation VARCHAR(100), target VARCHAR(100), request_key VARCHAR(100)) ENGINE=InnoDB")
        .execute(&mut db)
        .await?;
    // Reject workspace two only on the delivery side. A constraint on the event table would fail before
    // any row was written and could not detect a missing transaction rollback.
    query("CREATE TEMPORARY TABLE veriq_outbox (
        workspace_id BIGINT, event_id BIGINT, topic VARCHAR(100), state VARCHAR(16), next_at DATETIME(6),
        UNIQUE(event_id,topic), CHECK (workspace_id=1)) ENGINE=InnoDB")
        .execute(&mut db)
        .await?;
    let mut tx = db.begin().await?;
    // Exercise two caller-supplied correlation keys and then a database-generated pair. The join below
    // checks the workspace alongside the numeric key, since an event ID alone does not describe the
    // recipient scope.
    for (operation, target, key) in [
        ("plan.create", "plan", "plan"),
        ("create", "workspace", "request"),
    ] {
        record(&mut tx, 1, "7", operation, target, Keys::Request(key)).await?;
    }
    record(
        &mut tx,
        1,
        "7",
        "invitation.accept",
        "account",
        Keys::Database,
    )
    .await?;
    tx.commit().await?;
    // Check the public identity and request key separately for redemption. Accepting the same UUID in
    // both columns would make a request indistinguishable from its event in subsequent diagnostics.
    let count: i64 = query_scalar(
        "SELECT COUNT(*) FROM veriq_audit_events a JOIN veriq_outbox o ON \
            o.event_id=a.id AND o.workspace_id=a.workspace_id
        WHERE o.topic='workspace' AND o.state='PENDING' AND a.actor='7' AND
        ((operation='plan.create' AND target='plan' AND request_key='plan') OR
         (operation='create' AND target='workspace' AND request_key='request') OR
         (operation='invitation.accept' AND public_id<>request_key AND \
            IS_UUID(request_key)))",
    )
    .fetch_one(&mut db)
    .await?;
    assert_eq!(count, 3);
    let mut tx = db.begin().await?;
    assert!(
        record(
            &mut tx,
            2,
            "7",
            "create",
            "workspace",
            Keys::Request("retry")
        )
        .await
        .is_err()
    );
    // The failed statement cancels its own outbox write. Inspect the transaction before rolling it back
    // to prove that the earlier event insert really did succeed.
    let pending: i64 = query_scalar("SELECT COUNT(*) FROM veriq_audit_events")
        .fetch_one(&mut *tx)
        .await?;
    assert_eq!(pending, 4);
    tx.rollback().await?;
    // Read outside the aborted transaction on the same session. The three earlier pairs must survive
    // while the fourth event disappears with the rejected business operation.
    let committed: i64 = query_scalar("SELECT COUNT(*) FROM veriq_audit_events")
        .fetch_one(&mut db)
        .await?;
    assert_eq!(committed, 3);
    Ok(())
}
