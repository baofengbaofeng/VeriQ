use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Proposal {
    session_epoch: String,
    credential_version: String,
    rotation_revision: String,
    next_token_hash: String,
}

fn counter(text: &str, minimum: i64) -> Result<i64> {
    let value = text.parse::<i64>().map_err(|_| INVALID)?;
    checked(value >= minimum && value.to_string() == text, INVALID)?;
    Ok(value)
}

// The caller has the device row locked. A replayed proposal must match both
// the digest and the revision, even when the first acknowledgement was lost.
pub(super) async fn stage(db: &mut Db, r: &Request<'_>, d: &Device) -> Result<Response> {
    let input: Proposal = parse(r.body)?;
    let epoch = counter(&input.session_epoch, 1)?;
    let version = counter(&input.credential_version, 1)?;
    let revision = counter(&input.rotation_revision, 0)?;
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
    let (current, serial, pending) = existing.as_ref().map_or((1i64, 0i64, None), |row| {
        (
            row.get("current_version"),
            row.get("rotation_revision"),
            row.get::<Option<Vec<u8>>, _>("pending_hash"),
        )
    });
    checked(version == current, CONFLICT)?;
    let next = revision.checked_add(1).ok_or(INVALID)?;
    if serial != next || pending.as_ref() != Some(&hash) {
        checked(revision == serial, CONFLICT)?;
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
pub(super) async fn lock(db: &mut Db, r: &Request<'_>, presence: bool) -> Result<MySqlRow> {
    let hash = digest(r.bearer()?);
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
    if row.get::<Vec<u8>, _>("token_hash") != hash {
        let changed=query("UPDATE veriq_runtime_credentials SET current_version=current_version+1,\
                pending_hash=NULL,issued_at=UTC_TIMESTAMP(6) WHERE runtime_id=? AND pending_hash=? AND deleted=0")
            .bind(pk).bind(&hash).execute(&mut *db).await?;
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
