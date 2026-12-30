//! Device credential rotation deliberately spans two authenticated requests. An existing owner stages
//! the digest of its replacement. Presenting the replacement on the presence endpoint proves the client
//! retained the corresponding token before the server retires the old one.
//! Session epoch, credential version and rotation revision have different lifetimes. Epoch fences device
//! ownership, version identifies the active token, and revision orders proposals even if none has been
//! activated.
use super::*;

/// The client sends its last observed counters and the replacement digest. The current bearer still
/// authenticates this request. No replacement secret needs to be returned in a receipt.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Proposal {
    session_epoch: String,
    credential_version: String,
    rotation_revision: String,
    next_token_hash: String,
}

// Counters cross the JSON boundary as decimal strings to preserve integer precision. Requiring the
// canonical spelling also rejects signs and leading zeroes before comparing a replay.
fn counter(text: &str, minimum: i64) -> Result<i64> {
    let value = text.parse::<i64>().map_err(|_| INVALID)?;
    checked(value >= minimum && value.to_string() == text, INVALID)?;
    Ok(value)
}

// The caller has the device row locked. A replayed proposal must match both
// the digest and the revision, even when the first acknowledgement was lost.
/// Stage a replacement without interrupting work that still authenticates with the active token. A retry
/// that lost its response can recover the original revision only while its proposal is still pending.
pub(super) async fn stage(db: &mut Db, r: &Request<'_>, d: &Device) -> Result<Response> {
    let input: Proposal = parse(r.body)?;
    let epoch = counter(&input.session_epoch, 1)?;
    let version = counter(&input.credential_version, 1)?;
    let revision = counter(&input.rotation_revision, 0)?;
    // Reject the current credential as its own replacement. That would leave active lookup unable to
    // distinguish confirmation of a pending credential from ordinary presence.
    let hash = hex::decode(&input.next_token_hash).map_err(|_| INVALID)?;
    checked(
        hash.len() == 32
            && hex::encode(&hash) == input.next_token_hash
            && hash != digest(r.bearer()?),
        INVALID,
    )?;
    checked(epoch == d.epoch, CONFLICT)?;
    let existing = query(
        "SELECT current_version,rotation_revision,pending_hash FROM veriq_runtime_credentials \
            WHERE runtime_id=? AND workspace_id=? FOR UPDATE",
    )
    .bind(d.pk)
    .bind(d.w)
    .fetch_optional(&mut *db)
    .await?;
    // Devices enrolled before the first rotation have no companion row. Their initial version and
    // revision must agree with the defaults advertised by the presence response.
    let (current, serial, pending) = existing.as_ref().map_or((1i64, 0i64, None), |row| {
        (
            row.get("current_version"),
            row.get("rotation_revision"),
            row.get::<Option<Vec<u8>>, _>("pending_hash"),
        )
    });
    checked(version == current, CONFLICT)?;
    let next = revision.checked_add(1).ok_or(INVALID)?;
    // A new proposal names the current serial. A duplicate names the preceding serial and the exact
    // pending digest. A delayed request with an older serial must never displace a newer proposal.
    if serial != next || pending.as_ref() != Some(&hash) {
        checked(revision == serial, CONFLICT)?;
        // An active token already names a runtime on the hot path. Staging the same digest for another
        // runtime would make possession ambiguous during confirmation.
        let used: Option<i64> = query_scalar("SELECT id FROM veriq_runtimes WHERE token_hash=?")
            .bind(&hash)
            .fetch_optional(&mut *db)
            .await?;
        checked(used.is_none(), CONFLICT)?;
        if existing.is_some() {
            query("UPDATE veriq_runtime_credentials SET rotation_revision=?,pending_hash=? WHERE runtime_id=? \
                    AND workspace_id=?")
                .bind(next).bind(hash).bind(d.pk).bind(d.w).execute(&mut *db).await?;
        } else {
            query("INSERT INTO veriq_runtime_credentials (workspace_id,runtime_id,rotation_revision,issued_at,\
                    pending_hash)
             SELECT d.workspace_id,d.id,1,COALESCE(s.consumed_at,d.created_at),? FROM veriq_runtimes d LEFT \
                    JOIN veriq_service_enrollments s ON s.workspace_id=d.workspace_id AND s.runtime_id=d.id \
                    WHERE d.id=?")
                .bind(hash).bind(d.pk).execute(&mut *db).await?;
        }
        audit(db, d.w, &d.did, "device.credential.stage", &d.did, r.rid).await?;
    }
    Ok(response(json!({
        "runtimeId": d.did,
        "sessionEpoch": d.epoch.to_string(),
        "credentialVersion": version.to_string(),
        "rotationRevision": next.to_string(),
        "pending": true
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Heartbeat {
    browser: Option<Health>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Health {
    headless: bool,
    headed_available: bool,
    health: String,
}
/// Report observed browser capabilities and return the server-selected mode. A device can still maintain
/// ownership while switching modes, but an unready browser must not receive a claim.
pub(super) async fn presence(db: &mut Db, d: &Device, body: &[u8]) -> Result<Response> {
    let input: Heartbeat = parse(body)?;
    if let Some(b) = input.browser {
        checked(
            matches!(
                b.health.as_str(),
                "READY" | "LAUNCH_FAILED" | "NO_DISPLAY" | "BROWSER_MISSING"
            ),
            INVALID,
        )?;
        // On later heartbeats preserve the mode chosen by the operator. A READY observation from the
        // previous mode cannot establish that the new browser is usable.
        query("INSERT INTO veriq_runtime_browsers(runtime_id,headless,headed_available,health) VALUES(?,?,?,?) \
                AS incoming ON DUPLICATE KEY UPDATE headed_available=incoming.headed_available,\
                health=IF(veriq_runtime_browsers.headless=incoming.headless,incoming.health,\
                'SWITCHING')")
            .bind(d
                    .pk)
            .bind(b
                    .headless)
            .bind(b
                    .headed_available)
            .bind(b
                    .health)
            .execute(&mut *db).await?;
    }
    let (mode, health) = sqlx::query_as::<_, (i8, String)>(
        "SELECT headless,health FROM veriq_runtime_browsers WHERE runtime_id=?",
    )
    .bind(d.pk)
    .fetch_optional(&mut *db)
    .await?
    .unwrap_or((1, "READY".into()));
    let row=query("SELECT w.public_id,COALESCE(c.current_version,1) AS generation,COALESCE(c.rotation_revision,\
            0) AS serial,
        COALESCE(c.issued_at,s.consumed_at,d.created_at) AS issued_at,UTC_TIMESTAMP(6) AS clock
        FROM veriq_runtimes d JOIN veriq_workspaces w ON w.id=d.workspace_id
        LEFT JOIN veriq_runtime_credentials c ON c.runtime_id=d.id
        LEFT JOIN veriq_service_enrollments s ON s.workspace_id=d.workspace_id AND s.runtime_id=d.id
        WHERE d.id=?").bind(d.pk).fetch_one(db).await?;
    // Advertise rotation before the expiry enforced at authentication. Staging a proposal does not
    // refresh the active token lifetime. Only successful activation resets the issuance time.
    let due = row.get::<PlainDateTime, _>("clock") - row.get::<PlainDateTime, _>("issued_at")
        >= time::Duration::days(60);
    Ok(response(json!({
        "headless": mode==1,
        "browserReady": health=="READY",
        "runtimeId": d.did,
        "workspaceId": row.get::<String,_>("public_id"),
        "quota": d.quota,
        "sessionEpoch": d.epoch.to_string(),
        "engineId": d.engine,
    "credentialVersion": row.get::<i64,_>("generation").to_string(),
        "rotationRevision": row.get::<i64,_>("serial").to_string(),
        "rotationDue": due
    })))
}

// Keep the hot path an indexed lookup by the active hash. A candidate is
// only a hint until we lock its device, then recheck its current state.
/// Authenticate under the runtime lock and retain a shared lock on the containing workspace. Only
/// presence may promote a staged token. Every other operation requires a credential that was already
/// active.
/// The returned row was read before any promotion. Its identity fields describe the locked runtime, but
/// callers needing the new credential version must read the rotation record again.
pub(super) async fn lock(db: &mut Db, r: &Request<'_>, presence: bool) -> Result<MySqlRow> {
    let hash = digest(r.bearer()?);
    // For an initial credential, the service enrollment may supply the issuance time. A rotated
    // credential uses its own activation timestamp. The pending lookup repeats these checks so staging
    // alone cannot extend the life of an expired exchange.
    let select="SELECT d.id,d.workspace_id,d.public_id,d.engine,d.epoch,d.quota,d.owner_hash,d.last_seen,\
            d.token_hash,UTC_TIMESTAMP(6) AS clock
        FROM veriq_runtimes d JOIN veriq_workspaces w ON d.workspace_id=w.id
        LEFT JOIN veriq_runtime_credentials c ON c.runtime_id=d.id
        LEFT JOIN veriq_service_enrollments s ON s.workspace_id=d.workspace_id AND s.runtime_id=d.id
        WHERE d.deleted=0 AND d.enrolled=1 AND w.deleted=0 AND COALESCE(c.deleted,0)=0
        AND (IF(c.current_version>1,c.issued_at,s.consumed_at) IS NULL OR IF(c.current_version>1,c.issued_at,\
            s.consumed_at)>UTC_TIMESTAMP(6)-INTERVAL 90 DAY)";
    let active = format!("{select} AND d.token_hash=? FOR UPDATE OF d FOR SHARE OF w");
    if let Some(row) = query(&active).bind(&hash).fetch_optional(&mut *db).await? {
        return Ok(row);
    }
    checked(presence, UNAUTH)?;
    // Do not lock a rotation record first. The normal stage path locks the runtime before its companion
    // row, and reversing that order here could deadlock concurrent renewals.
    let candidate: Option<i64> =
        query_scalar("SELECT runtime_id FROM veriq_runtime_credentials WHERE pending_hash=?")
            .bind(&hash)
            .fetch_optional(&mut *db)
            .await?;
    let Some(pk) = candidate else {
        // A concurrent confirmation may have committed between lookups.
        return query(&active)
            .bind(hash)
            .fetch_optional(db)
            .await?
            .ok_or(UNAUTH);
    };
    let row = query(&format!(
        "{select} AND d.id=? FOR UPDATE OF d FOR SHARE OF w"
    ))
    .bind(pk)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(UNAUTH)?;
    // A racing confirmation may have finished while this request waited for the runtime. Skip the
    // version increment and audit in that case. Otherwise the conditional write below must still find
    // this exact proposal after taking the lock.
    if row.get::<Vec<u8>, _>("token_hash") != hash {
        let changed=query("UPDATE veriq_runtime_credentials SET current_version=current_version+1,\
                pending_hash=NULL,issued_at=UTC_TIMESTAMP(6) WHERE runtime_id=? AND pending_hash=? AND deleted=0")
            .bind(pk).bind(&hash).execute(&mut *db).await?;
        // A superseded or withdrawn proposal is an authentication failure. Updating the active token
        // after a zero-row change would let a stale holder override the current owner.
        checked(changed.rows_affected() == 1, UNAUTH)?;
        query("UPDATE veriq_runtimes SET token_hash=? WHERE id=?")
            .bind(hash)
            .bind(pk)
            .execute(&mut *db)
            .await?;
        let did = row.get::<String, _>("public_id");
        audit(
            db,
            row.get("workspace_id"),
            &did,
            "device.credential.activate",
            &did,
            r.rid,
        )
        .await?;
    }
    // The caller validates owner and payload before committing any changes.
    Ok(row)
}

#[cfg(test)]
mod tests;
