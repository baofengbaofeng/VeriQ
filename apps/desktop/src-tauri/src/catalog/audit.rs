//! Local receipts are scoped by control origin and employee. Only fixed
//! action categories and outcomes are stored. No renderer payload is logged.
use super::*;
use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};

async fn open(host: &Host) -> Result<SqliteConnection> {
    connection::verify_profile(&host.profile)?;
    let path = host.profile.join("desktop-audit.sqlite");
    match recording::private_file(&path) {
        Ok(f) => f.sync_all().map_err(|_| STORAGE)?,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(STORAGE),
    }
    private(&path)?;
    for suffix in ["-journal", "-shm", "-wal"] {
        let side = host.profile.join(format!("desktop-audit.sqlite{suffix}"));
        match side.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            _ => {
                private(&side)?;
            }
        }
    }
    let opts = SqliteConnectOptions::new()
        .filename(path)
        .pragma("trusted_schema", "OFF")
        .pragma("temp_store", "MEMORY");
    let mut db = SqliteConnection::connect_with(&opts)
        .await
        .map_err(|_| STORAGE)?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, occurred TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)),
        action TEXT NOT NULL CHECK(action IN ('localAgentRead','localAgentWrite','select')),
        outcome TEXT NOT NULL CHECK(outcome IN ('success','failure','denied','aborted')))",
    )
    .execute(&mut db)
    .await
    .map_err(|_| STORAGE)?;
    Ok(db)
}

fn scope(host: &Host, user: &str) -> String {
    hex::encode(Sha256::digest(json!([host.origin, user]).to_string()))
}

pub(crate) async fn audit(host: &Host, action: &str, outcome: &str) -> Result<()> {
    let category = match action {
        "select" => "select",
        "bundlePage" | "source" | "readResource" | "credentials" => "localAgentRead",
        "download"
        | "clearBundle"
        | "run"
        | "cancel"
        | "upload"
        | "setCredential"
        | "removeCredential"
        | "migrateCredentials"
        | "recoverCredentialInitialization" => "localAgentWrite",
        _ => return Err(INVALID),
    };
    let mut db = open(host).await?;
    let owner = scope(host, &host.binding.user);
    let now = OffsetDateTime::now_utc();
    let time = now
        .replace_microsecond(now.microsecond())
        .map_err(|_| STORAGE)?;
    sqlx::query("INSERT INTO events(id,owner,occurred,action,outcome) VALUES(?,?,?,?,?)")
        .bind(Uuid::new_v4().to_string())
        .bind(&owner)
        .bind(veriq_clock::stamp(time))
        .bind(category)
        .bind(outcome)
        .execute(&mut db)
        .await
        .map_err(|_| STORAGE)?;
    // Failed delivery stays pending. Retrying the original operation would
    // duplicate its side effects. Replay only the principal-scoped receipts.
    let _ = deliver(host, &mut db, &owner).await;
    Ok(())
}

async fn deliver(host: &Host, db: &mut SqliteConnection, owner: &str) -> Result<()> {
    let rows:Vec<(String,String,String,String)> = sqlx::query_as(
        "SELECT id,action,outcome,occurred FROM events WHERE owner=? AND delivered=0 ORDER BY occurred,id LIMIT 50")
        .bind(owner).fetch_all(&mut *db).await.map_err(|_|STORAGE)?;
    let events:Vec<Value> = rows.iter().map(|(id,action,outcome,occurred)|
        json!({"id":id,"action":action,"outcome":outcome,"occurredAt":occurred})).collect();
    if events.is_empty() {
        return Ok(());
    }
    let request = host
        .client
        .post(format!("{}/api/v1/audit/desktop-events", host.origin))
        .timeout(std::time::Duration::from_millis(700))
        .json(&json!({"events":events}));
    let response = host.send(request).await?;
    let accepted = response["accepted"].as_array().ok_or("INVALID_RESPONSE")?;
    let mut tx = db.begin().await.map_err(|_| STORAGE)?;
    for (id, _, _, _) in rows {
        if accepted.iter().any(|x| x == &id) {
            sqlx::query("UPDATE events SET delivered=1 WHERE id=? AND owner=?")
                .bind(&id)
                .bind(owner)
                .execute(&mut *tx)
                .await
                .map_err(|_| STORAGE)?;
        }
    }
    tx.commit().await.map_err(|_| STORAGE)?;
    Ok(())
}

pub(super) async fn page(host: &Host, user: &str, q: &Value) -> Result<Value> {
    let page = query::Page::parse(q, &[], &["createdAt", "outcome", "delivered"])?;
    let mut order = vec![];
    for (field, desc) in &page.order {
        let key = match field.as_str() {
            "createdAt" => "occurred",
            "outcome" => "outcome",
            "delivered" => "delivered",
            _ => return Err(INVALID),
        };
        order.push(format!("{key} {}", if *desc { "DESC" } else { "ASC" }));
    }
    order.push("occurred DESC, id DESC".into());
    let owner = scope(host, user);
    let mut db = open(host).await?;
    let mut tx = db.begin().await.map_err(|_| STORAGE)?;
    let filter =
        "FROM events WHERE owner=? AND instr(lower(action || ' ' || outcome || ' ' || id),?)>0";
    let total: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) {filter}"))
        .bind(&owner)
        .bind(&page.needle)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| STORAGE)?;
    let rows: Vec<(String, String, String, String, bool)> = sqlx::query_as(&format!(
        "SELECT id,action,outcome,occurred,delivered {filter} ORDER BY {} LIMIT ? OFFSET ?",
        order.join(",")
    ))
    .bind(owner)
    .bind(&page.needle)
    .bind(page.size as i64)
    .bind(page.offset() as i64)
    .fetch_all(&mut *tx)
    .await
    .map_err(|_| STORAGE)?;
    tx.commit().await.map_err(|_| STORAGE)?;
    let items = rows.into_iter().map(|(id,action,outcome,occurred,delivered)|json!({"id":id,"action":action,"outcome":outcome,"occurredAt":occurred,"delivery":if delivered {"delivered"} else {"pending"}})).collect();
    Ok(page.result(items, total as usize))
}
