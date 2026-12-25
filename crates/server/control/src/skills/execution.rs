//! Script acceptance and conditional settlement share one task lifetime.
use super::*;

/// The sandbox future must stay unpolled until the transaction commits.
/// Never expose output if another writer already changed this receipt.
pub(super) async fn run<F: Future<Output = Result<u64>>>(
    commit: impl Future<Output = Result<()>>,
    sandbox: impl Future<Output = Result<String>>,
    settle: impl FnOnce(&'static str) -> F,
) -> Result<String> {
    commit.await?;
    let result = sandbox.await;
    let state = if result.is_ok() { "DONE" } else { "FAILED" };
    checked(settle(state).await? == 1, BUSY)?;
    result
}

/// Only a running script may complete. Context uses are separate receipts.
pub(super) async fn finish(pool: &MySqlPool, key: u64, state: &str) -> Result<u64> {
    let row = query("UPDATE veriq_skill_executions SET state=? WHERE id=? AND state='RUNNING'")
        .bind(state)
        .bind(key)
        .execute(pool)
        .await;
    if row.is_err() {
        // A dropped acknowledgement may hide a committed terminal state.
        // Reconcile only the affected ID, never re-run or release output.
        let confirmed =
            query_scalar::<_, String>("SELECT state FROM veriq_skill_executions WHERE id=?")
                .bind(key)
                .fetch_optional(pool)
                .await
                .ok()
                .flatten()
                .is_some_and(|value| value == state);
        tracing::warn!(target:"veriq",event="skill.settlement_unconfirmed",receipt=key,confirmed);
    }
    Ok(row?.rows_affected())
}

/// A settled receipt does not confer ongoing permission to read script output.
pub(super) async fn release(
    r: &Request<'_>,
    uid: i64,
    wid: &str,
    vid: &str,
    res: Result<String>,
) -> Result<Response> {
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    checked(auth::actor(&mut tx, r).await? == uid, FORBIDDEN)?;
    let current = auth::access(&mut tx, uid, wid).await?;
    version(&mut tx, &current, vid, false).await?;
    checked(current.edit, FORBIDDEN)?;
    Ok(response(json!({"output":res?})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn commit_and_settlement_failures_never_retry_or_release_output() {
        let calls = AtomicUsize::new(0);
        for (commit, writes, expected) in [
            (Err(BUSY), Ok(1), 0),
            (Ok(()), Err(BUSY), 1),
            (Ok(()), Ok(0), 2),
        ] {
            let result = run(
                async { commit },
                async {
                    calls.fetch_add(1, Ordering::Relaxed);
                    Ok("secret".to_owned())
                },
                |_| async { writes },
            )
            .await;
            assert!(result.is_err());
            assert_eq!(calls.load(Ordering::Relaxed), expected);
        }
    }

    #[tokio::test]
    #[ignore = "requires a disposable VERIQ_TEST_DATABASE_URL"]
    async fn receipt_survives_cancelled_waiter() {
        let pool = MySqlPoolOptions::new()
            .max_connections(1)
            .connect(&std::env::var("VERIQ_TEST_DATABASE_URL").unwrap())
            .await
            .unwrap();
        query("CREATE TEMPORARY TABLE veriq_skill_executions(id BIGINT PRIMARY KEY,state VARCHAR(16))")
            .execute(&pool)
            .await
            .unwrap();
        for phase in 0..3 {
            for success in [true, false] {
                let key = phase * 2 + 1 + u64::from(success);
                let mut tx = pool.begin().await.unwrap();
                query("INSERT INTO veriq_skill_executions VALUES (?,'RUNNING')")
                    .bind(key)
                    .execute(&mut *tx)
                    .await
                    .unwrap();
                let barrier = Arc::new(tokio::sync::Barrier::new(2));
                let pause = barrier.clone();
                let calls = Arc::new(AtomicUsize::new(0));
                let count = calls.clone();
                let (done, completed) = tokio::sync::oneshot::channel();
                let db = pool.clone();
                let waiter = tokio::spawn(async move {
                    tokio::spawn(async move {
                        // Pause independently before commit, during the sandbox,
                        // and immediately before the terminal update.
                        let pause = &pause;
                        let gate = |stage| async move {
                            if phase == stage {
                                pause.wait().await;
                                pause.wait().await;
                            }
                        };
                        let result = run(
                            async {
                                gate(0u64).await;
                                tx.commit().await.map_err(Into::into)
                            },
                            async {
                                count.fetch_add(1, Ordering::Relaxed);
                                gate(1).await;
                                if success {
                                    Ok(String::new())
                                } else {
                                    Err(BUSY)
                                }
                            },
                            |state| async move {
                                gate(2).await;
                                finish(&db, key, state).await
                            },
                        )
                        .await;
                        done.send(result.is_ok()).unwrap();
                    })
                    .await
                    .unwrap();
                });
                barrier.wait().await;
                waiter.abort();
                assert!(waiter.await.unwrap_err().is_cancelled());
                barrier.wait().await;
                assert_eq!(completed.await.unwrap(), success);
                assert_eq!(calls.load(Ordering::Relaxed), 1);
                let state: String =
                    query_scalar("SELECT state FROM veriq_skill_executions WHERE id=?")
                        .bind(key)
                        .fetch_one(&pool)
                        .await
                        .unwrap();
                assert_eq!(state, if success { "DONE" } else { "FAILED" });
                assert_eq!(finish(&pool, key, "FAILED").await.unwrap(), 0);
            }
        }
        query("INSERT INTO veriq_skill_executions VALUES (10,'CONTEXT')")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(finish(&pool, 10, "FAILED").await.unwrap(), 0);
    }
}
