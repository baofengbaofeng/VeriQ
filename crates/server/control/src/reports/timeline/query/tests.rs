use super::*;

#[test]
fn event_sample_preserves_order_and_detects_overflow() {
    for count in [0, 30, 31, 100, 101] {
        let all: Vec<_> = (1..=count).map(|n| json!({"sequence": n})).collect();
        let (sample, more) = page_rows(&all, 0, SAMPLE_SIZE).unwrap();
        assert_eq!(sample, &all[..count.min(30)]);
        assert_eq!(more, count > 30);
        let resumed = page_rows(&all, 1, SAMPLE_SIZE);
        if count == 0 {
            assert!(matches!(resumed, Err(Fault(422, _))));
        } else {
            let (sample, more) = resumed.unwrap();
            assert_eq!(sample, &all[1..count.min(31)]);
            assert_eq!(more, count > 31);
        }
    }
}

#[tokio::test]
#[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn redacted_samples_match_history_across_page_boundaries() -> anyhow::Result<()> {
    let f = crate::run_query::fixture::Fixture::open().await?;
    let mut tx = f.pool.begin().await?;
    let (run, _, aid) = f.failed(&mut tx).await?;
    let pk: i64 = query_scalar("SELECT id FROM veriq_attempts WHERE public_id=?")
        .bind(&aid)
        .fetch_one(&mut *tx)
        .await?;
    let mut inserted = 0;
    for count in [0, 30, 31, 100, 101, 200, 201] {
        while inserted < count {
            inserted += 1;
            query(
                "INSERT INTO veriq_execution_events(workspace_id,attempt_id,sequence_no,payload,digest)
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
        // Reaching the end is a valid empty page. Advancing past it must fail
        // even if the requested offset exceeds the database's signed row count.
        for after in [
            0,
            count.min(1),
            count.min(100),
            count.saturating_sub(1),
            count,
        ] {
            let page = super::super::events(&mut tx, pk, &aid, &format!("after={after}"))
                .await
                .unwrap();
            let end = count.min(after + 100);
            assert_eq!(page["nextSequence"], end);
            assert_eq!(page["hasMore"], end < count);
            let rows = page["items"].as_array().unwrap();
            assert_eq!(rows.len(), end - after);
            for (index, item) in rows.iter().enumerate() {
                assert_eq!(item["sequence"], after + index + 1);
                assert_eq!(item["attemptId"], aid);
                assert_eq!(item["payload"], json!({"withheld":true}));
                assert_eq!(item["valuesAvailable"], false);
            }
        }
        for invalid in [
            "after=-1".to_owned(),
            "after=0&after=1".to_owned(),
            "size=10".to_owned(),
            format!("after={}", count + 1),
            format!("after={}", i64::MAX),
        ] {
            let result = super::super::events(&mut tx, pk, &aid, &invalid).await;
            assert!(
                matches!(result, Err(Fault(422, _))),
                "invalid cursor: {invalid}"
            );
        }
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
    let pk: i64 = query_scalar("SELECT id FROM veriq_attempts WHERE public_id=?")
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
            "INSERT INTO veriq_execution_events(workspace_id,attempt_id,sequence_no,payload,digest)
            VALUES(?,?,?,?,UNHEX(SHA2(UUID(),256)))",
        )
        .bind(f.w)
        .bind(pk)
        .bind(sequence)
        .bind(json!({"type":"ARTIFACT","name":name}))
        .execute(&mut *tx)
        .await?;
        query("INSERT INTO veriq_artifacts(workspace_id,public_id,attempt_id,digest,size_bytes,object_key,deleted)
            VALUES(?,?,?,UNHEX(?),10,UUID(),?)")
            .bind(f.w).bind(&public).bind(pk).bind(&hash).bind(sequence==4).execute(&mut *tx).await?;
        names.push(public);
        hashes.push(hash);
    }
    query(
        "INSERT INTO veriq_completion_receipts(workspace_id,public_id,attempt_id,manifest,digest)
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
        assert!(report["items"][0].get("filename").is_none());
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
    let labeled = super::super::artifacts(&mut tx, f.w, run, None, "includeLabels=true")
        .await
        .unwrap();
    let rows = labeled["items"].as_array().unwrap();
    assert_eq!(rows.len(), 5);
    for row in rows {
        let expected = if row["id"] == names[4] {
            "screenshot.png"
        } else {
            "trace.zip"
        };
        assert_eq!(row["filename"], expected);
    }

    let scoped = super::super::artifacts(&mut tx, f.w, run, Some(pk), "includeLabels=true")
        .await
        .unwrap();
    let files = scoped["items"].as_array().unwrap();
    assert_eq!(files.len(), rows.len());
    for item in files {
        let label = rows.iter().find(|row| row["id"] == item["id"]).unwrap();
        assert_eq!(item["filename"], label["filename"]);
        assert!(item.get("caseTitle").is_none());
    }

    // A missing event must not shift subsequent names onto unrelated files.
    query("UPDATE veriq_execution_events SET deleted=1 WHERE attempt_id=? AND sequence_no=2")
        .bind(pk)
        .execute(&mut *tx)
        .await?;
    let unmatched = super::super::artifacts(&mut tx, f.w, run, None, "includeLabels=true")
        .await
        .unwrap();
    let rows = unmatched["items"].as_array().unwrap();
    assert_eq!(rows.len(), 5);
    assert!(rows.iter().all(|row| row.get("filename").is_none()));
    tx.rollback().await?;
    Ok(())
}
