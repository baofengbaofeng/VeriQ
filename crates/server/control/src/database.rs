use super::*;

/// Open the primary MySQL pool used by the process. API traffic classes derive their own pools from
/// these options, so session initialization belongs here rather than in an individual request handler.
/// The limit applies to one pool in one process. Include the separate traffic pools and every replica
/// when sizing the database connection budget.
pub async fn database_pool() -> anyhow::Result<MySqlPool> {
    let url = std::env::var("VERIQ_DATABASE_URL")?;
    let pool = MySqlPoolOptions::new()
        .max_connections(pools::Limits::configured()?.api)
        .idle_timeout(Duration::from_secs(300))
        .max_lifetime(Duration::from_secs(1800))
        .acquire_timeout(Duration::from_secs(3))
        // Apply these settings to each new physical connection, including replacements after a
        // disconnect. Executing them only during startup would leave later connections at the server
        // defaults.
        .after_connect(|conn, _| {
            Box::pin(async move {
                // Database timestamps are interpreted as UTC throughout lease and evidence handling.
                // The InnoDB wait limit bounds row-lock waits independently of the SQLx pool
                // acquisition timeout.
                query("SET time_zone='+00:00',innodb_lock_wait_timeout=3")
                    .execute(&mut *conn)
                    .await?;
                // READ COMMITTED gives separate statements separate read views. Queries that promise
                // coherent totals and page contents must obtain both in a single statement or supply a
                // stronger local guarantee.
                query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED")
                    .execute(conn)
                    .await?;
                Ok(())
            })
        })
        .connect(&url)
        .await?;
    Ok(pool)
}
