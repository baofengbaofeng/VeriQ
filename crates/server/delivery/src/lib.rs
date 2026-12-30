//! Opt-in external delivery. Uncertain attempts never re-enter the automatic retry queue.
mod smtp;

use anyhow::{Result, anyhow, ensure};
use hmac::{Hmac, Mac};
use reqwest::{Client, Url, redirect::Policy};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{MySqlPool, Row, query};
use sqlx_mysql::MySqlConnection;
#[cfg(test)]
use std::env;
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};
use time::OffsetDateTime;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(
    tag = "channel",
    rename_all = "UPPERCASE",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Target {
    Webhook {
        workspace_id: Uuid,
        #[serde(with = "veriq_clock")]
        since: OffsetDateTime,
        url: String,
        secret: String,
    },
    Smtp {
        workspace_id: Uuid,
        #[serde(with = "veriq_clock")]
        since: OffsetDateTime,
        host: String,
        port: u16,
        from: String,
        to: String,
        #[serde(default)]
        transport: smtp::Transport,
    },
}

struct Route {
    workspace: Uuid,
    since: OffsetDateTime,
    channel: &'static str,
    fingerprint: Vec<u8>,
}

impl Target {
    // Build a delivery identity before starting any claim. The logical SMTP recipient is the
    // destination mailbox. For a webhook it is the parsed endpoint. Changing transport credentials
    // should not give an already delivered event another identity.
    fn route(&self) -> Result<Route> {
        let invalid = "Invalid notification target";
        let (workspace, since, channel, recipient) = match self {
            Self::Webhook {
                workspace_id,
                since,
                url,
                secret,
            } => {
                let url = Url::parse(url).map_err(|_| anyhow!(invalid))?;
                ensure!(
                    (url.scheme() == "https"
                        || (url.scheme() == "http" && url.host_str() == Some("127.0.0.1")))
                        && url.host_str().is_some()
                        && url.username().is_empty()
                        && url.password().is_none()
                        && url.fragment().is_none()
                        && url.query().is_none()
                        && (32..=512).contains(&secret.len()),
                    invalid
                );
                (*workspace_id, *since, "WEBHOOK", url.to_string())
            }
            Self::Smtp {
                workspace_id,
                since,
                host,
                port,
                from,
                to,
                transport,
            } => {
                ensure!(
                    *port > 0
                        && smtp::valid_host(host)
                        && smtp::mailbox(from)
                        && smtp::mailbox(to)
                        && transport.valid(host),
                    invalid
                );
                (*workspace_id, *since, "SMTP", to.to_owned())
            }
        };
        Ok(Route {
            workspace,
            since,
            channel,
            // The ledger compares a fixed-size recipient key scoped by event and channel. Keep
            // destination details in operator configuration instead of persisting them in delivery
            // receipts.
            fingerprint: Sha256::digest(recipient).to_vec(),
        })
    }

    // Measure the transport call separately from SQL claim and completion time. A transport outcome is
    // provisional until the completion transaction verifies the lease and settings generation.
    async fn send(&self, event: &Notice) -> Outcome {
        let started = std::time::Instant::now();
        let (kind, result) = match self {
            Target::Webhook { url, secret, .. } => ("http", webhook(url, secret, event).await),
            Target::Smtp {
                host,
                port,
                from,
                to,
                transport,
                ..
            } => (
                "smtp",
                smtp::send(host, *port, from, to, event, transport).await,
            ),
        };
        let proc_time = started.elapsed().as_secs_f64();
        if result == Outcome::Sent {
            let tag = if kind == "http" {
                "_com_http_success"
            } else {
                "_com_smtp_success"
            };
            tracing::info!(target:"veriq",tag,event="notification.sent",uri="workspace.notification",proc_time);
        } else {
            let tag = if kind == "http" {
                "_com_http_failure"
            } else {
                "_com_smtp_failure"
            };
            tracing::error!(target:"veriq",tag,event="notification.failed",uri="workspace.notification",
                proc_time,errno=result.name(),errmsg="Notification delivery was not acknowledged");
        }
        result
    }
}

#[derive(Copy, Clone, PartialEq, Eq, Debug)]
enum Outcome {
    Sent,
    Retry,
    Dead,
    Unknown,
}
impl Outcome {
    fn name(self) -> &'static str {
        match self {
            Self::Sent => "SENT",
            Self::Retry => "RETRY",
            Self::Dead => "DEAD",
            Self::Unknown => "UNKNOWN",
        }
    }
}

// Carry only the state needed across the unlocked network operation. The numeric delivery ID and
// attempt counter fence settlement. The public event ID stays stable across attempts so a receiver can
// recognize a replay.
struct Notice {
    id: i64,
    workspace: i64,
    attempt: i32,
    event_id: String,
    body: String,
}

// Send the serialized body exactly as signed. Re-encoding the object between signing and transport
// could change the byte representation even with identical application fields.
async fn webhook(url: &str, secret: &str, event: &Notice) -> Outcome {
    static HTTP: tokio::sync::OnceCell<Client> = tokio::sync::OnceCell::const_new();
    static REQUESTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
    let Ok(_permit) = REQUESTS.try_acquire() else {
        return Outcome::Retry;
    };
    // The worker owns retry accounting. Disable redirects and library retries so one database attempt
    // cannot silently turn into multiple requests or send a signed body to a second destination.
    let Ok(client) = HTTP
        .get_or_try_init(|| async {
            Client::builder()
                .pool_idle_timeout(Duration::from_secs(60))
                .pool_max_idle_per_host(4)
                .redirect(Policy::none())
                .no_proxy()
                .retry(reqwest::retry::never())
                .timeout(Duration::from_secs(15))
                .connect_timeout(Duration::from_secs(5))
                .build()
        })
        .await
    else {
        return Outcome::Retry;
    };
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC supports any key length");
    mac.update(event.body.as_bytes());
    let signature = hex::encode(mac.finalize().into_bytes());
    let response = client
        .post(url)
        .header("content-type", "application/json")
        .header("idempotency-key", &event.event_id)
        .header("x-veriq-signature", format!("sha256={signature}"))
        .body(event.body.clone())
        .send()
        .await;
    match response {
        Ok(mut r) => {
            let status = r.status();
            // Drain only small responses for keep-alive. A stalled or malformed
            // response body cannot change an already acknowledged delivery.
            let _ = tokio::time::timeout(Duration::from_millis(250), async {
                let mut remaining = 8192;
                while let Ok(Some(chunk)) = r.chunk().await {
                    if chunk.len() > remaining {
                        break;
                    }
                    remaining -= chunk.len();
                }
            })
            .await;
            // A server error or explicit rate limit can be retried under the same event key. A redirect
            // is not permission to follow the location, and other non-success statuses end this
            // delivery.
            if status.is_success() {
                Outcome::Sent
            } else if status.is_server_error() || status.as_u16() == 429 {
                Outcome::Retry
            } else {
                Outcome::Dead
            }
        }
        // A connection failure precedes a usable exchange. A later transport failure can hide a
        // successful remote write, so the absence of an HTTP response is not enough to resubmit.
        Err(e) if e.is_connect() => Outcome::Retry,
        Err(_) => Outcome::Unknown,
    }
}

async fn audit(
    db: &mut MySqlConnection,
    workspace: i64,
    id: i64,
    attempt: i32,
    state: &str,
) -> Result<()> {
    query(
        "INSERT INTO veriq_audit_events(workspace_id,public_id,actor,operation,request_key,target)
        VALUES(?,UUID(),'delivery-worker',?,?,?)",
    )
    .bind(workspace)
    .bind(format!("delivery.{state}"))
    .bind(format!("{id}:{attempt}"))
    .bind(id.to_string())
    .execute(db)
    .await?;
    Ok(())
}

// A lost worker can leave a committed claim with no final receipt. Retire one expired claim as
// uncertain and write its audit entry atomically. The normal claim query intentionally excludes that
// state.
async fn expire(pool: &MySqlPool) -> Result<bool> {
    let mut tx = pool.begin().await?;
    let Some(row) = query(
        "SELECT id,workspace_id,attempts FROM veriq_deliveries WHERE state='SENDING'
        AND next_at<=UTC_TIMESTAMP(6) ORDER BY next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED",
    )
    .fetch_optional(&mut *tx)
    .await?
    else {
        return Ok(false);
    };
    let id: i64 = row.get("id");
    query("UPDATE veriq_deliveries SET state='UNKNOWN' WHERE id=?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    audit(
        &mut tx,
        row.get("workspace_id"),
        id,
        row.get("attempts"),
        "UNKNOWN",
    )
    .await?;
    tx.commit().await?;
    Ok(true)
}

// Claim one eligible event for one destination. The internal outbox must already be marked sent. That
// marker records local processing and says nothing about whether this specific recipient has received a
// notification.
async fn claim(pool: &MySqlPool, route: &Route) -> Result<Option<Notice>> {
    // The read-only candidate query does not lock historical events. Recheck eligibility after locking.
    let Some(candidate)=query("SELECT o.id FROM veriq_outbox o JOIN veriq_workspaces w ON w.id=o.workspace_id
        JOIN veriq_audit_events e ON e.workspace_id=w.id AND e.id=o.event_id
        LEFT JOIN veriq_deliveries d ON d.event_id=o.event_id AND d.channel=? AND d.recipient_hash=?
        WHERE w.public_id=? AND w.deleted=0 AND o.deleted=0 AND e.deleted=0 AND o.topic='workspace' AND o.state='SENT'
        AND o.created_at>=? AND (d.id IS NULL OR (d.state='RETRY' AND d.next_at<=UTC_TIMESTAMP(6) AND d.deleted=0))
        ORDER BY o.id LIMIT 1")
        .bind(route.channel).bind(&route.fingerprint).bind(route.workspace.to_string())
        .bind(veriq_clock::plain(route.since)).fetch_optional(pool).await? else {return Ok(None)};
    let mut tx = pool.begin().await?;
    // Another replica may have taken the candidate between discovery and this lock. Skip a contended
    // row to avoid serializing unrelated targets behind it. Revalidate workspace and publication
    // eligibility on the locked path.
    let Some(event)=query("SELECT e.id,e.workspace_id,e.operation,e.public_id FROM veriq_outbox o
        JOIN veriq_workspaces w ON w.id=o.workspace_id JOIN veriq_audit_events e ON e.workspace_id=w.id AND \
            e.id=o.event_id
        WHERE o.id=? AND w.public_id=? AND w.deleted=0 AND e.deleted=0 AND o.deleted=0 AND o.topic='workspace'
        AND o.state='SENT' AND o.created_at>=? FOR UPDATE SKIP LOCKED")
        .bind(candidate.get::<i64,_>("id")).bind(route.workspace.to_string()).bind(veriq_clock::plain(route.since))
        .fetch_optional(&mut *tx).await? else{return Ok(None)};
    let key: i64 = event.get("id");
    let workspace: i64 = event.get("workspace_id");
    let prior = query(
        "SELECT id,attempts FROM veriq_deliveries WHERE event_id=? AND channel=? AND \
            recipient_hash=? FOR UPDATE",
    )
    .bind(key)
    .bind(route.channel)
    .bind(&route.fingerprint)
    .fetch_optional(&mut *tx)
    .await?;
    let (id, attempt) = if let Some(row) = prior {
        let id: i64 = row.get("id");
        // The same timestamp holds a retry deadline while idle and a handoff deadline while sending.
        // Test the earlier state and deadline in the update that grants the new attempt.
        let count=query("UPDATE veriq_deliveries SET attempts=attempts+1,state='SENDING',\
                next_at=UTC_TIMESTAMP(6)+INTERVAL 45 SECOND
            WHERE id=? AND deleted=0 AND state='RETRY' AND attempts<5 AND next_at<=UTC_TIMESTAMP(6)")
            .bind(id).execute(&mut *tx).await?.rows_affected();
        if count != 1 {
            return Ok(None);
        }
        (id, row.get::<i32, _>("attempts") + 1)
    } else {
        let id=query("INSERT INTO veriq_deliveries(workspace_id,event_id,channel,recipient_hash,state,attempts,next_at)
            VALUES(?,?,?,?,'SENDING',1,UTC_TIMESTAMP(6)+INTERVAL 45 SECOND)")
            .bind(workspace)
            .bind(key)
            .bind(route
                .channel)
            .bind(&route
                .fingerprint)
            .execute(&mut *tx).await?
            .last_insert_id();
        (id as i64, 1)
    };
    let event_id = Uuid::parse_str(event.get::<&str, _>("public_id"))?.to_string();
    // Build a minimal outbound projection. The actor, target and request key from the audit record can
    // carry internal identifiers and are not part of this receiver contract.
    let operation: String = event.get("operation");
    let body =
        json!({"workspaceId":route.workspace,"eventId":event_id,"operation":operation}).to_string();
    audit(&mut tx, workspace, id, attempt, "SENDING").await?;
    tx.commit().await?;
    Ok(Some(Notice {
        id,
        workspace,
        attempt,
        event_id,
        body,
    }))
}

// Settle only the claimed attempt. A remote reply that arrives after expiry or after a subsequent claim
// cannot change the durable result and must not create a misleading success audit.
async fn finish(pool: &MySqlPool, n: &Notice, outcome: Outcome) -> Result<()> {
    let mut tx = pool.begin().await?;
    let state = if !veriq_settings::lock_current(&mut tx).await {
        // The remote side may have processed this message. Never retry automatically.
        Outcome::Unknown
    } else if outcome == Outcome::Retry && n.attempt >= 5 {
        Outcome::Dead
    } else {
        outcome
    }
    .name();
    // The first four retryable failures wait five, ten, twenty and forty seconds. The fifth ends the
    // delivery. The database clock makes the due time comparable across different workers.
    let seconds = 5_i64 << (n.attempt - 1);
    let updated = query(
        "UPDATE veriq_deliveries SET state=?,next_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6))
        WHERE id=? AND attempts=? AND state='SENDING' AND next_at>UTC_TIMESTAMP(6)",
    )
    .bind(state)
    .bind(seconds)
    .bind(n.id)
    .bind(n.attempt)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if updated == 1 {
        audit(&mut tx, n.workspace, n.id, n.attempt, state).await?;
    }
    tx.commit().await?;
    Ok(())
}

/// Drain at most one committed event/recipient pair or mark a lost attempt uncertain.
/// No network operation runs inside a database transaction.
pub async fn deliver(pool: &MySqlPool) -> Result<bool> {
    let raw = std::env::var("VERIQ_DELIVERY_TARGETS").unwrap_or_else(|_| "[]".to_owned());
    let targets: Vec<Target> =
        serde_json::from_str(&raw).map_err(|_| anyhow!("Invalid notification configuration"))?;
    process(pool, &targets).await
}

// Check for abandoned handoffs even if all destinations were removed. Configuration errors are returned
// before any network operation, and each successful call consumes at most one claim or expiry.
async fn process(pool: &MySqlPool, targets: &[Target]) -> Result<bool> {
    ensure!(targets.len() <= 64, "Too many delivery targets");
    let routes = targets
        .iter()
        .map(Target::route)
        .collect::<Result<Vec<_>>>()?;
    if expire(pool).await? {
        return Ok(true);
    }
    // Rotate the first candidate so a slow, backlogged workspace cannot starve other recipients.
    static START: AtomicUsize = AtomicUsize::new(0);
    let start = START.fetch_add(1, Ordering::Relaxed);
    for offset in 0..targets.len() {
        let i = start.wrapping_add(offset) % targets.len();
        if let Some(event) = claim(pool, &routes[i]).await? {
            ensure!(veriq_settings::current().await, "Delivery policy changed");
            let outcome = targets[i].send(&event).await;
            finish(pool, &event, outcome).await?;
            return Ok(true);
        }
    }
    Ok(false)
}

/// Operator-only relays for single-use links. Workspace notification targets
/// cannot redirect a link or receive it via a webhook.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IdentityRelay {
    host: String,
    port: u16,
    from: String,
    #[serde(default)]
    transport: smtp::Transport,
}
/// A missing final SMTP reply cannot establish whether the relay accepted the message.
pub enum Handoff {
    Sent,
    Unknown,
}

impl IdentityRelay {
    /// Resolve the operator relay from the current settings snapshot. A missing profile leaves
    /// requests unclaimed. A broken profile must surface as a configuration fault to the worker.
    pub fn configured() -> Result<Option<Self>> {
        let Some(raw) = veriq_settings::profile("SMTP") else {
            return Ok(None);
        };
        Self::from_settings(&raw)
    }
    /// Validate the envelope sender and transport before any link is issued. Never include the
    /// serialized profile in diagnostics because it may carry authentication material.
    pub fn from_settings(raw: &str) -> Result<Option<Self>> {
        let relay: Self =
            serde_json::from_str(raw).map_err(|_| anyhow!("Invalid identity relay"))?;
        ensure!(
            relay.port > 0
                && smtp::valid_host(&relay.host)
                && smtp::mailbox(&relay.from)
                && relay.transport.valid(&relay.host),
            "Invalid identity relay"
        );
        Ok(Some(relay))
    }
    /// Return ambiguous acceptance separately so callers never automatically resend a credential.
    pub async fn send(&self, to: &str, link: &str) -> Result<Handoff> {
        ensure!(veriq_settings::current().await, "Mail policy changed");
        self.deliver_link(
            to,
            link,
            "VeriQ password reset",
            "Reset your VeriQ password within 15 minutes.",
            "account.recovery",
        )
        .await
    }
    /// Invitation callers may report successful delivery only after relay acknowledgement.
    /// The invitation workflow owns further action when the receiver cannot confirm acceptance.
    pub async fn invite(&self, to: &str, link: &str) -> Result<()> {
        ensure!(veriq_settings::current().await, "Mail policy changed");
        self.deliver_link(
            to,
            link,
            "VeriQ workspace invitation",
            "Join the VeriQ workspace within seven days.",
            "workspace.invitation",
        )
        .await
        .and_then(|outcome| match outcome {
            Handoff::Sent => Ok(()),
            Handoff::Unknown => Err(anyhow!("Identity delivery was not acknowledged")),
        })
    }
    async fn deliver_link(
        &self,
        to: &str,
        link: &str,
        subject: &'static str,
        instruction: &str,
        uri: &str,
    ) -> Result<Handoff> {
        ensure!(
            smtp::mailbox(to) && link.len() <= 900 && !link.chars().any(char::is_control),
            "Invalid identity mail"
        );
        let event = Uuid::new_v4().to_string();
        let body = zeroize::Zeroizing::new(format!(
            "{instruction}\r\n{link}\r\nIf you did not request this message, you can ignore it."
        ));
        let mail = smtp::Mail {
            workspace: None,
            event_id: &event,
            subject,
            body: &body,
        };
        let started = std::time::Instant::now();
        let outcome = smtp::send_mail(
            &self.host,
            self.port,
            &self.from,
            to,
            &mail,
            &self.transport,
        )
        .await;
        let proc_time = started.elapsed().as_secs_f64();
        if outcome != Outcome::Sent {
            tracing::error!(
                target: "veriq",
                tag="_com_smtp_failure",
                event="identity.delivery_failed",
                uri,
                proc_time,
                errno=outcome.name(),
                errmsg="Identity delivery was not acknowledged"
            );
            // Preserve the distinction between an explicit refusal and lost acceptance for account
            // recovery. The caller can invalidate an unsent link, but invalidating a possibly delivered
            // one would strand the recipient.
            if outcome == Outcome::Unknown {
                return Ok(Handoff::Unknown);
            }
            return Err(anyhow!("Identity delivery was not acknowledged"));
        }
        tracing::info!(target:"veriq",tag="_com_smtp_success",event="identity.sent",uri,proc_time);
        Ok(Handoff::Sent)
    }
}

#[cfg(test)]
mod tests;
