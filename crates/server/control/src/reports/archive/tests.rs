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
            "INSERT INTO veriq_run_documents(workspace_id,run_id,revision,document,created_at)
            VALUES(?,?,1,JSON_OBJECT(),UTC_TIMESTAMP(6)-INTERVAL 2 DAY)",
        )
        .bind(f.w)
        .bind(run)
        .execute(&mut *tx)
        .await?;
    }
    let conversation = query(
        "INSERT INTO veriq_conversations(workspace_id,public_id,title,created_by,updated_by)
        VALUES(?,UUID(),'test',?,?)",
    )
    .bind(f.w)
    .bind(f.uid)
    .bind(f.uid)
    .execute(&mut *tx)
    .await?
    .last_insert_id();
    query("INSERT INTO veriq_assistant_tasks(workspace_id,public_id,conversation_id,request_key,run_id,\
            analysis_requested,
        mode,state,next_at,created_by,updated_by) VALUES(?,UUID(),?,UUID(),?,1,'MANUAL','ANALYZING',\
            UTC_TIMESTAMP(6),?,?)")
        .bind(f.w).bind(conversation).bind(busy).bind(f.uid).bind(f.uid).execute(&mut *tx).await?;
    assert!(!queue(&mut tx, f.w, busy, f.uid).await.unwrap());
    tx.commit().await?;
    let mut tx = f.pool.begin().await?;
    assert!(queue(&mut tx, f.w, due, f.uid).await.unwrap());
    tx.commit().await?;
    let pk: i64 =
        query_scalar("SELECT id FROM veriq_run_archives WHERE workspace_id=? AND run_id=?")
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
            "SELECT document FROM veriq_run_documents WHERE run_id=? AND revision=1",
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
    query("UPDATE veriq_attempts SET evidence='RETIRED',updated_at=UTC_TIMESTAMP(6)+INTERVAL 3 DAY WHERE job_id=?")
        .bind(job).execute(&mut *tx).await?;
    assert_eq!(
        &attempts(&mut tx, f.w, vec![job]).await.unwrap()[&job][0]["finishedAt"],
        end
    );
    query("UPDATE veriq_attempts SET closed_at=NULL WHERE job_id=?")
        .bind(job)
        .execute(&mut *tx)
        .await?;
    assert!(attempts(&mut tx, f.w, vec![job]).await.unwrap()[&job][0]["finishedAt"].is_null());
    tx.rollback().await?;
    query("UPDATE veriq_run_archives SET state='CLEANING',lease_until=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE id=?")
        .bind(pk).execute(&f.pool).await?;
    let lease: PlainDateTime =
        query_scalar("SELECT lease_until FROM veriq_run_archives WHERE id=?")
            .bind(pk)
            .fetch_one(&f.pool)
            .await?;
    finish(&f.pool, pk, lease, false).await.unwrap();
    retire(&f.pool).await.unwrap();
    finish(&f.pool, pk, lease, false).await.unwrap();
    let state: String = query_scalar("SELECT state FROM veriq_run_archives WHERE id=?")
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
async fn cleanup_preserves_aged_evidence_and_expires_editor_queries() -> anyhow::Result<()> {
    let f = Fixture::open().await?;
    let mut tx = f.pool.begin().await?;
    let mut ids = vec![];
    for index in 0..4 {
        let (run, job, _) = f.failed(&mut tx).await?;
        if index == 3 {
            query("UPDATE veriq_attempts SET phase='SETTLING',closed_at=NULL WHERE job_id=?")
                .bind(job)
                .execute(&mut *tx)
                .await?;
        }
        let connector = query(
            "INSERT INTO veriq_evidence_connections(workspace_id,public_id,name,kind,revision,\
                enabled,settings,created_by,updated_by)
            VALUES(?,UUID(),UUID(),'GIT',1,1,JSON_OBJECT(),?,?)",
        )
        .bind(f.w)
        .bind(f.uid)
        .bind(f.uid)
        .execute(&mut *tx)
        .await?
        .last_insert_id();
        let source=query("INSERT INTO veriq_attempt_sources(workspace_id,attempt_id,connection_id,\
                connection_revision,state,evidence,created_at)
            SELECT workspace_id,id,?,1,'READY',JSON_OBJECT('kind','GIT'),UTC_TIMESTAMP(6)-INTERVAL 3651 DAY \
                FROM veriq_attempts WHERE job_id=?")
            .bind(connector).bind(job).execute(&mut *tx).await?.last_insert_id() as i64;
        ids.push(source);
        if index == 1 || index == 2 {
            query(
                "INSERT INTO veriq_repository_snapshots(source_id,storage_key,node_name,size_bytes)
                VALUES(?,UUID(),'test',0)",
            )
            .bind(source)
            .execute(&mut *tx)
            .await?;
            if index == 1 {
                query("INSERT INTO veriq_run_archives(workspace_id,run_id,state,lease_until) VALUES(?,?,\
                        'CLEANING',UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE)")
                    .bind(f.w).bind(run).execute(&mut *tx).await?;
            }
        }
    }
    tx.commit().await?;
    let snapshot: i64 = query_scalar("SELECT id FROM veriq_repository_snapshots WHERE source_id=?")
        .bind(ids[1])
        .fetch_one(&f.pool)
        .await?;
    let (pk, lease, stale): (i64, PlainDateTime, PlainDateTime) = sqlx::query_as(
        "SELECT id,lease_until,lease_until-INTERVAL 1 SECOND
        FROM veriq_run_archives WHERE workspace_id=?",
    )
    .bind(f.w)
    .fetch_one(&f.pool)
    .await?;
    assert!(!acknowledge(&f.pool, pk, stale, snapshot).await.unwrap());
    finish(&f.pool, pk, stale, false).await.unwrap();
    assert!(acknowledge(&f.pool, pk, lease, snapshot).await.unwrap());
    finish(&f.pool, pk, lease, true).await.unwrap();
    let editor = query(
        "INSERT INTO veriq_editor_queries(workspace_id,public_id,kind,revision,expires_at,\
            byte_count,step_count,created_by,updated_by)
        VALUES(?,UUID(),'FORM_ROWS',1,UTC_TIMESTAMP(6),0,0,?,?)",
    )
    .bind(f.w)
    .bind(f.uid)
    .bind(f.uid)
    .execute(&f.pool)
    .await?
    .last_insert_id();
    tables::cleanup(&f.pool).await.unwrap();
    let remaining: Vec<i64> =
        query_scalar("SELECT id FROM veriq_attempt_sources WHERE workspace_id=? ORDER BY id")
            .bind(f.w)
            .fetch_all(&f.pool)
            .await?;
    assert_eq!(remaining, ids);
    assert!(
        query("SELECT id FROM veriq_editor_queries WHERE id=?")
            .bind(editor)
            .fetch_optional(&f.pool)
            .await?
            .is_none()
    );

    Ok(())
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn minimal_configuration_cancels_only_unclaimed_automatic_archives() -> anyhow::Result<()> {
    let f = Fixture::open().await?;
    let mut tx = f.pool.begin().await?;
    let (automatic, _, _) = f.failed(&mut tx).await?;
    let (manual, _, _) = f.failed(&mut tx).await?;
    let (claimed, _, _) = f.failed(&mut tx).await?;
    for (run, actor) in [(automatic, 0), (manual, f.uid), (claimed, 0)] {
        assert!(queue(&mut tx, f.w, run, actor).await.unwrap());
    }
    query("UPDATE veriq_run_archives SET state='CLEANING', lease_until=UTC_TIMESTAMP(6)+INTERVAL 1 MINUTE WHERE \
            run_id=?")
        .bind(claimed).execute(&mut *tx).await?;
    let sql = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../database/mysql/migrations/0055_minimal_configuration/up.sql"
    ));
    for _ in 0..2 {
        sqlx::raw_sql(sql).execute(&mut *tx).await?;
        for (run, expected) in [
            (automatic, None),
            (manual, Some("QUEUED")),
            (claimed, Some("CLEANING")),
        ] {
            let state: Option<String> =
                query_scalar("SELECT state FROM veriq_run_archives WHERE run_id=?")
                    .bind(run)
                    .fetch_optional(&mut *tx)
                    .await?;
            assert_eq!(state.as_deref(), expected);
        }
    }
    assert!(queue(&mut tx, f.w, automatic, f.uid).await.unwrap());
    tx.rollback().await?;
    Ok(())
}
