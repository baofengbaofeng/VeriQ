//! Non-authoritative client observations. Keep user input out of domain events,
//! delivery hooks and server decisions. Both transports use principal-scoped IDs.
use super::*;
use std::collections::HashSet;
use time::OffsetDateTime;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Batch {
    account_id: Option<Uuid>,
    events: Vec<Event>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Event {
    id: Uuid,
    action: String,
    outcome: String,
    #[serde(with = "veriq_clock")]
    occurred_at: OffsetDateTime,
    workspace_id: Option<Uuid>,
}

pub(super) async fn ingest(
    db: &mut Db,
    r: &Request<'_>,
    uid: i64,
    desktop: bool,
) -> Result<Response> {
    checked(r.query.is_empty(), INVALID)?;
    checked(desktop == r.employee.is_some(), FORBIDDEN)?;
    let mut batch: Batch = parse(r.body)?;
    checked((1..=50).contains(&batch.events.len()), INVALID)?;
    let (source, allowed) = if desktop {
        checked(batch.account_id.is_none(), INVALID)?;
        ("desktop", routes::DESKTOP_ACTIONS)
    } else {
        let actor: String =
            query_scalar("SELECT public_id FROM veriq_accounts WHERE id=? AND deleted=0")
                .bind(uid)
                .fetch_one(&mut *db)
                .await?;
        checked(
            batch.account_id.ok_or(INVALID)?.to_string() == actor,
            CONFLICT,
        )?;
        ("ui", routes::UI_ACTIONS)
    };
    let latest: PlainDateTime = query_scalar("SELECT UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE")
        .fetch_one(&mut *db)
        .await?;
    let mut seen = HashSet::new();
    let mut accepted = Vec::new();
    for event in &batch.events {
        checked(
            seen.insert(event.id)
                && allowed.contains(&event.action.as_str())
                && (!desktop || event.workspace_id.is_none())
                && veriq_clock::plain(event.occurred_at) <= latest
                && event.occurred_at.year() >= 1000
                && event.occurred_at.nanosecond() < 1_000_000_000
                && event.occurred_at.nanosecond().is_multiple_of(1000),
            INVALID,
        )?;
        accepted.push(event.id);
    }
    // Consistent acquisition order even if two browser windows send overlapping batches.
    batch.events.sort_unstable_by_key(|e| e.id);
    for e in batch.events {
        let status = match e.outcome.as_str() {
            "success" => 200,
            "failure" => 400,
            "denied" => 403,
            "aborted" => 499,
            _ => return Err(INVALID),
        };
        let action = format!("{source}.{status}.{}", e.action);
        let occurred = veriq_clock::plain(e.occurred_at);
        let scope = e.workspace_id.map(|id| id.to_string());
        let fingerprint = digest(format!(
            "{action}/{}/{}",
            timestamp(occurred),
            scope.as_deref().unwrap_or_default()
        ));
        let workspace: Option<i64> = if let Some(wid) = scope {
            query_scalar(
                "SELECT w.id FROM veriq_workspaces w JOIN veriq_effective_memberships m ON m.workspace_id=w.id
                WHERE w.public_id=? AND m.account_id=? AND w.deleted=0 AND m.deleted=0 FOR SHARE",
            )
            .bind(wid)
            .bind(uid)
            .fetch_optional(&mut *db)
            .await?
        } else {
            None
        };
        query("INSERT INTO veriq_client_observations(public_id,account_id,workspace_id,source,event_id,action,\
                occurred_at,fingerprint,created_by,updated_by)
            VALUES(?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=veriq_client_observations.id")
            .bind(id()).bind(uid).bind(workspace).bind(source).bind(e.id.to_string()).bind(action)
            .bind(occurred).bind(&fingerprint).bind(uid).bind(uid).execute(&mut *db).await?;
        let saved: Vec<u8> = query_scalar(
            "SELECT fingerprint FROM veriq_client_observations WHERE account_id=? \
                AND source=? AND event_id=? FOR UPDATE",
        )
        .bind(uid)
        .bind(source)
        .bind(e.id.to_string())
        .fetch_one(&mut *db)
        .await?;
        checked(saved == fingerprint, CONFLICT)?;
    }
    Ok(response(json!({"accepted":accepted})))
}
