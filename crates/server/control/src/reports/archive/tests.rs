use super::*;
use run_query::fixture::Fixture;

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn archive_skips_busy_runs_fences_expired_cleaners_and_preserves_time() -> anyhow::Result<()>
{
    let f = Fixture::open().await?;
    let mut tx = f.pool.begin().await?;
    let (busy, _, _) = f.failed(&mut tx).await?;
    let (due, _, aid) = f.failed(&mut tx).await?;
    let (pending, job, latest) = f.failed(&mut tx).await?;
    for run in [busy, due] {
        query(
            "INSERT INTO run_documents(workspace_id,run_id,revision,document,created_at)
            VALUES(?,?,1,JSON_OBJECT(),UTC_TIMESTAMP(6)-INTERVAL 2 DAY)",
        )
        .bind(f.w)
        .bind(run)
        .execute(&mut *tx)
        .await?;
    }
    let conversation = query(
        "INSERT INTO conversations(workspace_id,public_id,title,created_by,updated_by)
        VALUES(?,UUID(),'test',?,?)",
    )
    .bind(f.w)
    .bind(f.uid)
    .bind(f.uid)
    .execute(&mut *tx)
    .await?
    .last_insert_id();
    query("INSERT INTO assistant_tasks(workspace_id,public_id,conversation_id,request_key,run_id,analysis_requested,
        mode,state,next_at,created_by,updated_by) VALUES(?,UUID(),?,UUID(),?,1,'MANUAL','ANALYZING',UTC_TIMESTAMP(6),?,?)")
        .bind(f.w).bind(conversation).bind(busy).bind(f.uid).bind(f.uid).execute(&mut *tx).await?;
    assert!(!queue(&mut tx, f.w, busy, f.uid).await.unwrap());
    tx.commit().await?;
    enqueue_due(&f.pool, 1).await.unwrap();
    let pk: i64 = query_scalar("SELECT id FROM run_archives WHERE workspace_id=? AND run_id=?")
        .bind(f.w)
        .bind(due)
        .fetch_one(&f.pool)
        .await?;
    let mut tx = f.pool.begin().await?;
    assert_eq!(
        veriq_plans::retry(&mut tx, f.w, &aid, "1")
            .await
            .unwrap_err()
            .code,
        "RETRY_REQUIRES_NEW_RUN"
    );
    assert!(queue(&mut tx, f.w, due, f.uid).await.unwrap());
    veriq_plans::retry(&mut tx, f.w, &latest, "1").await?;
    assert!(!queue(&mut tx, f.w, pending, f.uid).await.unwrap());
    tx.rollback().await?;
    let mut doc = None;
    for _ in 0..32 {
        document::poll(&f.pool).await.unwrap();
        doc = query_scalar::<_, Value>(
            "SELECT document FROM run_documents WHERE run_id=? AND revision=1",
        )
        .bind(pending)
        .fetch_optional(&f.pool)
        .await?;
        if doc.is_some() {
            break;
        }
    }
    assert_eq!(doc.unwrap()["attempts"][0]["elapsedMs"], 3000);
    let mut tx = f.pool.begin().await?;
    let history = attempts(&mut tx, f.w, vec![job]).await.unwrap();
    let end = &history[&job][0]["finishedAt"];
    assert!(end.is_string());
    query("UPDATE attempts SET evidence='RETIRED',updated_at=UTC_TIMESTAMP(6)+INTERVAL 3 DAY WHERE job_id=?")
        .bind(job).execute(&mut *tx).await?;
    assert_eq!(
        &attempts(&mut tx, f.w, vec![job]).await.unwrap()[&job][0]["finishedAt"],
        end
    );
    query("UPDATE attempts SET closed_at=NULL WHERE job_id=?")
        .bind(job)
        .execute(&mut *tx)
        .await?;
    assert!(attempts(&mut tx, f.w, vec![job]).await.unwrap()[&job][0]["finishedAt"].is_null());
    tx.rollback().await?;
    query("UPDATE run_archives SET state='CLEANING',lease_until=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE id=?")
        .bind(pk).execute(&f.pool).await?;
    let lease: PlainDateTime = query_scalar("SELECT lease_until FROM run_archives WHERE id=?")
        .bind(pk)
        .fetch_one(&f.pool)
        .await?;
    finish(&f.pool, pk, lease, false).await.unwrap();
    retire(&f.pool).await.unwrap();
    finish(&f.pool, pk, lease, false).await.unwrap();
    let state: String = query_scalar("SELECT state FROM run_archives WHERE id=?")
        .bind(pk)
        .fetch_one(&f.pool)
        .await?;
    assert_eq!(state, "ARCHIVED");
    let mut tx = f.pool.begin().await?;
    assert!(queue(&mut tx, f.w, due, f.uid).await.unwrap());
    assert!(veriq_plans::retry(&mut tx, f.w, &aid, "1").await.is_err());
    tx.commit().await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn expiry_keeps_snapshot_audit_links_and_independently_expires_editor_queries()
-> anyhow::Result<()> {
    let f = Fixture::open().await?;
    let mut tx = f.pool.begin().await?;
    let mut ids = vec![];
    for index in 0..4 {
        let (run, job, _) = f.failed(&mut tx).await?;
        if index == 3 {
            query("UPDATE attempts SET phase='SETTLING',closed_at=NULL WHERE job_id=?")
                .bind(job)
                .execute(&mut *tx)
                .await?;
        }
        let connector=query("INSERT INTO evidence_connections(workspace_id,public_id,name,kind,revision,enabled,settings,created_by,updated_by)
            VALUES(?,UUID(),UUID(),'GIT',1,1,JSON_OBJECT(),?,?)").bind(f.w).bind(f.uid).bind(f.uid).execute(&mut *tx).await?.last_insert_id();
        let source=query("INSERT INTO attempt_sources(workspace_id,attempt_id,connection_id,connection_revision,state,evidence,created_at)
            SELECT workspace_id,id,?,1,'READY',JSON_OBJECT('kind','GIT'),UTC_TIMESTAMP(6)-INTERVAL 3651 DAY FROM attempts WHERE job_id=?")
            .bind(connector).bind(job).execute(&mut *tx).await?.last_insert_id() as i64;
        ids.push(source);
        if index == 1 || index == 2 {
            query(
                "INSERT INTO repository_snapshots(source_id,storage_key,node_name,size_bytes)
                VALUES(?,UUID(),'test',0)",
            )
            .bind(source)
            .execute(&mut *tx)
            .await?;
            if index == 1 {
                query("INSERT INTO run_archives(workspace_id,run_id,state,lease_until) VALUES(?,?,'CLEANING',UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE)")
                    .bind(f.w).bind(run).execute(&mut *tx).await?;
            }
        }
    }
    tx.commit().await?;
    let snapshot: i64 = query_scalar("SELECT id FROM repository_snapshots WHERE source_id=?")
        .bind(ids[1])
        .fetch_one(&f.pool)
        .await?;
    let (pk, lease, stale): (i64, PlainDateTime, PlainDateTime) = sqlx::query_as(
        "SELECT id,lease_until,lease_until-INTERVAL 1 SECOND
        FROM run_archives WHERE workspace_id=?",
    )
    .bind(f.w)
    .fetch_one(&f.pool)
    .await?;
    assert!(!acknowledge(&f.pool, pk, stale, snapshot).await.unwrap());
    finish(&f.pool, pk, stale, false).await.unwrap();
    assert!(acknowledge(&f.pool, pk, lease, snapshot).await.unwrap());
    finish(&f.pool, pk, lease, true).await.unwrap();
    for _ in 0..2 {
        evidence::observations::expire_sources(&f.pool)
            .await
            .unwrap();
        let sources: Vec<(i64, bool)> = sqlx::query_as(
            "SELECT id,evidence IS NULL FROM attempt_sources WHERE workspace_id=? ORDER BY id",
        )
        .bind(f.w)
        .fetch_all(&f.pool)
        .await?;
        assert_eq!(sources, [(ids[1], true), (ids[2], false), (ids[3], false)]);
    }
    let editor=query("INSERT INTO editor_queries(workspace_id,public_id,kind,revision,expires_at,byte_count,step_count,created_by,updated_by)
        VALUES(?,UUID(),'FORM_ROWS',1,UTC_TIMESTAMP(6),0,0,?,?)").bind(f.w).bind(f.uid).bind(f.uid).execute(&f.pool).await?.last_insert_id();
    // A temporary shadow breaks only source expiry on this connection.
    let isolated = sqlx::mysql::MySqlPoolOptions::new()
        .max_connections(1)
        .connect(&std::env::var("VERIQ_TEST_DATABASE_URL")?)
        .await?;
    query("CREATE TEMPORARY TABLE attempt_sources(id BIGINT)")
        .execute(&isolated)
        .await?;
    assert!(
        evidence::observations::expire_sources(&isolated)
            .await
            .is_err()
    );
    tables::cleanup(&isolated).await.unwrap();
    assert!(
        query("SELECT id FROM editor_queries WHERE id=?")
            .bind(editor)
            .fetch_optional(&isolated)
            .await?
            .is_none()
    );
    isolated.close().await;
    Ok(())
}
