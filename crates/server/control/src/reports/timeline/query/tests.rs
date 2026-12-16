use super::*;

#[test]
fn event_sample_preserves_order_and_detects_overflow() {
    for count in [0, 30, 31, 100, 101] {
        let all: Vec<_> = (1..=count).map(|n| json!({"sequence": n})).collect();
        let sample = Events {
            items: all.iter().take(31).cloned().collect(),
            next: count.min(31) as i64,
            more: count > 31,
        }
        .into_sample();
        assert_eq!(sample.items, all[..count.min(30)]);
        assert_eq!(sample.more, count > 30);
    }
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn redacted_samples_match_history_across_page_boundaries() -> anyhow::Result<()> {
    let f = crate::run_query::fixture::Fixture::open().await?;
    let mut tx = f.pool.begin().await?;
    let (run, _, aid) = f.failed(&mut tx).await?;
    let pk: i64 = query_scalar("SELECT id FROM attempts WHERE public_id=?")
        .bind(&aid)
        .fetch_one(&mut *tx)
        .await?;
    let mut inserted = 0;
    for count in [0, 30, 31, 100, 101] {
        while inserted < count {
            inserted += 1;
            query(
                "INSERT INTO execution_events(workspace_id,attempt_id,sequence_no,payload,digest)
            VALUES(?,?,?,JSON_OBJECT('type','LOG','message','sensitive'),UNHEX(SHA2(UUID(),256)))",
            )
            .bind(f.w)
            .bind(pk)
            .bind(inserted as i64)
            .execute(&mut *tx)
            .await?;
        }
        let history = super::super::events(&mut tx, pk, &aid, "").await.unwrap();
        let page = history["items"].as_array().unwrap();
        assert_eq!(page.len(), count.min(100));
        assert_eq!(history["hasMore"], count > 100);
        let first = sample(&mut tx, pk, &aid).await.unwrap();
        assert_eq!(first.items, page[..count.min(30)]);
        assert_eq!(first.more, count > 30);
        assert!(!history.to_string().contains("sensitive"));
        assert!(trace_ids(&mut tx, f.w, run).await.unwrap().is_empty());
    }
    tx.rollback().await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn trace_ids_match_only_the_first_two_authorized_report_candidates() -> anyhow::Result<()> {
    let f = crate::run_query::fixture::Fixture::open().await?;
    let mut tx = f.pool.begin().await?;
    let (run, _, aid) = f.failed(&mut tx).await?;
    let pk: i64 = query_scalar("SELECT id FROM attempts WHERE public_id=?")
        .bind(&aid)
        .fetch_one(&mut *tx)
        .await?;
    let mut names = Vec::new();
    let mut hashes = Vec::new();
    for sequence in 1..=5 {
        let name = if sequence == 5 {
            "screenshot.png"
        } else {
            "trace.zip"
        };
        let public = id();
        let hash = hex::encode(digest(&public));
        query(
            "INSERT INTO execution_events(workspace_id,attempt_id,sequence_no,payload,digest)
            VALUES(?,?,?,?,UNHEX(SHA2(UUID(),256)))",
        )
        .bind(f.w)
        .bind(pk)
        .bind(sequence)
        .bind(json!({"type":"ARTIFACT","name":name}))
        .execute(&mut *tx)
        .await?;
        query("INSERT INTO artifacts(workspace_id,public_id,attempt_id,digest,size_bytes,object_key,deleted)
            VALUES(?,?,?,UNHEX(?),10,UUID(),?)")
            .bind(f.w).bind(&public).bind(pk).bind(&hash).bind(sequence==4).execute(&mut *tx).await?;
        names.push(public);
        hashes.push(hash);
    }
    query(
        "INSERT INTO completion_receipts(workspace_id,public_id,attempt_id,manifest,digest)
        VALUES(?,UUID(),?,?,UNHEX(SHA2(UUID(),256)))",
    )
    .bind(f.w)
    .bind(pk)
    .bind(json!({"artifacts":hashes}))
    .execute(&mut *tx)
    .await?;
    let first = trace_ids(&mut tx, f.w, run).await.unwrap();
    assert_eq!(first, [names[2].clone(), names[1].clone()]);
    assert!(trace_ids(&mut tx, -1, run).await.unwrap().is_empty());
    for page in [1, 2] {
        let query = format!("states=AVAILABLE&kinds=TRACE&page={page}&size=2");
        let report = super::super::artifacts(&mut tx, f.w, run, None, &query)
            .await
            .unwrap();
        assert_eq!(report["total"], 3);
        let page_ids: Vec<_> = report["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["id"].as_str().unwrap().to_owned())
            .collect();
        if page == 1 {
            assert_eq!(page_ids, first);
        } else {
            assert_eq!(page_ids, names[..1]);
        }
    }
    tx.rollback().await?;
    Ok(())
}
