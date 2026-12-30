//! Append one workspace event and its delivery record on the caller's transaction.
//! The request handler owns the business mutation, its replay decision and the transaction. This crate
//! only couples the durable audit entry to a pending unit of delivery.
//! The caller must roll back the transaction if either insert fails. The temporary-table integration
//! test deliberately rejects the second insert and demonstrates that the first is still visible on the
//! connection until rollback.
//! The inbox consumer later assigns recipient sequence numbers. The event's auto-increment key cannot
//! substitute for that ordering because concurrent transactions can finish out of order.
use sqlx::{MySqlConnection, query};
use uuid::Uuid;

/// Choose the provenance of the request key independently of the event's public identity.
/// A plan operation can have several audit events that belong to the same request. Give each event its
/// own public ID while retaining the request key for correlation. A redemption without an external
/// request key needs fresh values for both columns.
pub enum Keys<'a> {
    /// Use the domain or HTTP request key with a fresh v4 public ID.
    Request(&'a str),
    /// Identity redemption uses two independent database UUIDs.
    Database,
}

/// Append an event for the supplied workspace and enqueue it for delivery in the same transaction.
/// Pass the connection that already holds the authorization and mutation locks. A bare connection in
/// autocommit mode can persist an event without a corresponding outbox row if the second statement
/// fails.
/// The workspace is an internal database ID. The actor and target are audit identifiers selected by the
/// domain. Use stable, non-secret identifiers because these strings are stored verbatim and can appear
/// in an authorized audit view.
/// Choose the operation name deliberately. The inbox consumer checks the operation on the referenced
/// event when deciding whether it should produce a user notification. Enqueueing an event does not
/// promise a notification to every member.
/// A successful return means both statements executed. Only a successful commit by the caller makes the
/// pair visible to other connections. Never acknowledge the user operation or contact an external
/// recipient on the strength of this return value alone.
/// On error, propagate the original database failure and abandon the surrounding unit of work. Check the
/// domain receipt before replaying an operation whose commit response was lost. Calling this function
/// again allocates another event.
/// A service can pass the transaction through a domain operation and then record its effect
/// without returning the connection to the pool.
/// ```no_run
/// use sqlx::{MySql, Transaction};
/// use veriq_audit::{Keys, record};
/// async fn finish_creation(
///     mut tx: Transaction<'_, MySql>,
///     workspace: i64,
///     actor: &str,
///     plan: &str,
///     request: &str,
/// ) -> Result<(), sqlx::Error> {
///     if let Err(reason) = record(
///         &mut tx, workspace, actor, "plan.create", plan, Keys::Request(request)
///     ).await {
///         tx.rollback().await?;
///         return Err(reason);
///     }
///     tx.commit().await
/// }
/// ```
/// The transaction in this example must already contain the authorized plan insert. In the real command
/// the plan and any domain receipt must share the same commit.
pub async fn record(
    db: &mut MySqlConnection,
    workspace: i64,
    actor: &str,
    operation: &str,
    target: &str,
    keys: Keys<'_>,
) -> Result<(), sqlx::Error> {
    // Bind an absent key as SQL NULL so the database generates a distinct UUID for that column. An
    // empty string remains a caller-provided value and would defeat that fallback.
    let (public, key) = match keys {
        Keys::Request(key) => (Some(Uuid::new_v4().to_string()), Some(key)),
        Keys::Database => (None, None),
    };
    // Take the generated numeric ID from this statement's result. A concurrent writer can insert a
    // later event for the same workspace before this connection issues its next statement.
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
    // The consumer follows the event ID back to the immutable audit fields. Copying a second payload
    // here would create another representation to authorize, redact and keep in sync.
    // Use database time for eligibility so a producer with a fast host clock cannot postpone an
    // otherwise ready event on every worker.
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
