use super::*;

pub async fn database_pool() -> anyhow::Result<MySqlPool> {
    let url = std::env::var("VERIQ_DATABASE_URL")?;
    let pool = MySqlPoolOptions::new()
        .max_connections(pools::Limits::configured()?.api)
        .idle_timeout(Duration::from_secs(300))
        .max_lifetime(Duration::from_secs(1800))
        .acquire_timeout(Duration::from_secs(3))
        .after_connect(|conn, _| {
            Box::pin(async move {
                query("SET time_zone='+00:00',innodb_lock_wait_timeout=3")
                    .execute(&mut *conn)
                    .await?;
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
