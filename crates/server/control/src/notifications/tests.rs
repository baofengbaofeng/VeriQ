use super::*;
use run_query::fixture::Fixture;

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn retry_hides_delivery_until_final_result_without_advancing_sequence() -> anyhow::Result<()>
{
    let fixture = Fixture::open().await?;
    let uid = fixture.uid;
    let mut tx = fixture.pool.begin().await?;
    let (run, job, aid) = fixture.failed(&mut tx).await?;
    let through = deliver(&mut tx, uid).await.unwrap();
    let notice: String = query_scalar(
        "SELECT public_id FROM veriq_account_notifications WHERE account_id=? AND kind='RUN_FINISHED'",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    let original = item(&detail(&mut tx, uid, &notice).await.unwrap(), true);
    assert_eq!(original["outcome"], "FAILED");
    let (first, count) = stats(&mut tx, uid, through).await.unwrap();
    assert_eq!(count, 2);
    veriq_plans::retry(&mut tx, fixture.w, &aid, "1").await?;
    for stage in ["QUEUED", "CLAIMED", "RUNNING"] {
        if stage == "CLAIMED" {
            query("UPDATE veriq_jobs SET state='RUNNING',fence=2 WHERE id=?")
                .bind(job)
                .execute(&mut *tx)
                .await?;
            query("INSERT INTO veriq_attempts(workspace_id,public_id,runtime_id,job_id,epoch,fence,lease_hash,\
                    nonce,expires_at,phase,capacity,evidence)
                VALUES(?,UUID(),?,?,1,2,UNHEX(SHA2(UUID(),256)),UUID(),UTC_TIMESTAMP(),'CLAIMED','HELD','PENDING')")
                .bind(fixture.w).bind(fixture.device).bind(job).execute(&mut *tx).await?;
        } else if stage == "RUNNING" {
            query("UPDATE veriq_attempts SET phase='RUNNING' WHERE job_id=? AND fence=2")
                .bind(job)
                .execute(&mut *tx)
                .await?;
        }
        assert!(reports::status(&mut tx, fixture.w, run).await.unwrap()["outcome"].is_null());
        assert_eq!(deliver(&mut tx, uid).await.unwrap(), through);
        assert_eq!(stats(&mut tx, uid, through).await.unwrap().1, 1);
        assert!(matches!(
            detail(&mut tx, uid, &notice).await,
            Err(Fault(404, _))
        ));
        mark(&mut tx, uid, &notice).await.unwrap();
        let mut bulk = sqlx::Acquire::begin(&mut *tx).await?;
        assert_eq!(mark_through(&mut bulk, uid, through).await.unwrap(), 1);
        bulk.rollback().await?;
    }
    query("UPDATE veriq_attempts SET phase='CLOSED',closed_at=UTC_TIMESTAMP(6),outcome='PASSED',capacity='RELEASED'
        WHERE job_id=? AND fence=2").bind(job).execute(&mut *tx).await?;
    query("UPDATE veriq_jobs SET state='CLOSED' WHERE id=?")
        .bind(job)
        .execute(&mut *tx)
        .await?;
    assert_eq!(
        reports::status(&mut tx, fixture.w, run).await.unwrap()["outcome"],
        "UNSTABLE"
    );
    assert_eq!(deliver(&mut tx, uid).await.unwrap(), through);
    let (last, count) = stats(&mut tx, uid, through).await.unwrap();
    assert_eq!(count, 2);
    assert_ne!(first, last);
    let restored = item(&detail(&mut tx, uid, &notice).await.unwrap(), true);
    assert_eq!(restored["outcome"], "UNSTABLE");
    for key in ["deliverySequence", "readAt", "occurredAt"] {
        assert_eq!(restored[key], original[key]);
    }
    tx.rollback().await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn shared_marker_skips_cursor_lock_but_still_rejects_revocation() -> anyhow::Result<()> {
    let f = Fixture::open().await?;
    let app = App {
        signing: None,
        pools: None,
        shutdown: Default::default(),
        inbox_signals: Default::default(),
        exporter: None,
        settings: Default::default(),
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
    let r = Request {
        employee: None,
        app: &app,
        headers: &headers,
        rid: "test",
        query: "",
        method: "POST",
        body: b"{}",
    };
    let a = app.inbox_signals.subscribe(f.uid);
    let b = app.inbox_signals.subscribe(f.uid);
    let (_, first) = revision(&r, Some(&a)).await.unwrap();
    let mut lock = f.pool.begin().await?;
    query("SELECT id FROM veriq_notification_cursors WHERE account_id=? FOR UPDATE")
        .bind(f.uid)
        .fetch_one(&mut *lock)
        .await?;
    let (_, second) = tokio::time::timeout(Duration::from_secs(1), revision(&r, Some(&b)))
        .await?
        .unwrap();
    assert_eq!(first.next, second.next);
    assert_eq!(first.marker, second.marker);
    query("UPDATE veriq_sessions SET deleted=1 WHERE account_id=?")
        .bind(f.uid)
        .execute(&f.pool)
        .await?;
    assert!(matches!(revision(&r, Some(&b)).await, Err(Fault(401, _))));
    lock.rollback().await?;
    drop((a, b));
    assert!(app.inbox_signals.0.lock().unwrap().is_empty());
    Ok(())
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn one_watermark_covers_the_backlog_but_not_later_replies() -> anyhow::Result<()> {
    let f = Fixture::open().await?;
    let mut tx = f.pool.begin().await?;
    let conversation = query(
        "INSERT INTO veriq_conversations(workspace_id,public_id,title,created_by,updated_by)
        VALUES(?,UUID(),'bulk read',?,?)",
    )
    .bind(f.w)
    .bind(f.uid)
    .bind(f.uid)
    .execute(&mut *tx)
    .await?
    .last_insert_id();
    let replies = "INSERT INTO veriq_turns(workspace_id,public_id,conversation_id,request_key,digest,purpose,\
            prompt,answer,state,deadline,created_by,updated_by)
        WITH RECURSIVE series(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM series WHERE i<?)
        SELECT ?,UUID(),?,UUID(),UNHEX(SHA2(UUID(),256)),'CHAT','question','reply','COMPLETED',UTC_TIMESTAMP(6),\
            ?,? FROM series";
    query(replies)
        .bind(251)
        .bind(f.w)
        .bind(conversation)
        .bind(f.uid)
        .bind(f.uid)
        .execute(&mut *tx)
        .await?;
    let through = deliver(&mut tx, f.uid).await.unwrap();
    assert_eq!(through, 251);
    assert_eq!(stats(&mut tx, f.uid, through).await.unwrap().1, 251);
    // A stale cursor used to return the wrong readThrough despite a correct unread count.
    query("UPDATE veriq_notification_cursors SET through_seq=1 WHERE account_id=?")
        .bind(f.uid)
        .execute(&mut *tx)
        .await?;
    assert_eq!(deliver(&mut tx, f.uid).await.unwrap(), through);
    query(replies)
        .bind(1)
        .bind(f.w)
        .bind(conversation)
        .bind(f.uid)
        .bind(f.uid)
        .execute(&mut *tx)
        .await?;
    let next = deliver(&mut tx, f.uid).await.unwrap();
    assert_eq!(next, through + 1);
    assert_eq!(mark_through(&mut tx, f.uid, through).await.unwrap(), 251);
    assert_eq!(mark_through(&mut tx, f.uid, through).await.unwrap(), 0);
    assert_eq!(stats(&mut tx, f.uid, next).await.unwrap().1, 1);
    let unread: i64 = query_scalar(
        "SELECT sequence_no FROM veriq_account_notifications WHERE account_id=? AND read_at IS NULL",
    )
    .bind(f.uid)
    .fetch_one(&mut *tx)
    .await?;
    assert_eq!(unread, next);
    tx.rollback().await?;
    Ok(())
}

#[test]
fn delivery_order_rejects_every_user_sort() {
    let mut page = Page {
        delivery_order: true,
        ..Page::default()
    };
    assert_eq!(page.order().unwrap(), "n.sequence_no DESC");
    for sort in ["time:asc", "read:desc", "kind:asc", "sequence:desc"] {
        page.sort = sort.into();
        assert!(page.order().is_err());
    }
}

#[test]
fn delivery_sequence_breaks_ties_without_overriding_priority() {
    let mut page = Page::default();
    assert_eq!(
        page.order().unwrap(),
        "n.occurred_at DESC,n.sequence_no DESC"
    );
    page.sort = "kind:desc,read:asc,time:asc".into();
    assert_eq!(
        page.order().unwrap(),
        "n.kind DESC,(n.read_at IS NOT NULL) ASC,n.occurred_at ASC,n.sequence_no DESC"
    );
    for sort in [
        "read:asc,read:desc",
        "read",
        "kind:DESC",
        "time:asc,",
        "title:asc",
    ] {
        page.sort = sort.into();
        assert!(page.order().is_err(), "{sort}");
    }
}

#[test]
fn invalidation_rounds_are_account_scoped_and_evicted_on_last_drop() {
    let signals = Signals::default();
    let first = signals.subscribe(2);
    let sibling = signals.subscribe(2);
    let other = signals.subscribe(3);
    assert!(Arc::ptr_eq(&first.round, &sibling.round));
    assert!(!Arc::ptr_eq(&first.round, &other.round));
    let stale = first.round.clone();
    drop(first);
    assert_eq!(signals.0.lock().unwrap().len(), 2);
    drop(sibling);
    assert_eq!(signals.0.lock().unwrap().len(), 1);
    let reopened = signals.subscribe(2);
    assert!(!Arc::ptr_eq(&stale, &reopened.round));
    drop((other, reopened));
    assert!(signals.0.lock().unwrap().is_empty());
}

#[test]
fn idle_round_cannot_postpone_reconciliation_or_hide_a_read_receipt() {
    let now = Instant::now();
    let cursor = time::OffsetDateTime::UNIX_EPOCH.date().midnight();
    let mut sample = Sample {
        next: now + INTERVAL,
        reconcile: now + RECONCILE,
        stamp: "stable".into(),
        cursor: Some(cursor),
        marker: "initial".into(),
    };
    for _ in 1..6 {
        assert!(sample.unchanged(sample.next, "stable", Some(cursor)));
        sample.next += INTERVAL;
    }
    assert!(!sample.unchanged(sample.reconcile, "stable", Some(cursor)));
    assert!(!sample.unchanged(now, "new membership", Some(cursor)));
    let changed = cursor + time::Duration::microseconds(1);
    assert!(!sample.unchanged(now, "stable", Some(changed)));
    assert!(!sample.unchanged(now, "stable", None));
    sample.cursor = None;
    assert!(!sample.unchanged(now, "stable", None));
}
