//! Append one workspace event and its delivery record on the caller's transaction.
use sqlx::{MySqlConnection, query};
use uuid::Uuid;

pub enum Keys<'a> {
    /// Use the domain or HTTP request key with a fresh v4 public ID.
    Request(&'a str),
    /// Identity redemption uses two independent database UUIDs.
    Database,
}

pub async fn record(
    db: &mut MySqlConnection,
    workspace: i64,
    actor: &str,
    operation: &str,
    target: &str,
    keys: Keys<'_>,
) -> Result<(), sqlx::Error> {
    let (public, key) = match keys {
        Keys::Request(key) => (Some(Uuid::new_v4().to_string()), Some(key)),
        Keys::Database => (None, None),
    };
    let event = query(
        "INSERT INTO veriq_audit_events(public_id,workspace_id,actor,operation,target,request_key)
         VALUES(COALESCE(?,UUID()),?,?,?,?,COALESCE(?,UUID()))",
    )
    .bind(public)
    .bind(workspace)
    .bind(actor)
    .bind(operation)
    .bind(target)
    .bind(key)
    .execute(&mut *db)
    .await?
    .last_insert_id();
    query(
        "INSERT INTO veriq_outbox(workspace_id,event_id,topic,state,next_at)
         VALUES(?,?,'workspace','PENDING',UTC_TIMESTAMP(6))",
    )
    .bind(workspace)
    .bind(event)
    .execute(db)
    .await?;
    Ok(())
}
