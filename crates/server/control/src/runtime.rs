//! Control-plane admission and settlement for runtime devices.
//! Presence establishes which process may act for a device. A claim reserves capacity for one attempt,
//! activation permits execution, and a verified stop returns capacity before evidence settlement. None
//! of those transitions substitutes for the next one.
//! The session epoch fences device identity, the job fence separates retries, and the lease token proves
//! possession of an individual assignment. A new attempt for the same job must never accept the previous
//! attempt's events, credentials or stop evidence.
//! When diagnosing a lost response, identify the relevant receipt first. A claim can replace a lease
//! token under strict conditions. A stop consumes capacity reservations exactly once. A completion
//! replay compares the submitted manifest and outcome without rerunning settlement.
mod credentials;
mod datasets;
use super::protocol::Claim;
use super::*;
use subtle::ConstantTimeEq;
/// Authenticated device state scoped to the transaction holding the runtime row. Carrying a copy across
/// a network operation does not keep ownership alive. Re-resolve the device before a later mutation.
pub(super) struct Device {
    engine: String,
    pub pk: i64,
    pub w: i64,
    pub did: String,
    epoch: i64,
    quota: i32,
}
/// Require an existing, recent owner without refreshing its presence. Requests for data or evidence must
/// not keep a disconnected agent alive on their own.
pub(super) async fn device(db: &mut Db, r: &Request<'_>) -> Result<Device> {
    resolve_device(db, r, false).await
}
/// Distinguish a process restart from another request by the current agent. Only presence can acquire a
/// stale owner slot. Ordinary traffic from a displaced instance receives SESSION_LOST even when its
/// bearer still identifies the same runtime.
async fn resolve_device(db: &mut Db, r: &Request<'_>, presence: bool) -> Result<Device> {
    // Keep agent ownership exclusive per runtime. Independent devices may share the
    // workspace lock, while retiring the workspace still waits for both transactions.
    let row = credentials::lock(db, r, presence).await?;
    let instance = Uuid::parse_str(header(r.headers, "x-veriq-instance").ok_or(UNAUTH)?)
        .map_err(|_| INVALID)?;
    let owner = digest(instance.as_bytes());
    let current = row.get::<Option<Vec<u8>>, _>("owner_hash");
    // Use the server time read alongside the device heartbeat. This short ownership window is
    // independent of the longer attempt lease and cannot settle an outstanding attempt.
    let recent = row
        .get::<Option<PlainDateTime>, _>("last_seen")
        .is_some_and(|t| row.get::<PlainDateTime, _>("clock") - t < time::Duration::seconds(15));
    if presence {
        checked(
            !recent || current.as_ref() == Some(&owner),
            Fault(409, "DEVICE_BUSY"),
        )?;
        query("UPDATE veriq_runtimes SET owner_hash=?,last_seen=UTC_TIMESTAMP(6) WHERE id=?")
            .bind(owner)
            .bind(row.get::<i64, _>("id"))
            .execute(db)
            .await?;
    } else {
        checked(
            current.as_ref() == Some(&owner) && recent,
            Fault(409, "SESSION_LOST"),
        )?;
    }

    Ok(Device {
        pk: row.get("id"),
        engine: row.get("engine"),
        w: row.get("workspace_id"),
        did: row.get("public_id"),
        epoch: row.get("epoch"),
        quota: row.get("quota"),
    })
}
/// Run a runtime command inside its authorization transaction. Return the response only after commit so
/// a caller never receives a usable secret or receipt for a rolled-back decision.
pub(super) async fn dispatch(r: &Request<'_>, p: &[&str]) -> Result<Response> {
    checked(r.method == "POST", MISSING)?;
    let mut tx = r.app.pool.begin().await?;
    if p == ["enroll"] {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields, rename_all = "camelCase")]
        struct Grant {
            enrollment_token: String,
        }
        let input: Grant = parse(r.body)?;
        let token = secret();
        let key = input.enrollment_token;
        checked(
            key.len() == 64
                && key
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            FORBIDDEN,
        )?;
        // Bind redemption to the issuing membership revision as well as the one-time token. A
        // still-valid token must fail after a role change, account suspension or workspace retirement.
        let revision = i64::from_str_radix(&key[..16], 16).map_err(|_| FORBIDDEN)?;
        let grant=query(
            "SELECT d.id,d.public_id,d.workspace_id FROM veriq_runtimes d
             JOIN veriq_workspaces w ON w.id=d.workspace_id AND w.deleted=0
             JOIN veriq_device_permissions p ON p.workspace_id=d.workspace_id AND p.runtime_id=d.id AND p.deleted=0
             JOIN veriq_accounts u ON u.id=p.owner_id AND u.deleted=0
             JOIN veriq_effective_memberships m ON m.workspace_id=d.workspace_id AND m.account_id=u.id AND m.deleted=0
             WHERE d.token_hash=? AND d.enrolled=0 AND d.deleted=0 AND d.created_at>UTC_TIMESTAMP(6)-INTERVAL 15 MINUTE
               AND m.revision=? AND JSON_CONTAINS(m.permissions,JSON_QUOTE('manage_environment'))
               AND NOT EXISTS(SELECT 1 FROM veriq_account_security s WHERE s.account_id=u.id AND s.disabled=1 FOR SHARE)
             FOR UPDATE")
            .bind(digest(key)).bind(revision).fetch_optional(&mut *tx).await?.ok_or(FORBIDDEN)?;
        // Replace the enrollment digest in the same transaction as the audit event. Once committed, the
        // enrollment grant cannot be exchanged a second time to recover a lost plaintext response.
        query("UPDATE veriq_runtimes SET token_hash=?,enrolled=1 WHERE id=?")
            .bind(digest(&token))
            .bind(grant.get::<i64, _>("id"))
            .execute(&mut *tx)
            .await?;
        let did: String = grant.get("public_id");
        audit(
            &mut tx,
            grant.get("workspace_id"),
            &did,
            "device.enroll",
            &did,
            r.rid,
        )
        .await?;
        tx.commit().await?;
        return Ok(response(json!({"token":token,"runtimeId":did})));
    }
    let d = resolve_device(&mut tx, r, p == ["presence"]).await?;
    let result = match p {
        ["presence"] => credentials::presence(&mut tx, &d, r.body).await?,
        ["session", "renew"] => credentials::stage(&mut tx, r, &d).await?,
        ["claims"] => claim(&mut tx, r, &d).await?,
        // Dataset access has its own authorization and read lifecycle. Release the routing transaction
        // before crossing that boundary so a slow reader cannot monopolize the device lock.
        ["attempts", aid, "datasets"] => {
            tx.commit().await?;
            return datasets::read(r, aid).await;
        }
        ["attempts", aid, "activate"] => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Activation {
                session_epoch: String,
                fencing_token: String,
                lease_token: String,
            }
            let input: Activation = parse(r.body)?;
            checked(input.session_epoch == d.epoch.to_string(), CONFLICT)?;
            let row = attempt(
                &mut tx,
                &d,
                aid,
                &input.fencing_token,
                Some(&input.lease_token),
            )
            .await?;
            checked(
                active(&row)
                    && row.get::<String, _>("phase") == "CLAIMED"
                    && row.get::<i8, _>("cancel") == 0,
                CONFLICT,
            )?;
            let pk = row.get::<i64, _>("id");
            permitted(&mut tx, pk, false).await?;
            let mut sources = evidence::attempts::snapshot(&mut tx, d.w).await?;
            if sources.is_empty() {
                lifecycle(&mut tx, r, &d, aid, "activate").await?
            } else {
                tx.commit().await?;
                // Preparing evidence sources can touch external storage. Commit the read-side
                // transaction first, then place a deadline on that work. No execution authority has
                // been granted at this point.
                let dirs = tokio::time::timeout(
                    Duration::from_secs(20),
                    evidence::attempts::prepare(d.w, &mut sources),
                )
                .await
                .map_err(|_| BUSY)??;
                tx = r.app.pool.begin().await?;
                // The owner, workspace, lease or permissions may have changed during preparation. Match
                // the device binding here and re-enter normal activation checks before attaching any
                // prepared sources.
                let current = device(&mut tx, r).await?;
                checked(
                    current.pk == d.pk && current.w == d.w && current.epoch == d.epoch,
                    CONFLICT,
                )?;
                let result = lifecycle(&mut tx, r, &current, aid, "activate").await?;
                evidence::attempts::attach(&mut tx, d.w, pk, sources, &dirs).await?;
                tx.commit().await?;
                // Dropping the response after a successful commit leaves only a recoverable intent.
                if !dirs.is_empty() {
                    let _ = tokio::task::spawn_blocking(move || {
                        for dir in dirs {
                            dir.committed();
                        }
                    })
                    .await;
                }
                return Ok(result);
            }
        }
        ["attempts", aid, op] => lifecycle(&mut tx, r, &d, aid, op).await?,
        ["offline"] => offline(&mut tx, r, &d).await?,
        _ => return Err(MISSING),
    };
    tx.commit().await?;
    Ok(result)
}
// Separate a limit shared by all candidates from contention on individual resources. Only the latter
// can be bypassed by looking at later jobs in this scan.
enum Capacity {
    CommonLimit,
    PageBlocked,
    Available(usize, Vec<i64>),
}

// All candidates share the first four limits. Acquire them once in canonical
// order and retain the locks through the attempt, audit and receipt writes.
async fn select_capacity(
    db: &mut Db,
    d: &Device,
    candidates: &[Option<String>],
) -> Result<Capacity> {
    use std::collections::BTreeMap;
    if candidates.is_empty() {
        return Ok(Capacity::PageBlocked);
    }
    // Numeric prefixes define one lock order for global browser capacity, workspace quota, device quota
    // and the default workspace pool. Resource-specific pools follow those four locks.
    let common = [
        (String::from("0:browser"), 4),
        (format!("1:{}", d.w), 2),
        (format!("2:{}", d.did), d.quota),
        (format!("3:{}:default", d.w), 2),
    ];
    // INSERT ... ON DUPLICATE locks each existing row exclusively, in VALUES
    // order. Never replace ceilings set by the administrator.
    let mut init = sqlx::QueryBuilder::<sqlx::MySql>::new(
        "INSERT INTO veriq_capacity_pools(pool_key,ceiling) ",
    );
    init.push_values(&common, |mut row, (key, default)| {
        row.push_bind(key).push_bind(*default);
    });
    init.push(" ON DUPLICATE KEY UPDATE id=id")
        .build()
        .execute(&mut *db)
        .await?;
    let pools: Vec<i64> = query_scalar(
        "SELECT id FROM veriq_capacity_pools
        WHERE pool_key IN (?,?,?,?) AND occupied<ceiling AND frozen=0 AND deleted=0
        ORDER BY pool_key FOR UPDATE",
    )
    .bind(&common[0].0)
    .bind(&common[1].0)
    .bind(&common[2].0)
    .bind(&common[3].0)
    .fetch_all(&mut *db)
    .await?;
    // A missing, frozen or saturated shared pool blocks the whole set. Returning a partial list here
    // would make reservation accounting understate actual execution.
    if pools.len() != common.len() {
        return Ok(Capacity::CommonLimit);
    }

    // Nothing after the first unrestricted candidate can win. Lock the
    // remaining distinct resource keys in stable order, independent of job order.
    let mut resources = BTreeMap::new();
    for key in candidates {
        let Some(key) = key else { break };
        resources.insert(key, None);
    }
    if !resources.is_empty() {
        let keys: Vec<_> = resources.keys().map(|name| format!("4:{name}")).collect();
        let mut insert = sqlx::QueryBuilder::<sqlx::MySql>::new(
            "INSERT INTO veriq_capacity_pools(pool_key,ceiling) ",
        );
        insert.push_values(&keys, |mut row, key| {
            row.push_bind(key).push("1");
        });
        insert
            .push(" ON DUPLICATE KEY UPDATE id=id")
            .build()
            .execute(&mut *db)
            .await?;
        // Use MySQL's pool_key collation for matching, even if two input strings
        // have different Unicode representations. A blocked key yields NULL.
        let available: Vec<Option<i64>> = query_scalar(
            "SELECT p.id FROM JSON_TABLE(?, '$[*]' COLUMNS (
              position_id FOR ORDINALITY,
              name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs PATH '$'
             )) AS candidates
             LEFT JOIN veriq_capacity_pools p ON p.pool_key=candidates.name AND p.occupied<p.ceiling
               AND p.frozen=0 AND p.deleted=0
             ORDER BY candidates.position_id FOR UPDATE OF p",
        )
        .bind(sqlx::types::Json(keys))
        .fetch_all(&mut *db)
        .await?;
        checked(available.len() == resources.len(), CONFLICT)?;
        for (slot, id) in resources.values_mut().zip(available) {
            *slot = id;
        }
    }
    let mut pools = pools;
    // The map orders locks, but job order decides the winner. Revisit the original slice to avoid
    // giving a lexicographically earlier resource priority over a job waiting longer.
    for (i, candidate) in candidates.iter().enumerate() {
        if let Some(key) = candidate {
            let Some(pk) = resources[key] else { continue };
            pools.push(pk);
        }
        return Ok(Capacity::Available(i, pools));
    }
    Ok(Capacity::PageBlocked)
}

/// Convert the selected limits into one durable reservation per pool. Call this in the transaction that
/// creates the attempt. The stop path uses these rows even if quotas or resource assignments later
/// change.
async fn hold_capacity(db: &mut Db, w: i64, attempt: i64, pools: &[i64]) -> Result<()> {
    checked(matches!(pools.len(), 4 | 5), CONFLICT)?;
    let mut update = sqlx::QueryBuilder::<sqlx::MySql>::new(
        "UPDATE veriq_capacity_pools SET occupied=occupied+1 WHERE occupied<ceiling AND frozen=0 AND deleted=0 \
                AND id IN (",
    );
    let mut list = update.separated(",");
    for id in pools {
        list.push_bind(*id);
    }
    let changed = update.push(")").build().execute(&mut *db).await?;
    // The update can succeed for a strict subset. Reject duplicate pool IDs and newly unavailable slots
    // by checking the exact count, then let the caller roll back every increment on conflict.
    checked(changed.rows_affected() == pools.len() as u64, CONFLICT)?;
    let mut insert = sqlx::QueryBuilder::<sqlx::MySql>::new(
        "INSERT INTO veriq_capacity_reservations(workspace_id,attempt_id,pool_id,state) ",
    );
    insert.push_values(pools, |mut row, pk| {
        row.push_bind(w)
            .push_bind(attempt)
            .push_bind(*pk)
            .push("'HELD'");
    });
    insert.build().execute(&mut *db).await?;
    Ok(())
}

// The device row is already locked. Each capability combination advances
// independently, and a replay bypasses this scan and leaves progress intact.
async fn next_job(
    db: &mut Db,
    d: &Device,
    level: i8,
    editor: bool,
) -> Result<Option<(MySqlRow, Vec<i64>)>> {
    // Keep the isolation and editor capabilities in the cursor key. An agent that switches capabilities
    // must not inherit a scan position that skipped jobs it can now run.
    let previous: (i64, i64) = sqlx::query_as(
        "SELECT after_job,through_job FROM veriq_claim_progress
         WHERE workspace_id=? AND runtime_id=? AND isolation_level=? AND editor_enabled=?",
    )
    .bind(d.w)
    .bind(d.pk)
    .bind(level)
    .bind(editor)
    .fetch_optional(&mut *db)
    .await?
    .unwrap_or_default();

    // A fixed upper bound guarantees a return to earlier jobs even while new
    // jobs arrive. A disappeared tail simply ends this pass on an empty page.
    let (after, mut through) = previous;
    if through == 0 {
        let Some(last) = query_scalar(
            "SELECT id FROM veriq_jobs WHERE workspace_id=? AND state='QUEUED' ORDER BY id DESC LIMIT 1",
        )
        .bind(d.w)
        .fetch_optional(&mut *db)
        .await?
        else {
            return Ok(None);
        };
        through = last;
    }

    // Bound discovery before the permission joins. Only these primary keys
    // can be locked, even if every candidate is ineligible or already locked.
    let page: Vec<i64> = query_scalar(
        "SELECT id FROM veriq_jobs WHERE workspace_id=? AND state='QUEUED' AND id>? AND id<=?
         ORDER BY id LIMIT 100",
    )
    .bind(d.w)
    .bind(after)
    .bind(through)
    .fetch_all(&mut *db)
    .await?;
    let mut jobs = query(
        "SELECT j.id,j.fence,COALESCE(p.resource_key,tr.resource_key) AS resource_key
         FROM JSON_TABLE(?, '$[*]' COLUMNS(job_id BIGINT PATH '$')) AS page_ids
         STRAIGHT_JOIN veriq_jobs j FORCE INDEX (PRIMARY) ON j.id=page_ids.job_id
         LEFT JOIN veriq_publications p ON p.workspace_id=j.workspace_id AND p.id=j.publication_id
         LEFT JOIN veriq_draft_trials tr ON tr.workspace_id=j.workspace_id AND tr.run_id=j.run_id
             AND j.debug=1 AND j.publication_id IS NULL AND tr.deleted=0
         WHERE j.workspace_id=? AND j.minimum_isolation<=? AND j.state='QUEUED'
             AND COALESCE(p.engine,tr.engine)=? AND (p.deleted=0 OR (tr.runtime_id=? AND tr.cancelled=0))
             AND NOT EXISTS(
                 SELECT 1 FROM veriq_console_triggers route WHERE route.workspace_id=j.workspace_id AND \
                route.run_id=j.run_id
                     AND (route.cancelled=1 OR route.deleted=1 OR NOT JSON_CONTAINS(route.devices,JSON_QUOTE(?))
                         OR EXISTS(
                             SELECT 1 FROM veriq_console_triggers earlier JOIN veriq_jobs prev
                                 ON prev.run_id=earlier.run_id AND prev.workspace_id=earlier.workspace_id
                             WHERE earlier.workspace_id=route.workspace_id AND earlier.plan_id=route.plan_id
                                 AND earlier.id<route.id AND prev.state NOT IN ('CLOSED','SKIPPED'))))
             AND EXISTS (
                 SELECT 1 FROM veriq_device_permissions dp
                 LEFT JOIN veriq_execution_delegations gd ON gd.workspace_id=dp.workspace_id AND gd.run_id=j.run_id
                 LEFT JOIN veriq_execution_tokens gt ON gt.workspace_id=gd.workspace_id AND gt.id=gd.token_id
                 LEFT JOIN veriq_service_accounts gs ON gs.workspace_id=gd.workspace_id AND gs.id=gt.service_id
                 JOIN veriq_effective_memberships m ON m.workspace_id=dp.workspace_id
                     AND m.account_id=COALESCE(gt.created_by,j.created_by) AND m.deleted=0
                     AND JSON_CONTAINS(m.permissions,JSON_QUOTE('execute'))
                     AND (j.debug=0 OR JSON_CONTAINS(m.permissions,JSON_QUOTE('edit')))
                     AND (gd.id IS NULL OR (
                         gd.deleted=0 AND gt.deleted=0 AND gs.account_id=j.created_by AND gs.disabled=0 AND \
                gs.deleted=0
                         AND gt.expires_at>UTC_TIMESTAMP(6) AND gt.issuer_revision=m.revision
                         AND JSON_CONTAINS(m.permissions,JSON_QUOTE('manage_workspace'))
                         AND EXISTS(
                             SELECT 1 FROM veriq_accounts issuer WHERE issuer.id=gt.created_by AND issuer.deleted=0
                                 AND NOT EXISTS(
                                     SELECT 1 FROM veriq_account_security iss
                                     WHERE iss.account_id=issuer.id AND iss.disabled=1))))
                 JOIN veriq_accounts u ON u.id=j.created_by AND u.deleted=0 AND NOT EXISTS(
                     SELECT 1 FROM veriq_account_security sec WHERE sec.account_id=u.id AND sec.disabled=1)
                 WHERE dp.runtime_id=? AND dp.workspace_id=j.workspace_id AND dp.deleted=0 AND (?<3 OR dp.managed=1)
                     AND NOT EXISTS(
                         SELECT 1 FROM veriq_fixture_bindings f JOIN veriq_asset_versions sa
                             ON sa.id=f.adapter_version AND sa.workspace_id=f.workspace_id
                         JOIN veriq_asset_versions sc ON sc.id=f.credential_version AND \
                sc.workspace_id=f.workspace_id
                         WHERE f.workspace_id=j.workspace_id AND f.job_id=j.id
                             AND (f.deleted=1 OR sa.deleted=1 OR sc.deleted=1))
                     AND ((p.id IS NOT NULL AND COALESCE(JSON_CONTAINS(p.inventory,'true', '$.editor'),0)=0)
                         OR (?=1 AND dp.managed=1 AND dp.credential_delivery=1 AND EXISTS(
                             SELECT 1 FROM veriq_execution_bindings b JOIN veriq_asset_versions s
                                 ON s.workspace_id=b.workspace_id AND s.id=b.credential_version AND s.deleted=0
                             JOIN veriq_asset_versions adapter ON adapter.workspace_id=b.workspace_id
                                 AND adapter.id=b.adapter_version AND adapter.deleted=0
                             WHERE b.workspace_id=j.workspace_id AND b.job_id=j.id AND b.deleted=0)))
                     AND NOT EXISTS(
                         SELECT 1 FROM veriq_account_security owner_sec WHERE owner_sec.account_id=dp.owner_id
                             AND owner_sec.disabled=1)
                     AND (dp.owner_id=u.id OR dp.workspace_access=1
                         OR JSON_CONTAINS(dp.member_ids,JSON_QUOTE(u.public_id))))
             AND NOT EXISTS (
                 SELECT 1 FROM veriq_plan_runs pr WHERE pr.run_id=j.run_id AND pr.sequential=1 AND j.matrix_index>0
                     AND NOT EXISTS(
                         SELECT 1 FROM veriq_jobs prev JOIN veriq_attempts ok ON ok.job_id=prev.id AND \
                ok.fence=prev.fence
                         WHERE prev.run_id=j.run_id AND prev.matrix_index=j.matrix_index-1 AND prev.state='CLOSED'
                             AND ok.outcome='PASSED' AND ok.capacity='RELEASED'))
         ORDER BY j.id FOR UPDATE OF j SKIP LOCKED",
    )
    .bind(sqlx::types::Json(&page))
    .bind(d.w)
    .bind(level)
    .bind(&d.engine)
    .bind(d.pk)
    .bind(&d.did)
    .bind(d.pk)
    .bind(level)
    .bind(editor)
    .fetch_all(&mut *db)
    .await?;

    // A common limit applies to the entire queue. Keep this page for the
    // next poll with capacity. Otherwise advance past the winner or the
    // entire blocked page, including jobs skipped because of concurrent locks.
    let candidates: Vec<Option<String>> = jobs.iter().map(|j| j.get("resource_key")).collect();
    let (selected, visited) = match select_capacity(db, d, &candidates).await? {
        Capacity::CommonLimit => return Ok(None),
        Capacity::PageBlocked => (None, page.last().copied().unwrap_or(through)),
        Capacity::Available(index, pools) => {
            let job = jobs.swap_remove(index);
            let visited = job.get::<i64, _>("id");
            (Some((job, pools)), visited)
        }
    };
    let next = if visited == through {
        (0, 0)
    } else {
        (visited, through)
    };
    if next != previous {
        query(
            "INSERT INTO veriq_claim_progress(workspace_id,runtime_id,isolation_level,editor_enabled,after_job,\
                    through_job)
             VALUES(?,?,?,?,?,?) AS progress
             ON DUPLICATE KEY UPDATE after_job=progress.after_job,through_job=progress.through_job",
        )
        .bind(d.w)
        .bind(d.pk)
        .bind(level)
        .bind(editor)
        .bind(next.0)
        .bind(next.1)
        .execute(db)
        .await?;
    }
    Ok(selected)
}

/// Bind an idempotency key to one canonical claim body and one decision. A no-work response has a
/// receipt too. Polling for newly available work requires a fresh request identifier.
/// For a granted claim the database retains the lease digest. A retry can issue a fresh token only while
/// the attempt remains eligible for delivery. After activation the agent must recover the existing
/// execution instead of launching a duplicate.
async fn claim(db: &mut Db, r: &Request<'_>, d: &Device) -> Result<Response> {
    let c: Claim = parse(r.body)?;
    let request = c.request_id.to_string();
    checked(
        c.runtime_id.to_string() == d.did && c.session_epoch == d.epoch.to_string(),
        FORBIDDEN,
    )?;
    checked(
        (1..=8).contains(&c.available_slots)
            && c.capabilities.editor_protocol.is_none_or(|v| v == 2),
        INVALID,
    )?;
    let hash = digest(veriq_crypto::canonical_json(parse::<Value>(r.body)?));
    let token = secret();
    if let Some(receipt) = query(
        "SELECT attempt_id,digest FROM veriq_claim_receipts WHERE runtime_id=? AND \
            request_key=? FOR UPDATE",
    )
    .bind(d.pk)
    .bind(&request)
    .fetch_optional(&mut *db)
    .await?
    {
        checked(receipt.get::<Vec<u8>, _>("digest") == hash, CONFLICT)?;
        let Some(pk) = receipt.get::<Option<i64>, _>("attempt_id") else {
            return Ok(StatusCode::NO_CONTENT.into_response());
        };
        // A replay does not extend expiry. Leave enough time to deliver and activate the assignment,
        // and never rotate the token under a running or cancelled worker.
        let update=query("UPDATE veriq_attempts SET lease_hash=? WHERE id=? AND phase='CLAIMED' AND capacity='HELD' \
         AND cancel=0 AND epoch=? AND expires_at>UTC_TIMESTAMP(6)+INTERVAL 5 SECOND")
            .bind(digest(&token))
            .bind(pk)
            .bind(d
             .epoch)
            .execute(&mut *db).await?;
        checked(
            update.rows_affected() == 1,
            Fault(409, "RECONCILE_REQUIRED"),
        )?;
        return assignment(db, pk, token).await;
    }
    let cap = c.capabilities;
    // The declared isolation level must be possible on this operating system. Matching an engine ID
    // alone cannot prove that the process supports managed isolation or headed execution.
    let level: i8 = match cap.isolation.as_str() {
        "L1" => 1,
        "L2" => 2,
        "L3" if cap.os == "linux" => 3,
        "L4" if cap.os == "linux" => 4,
        _ => return Err(Fault(422, "INCOMPATIBLE_ENGINE")),
    };
    checked(
        cap.engine_id == d.engine
            && platform(&d.engine).is_some_and(|(os, arch, _)| {
                cap.os == os && cap.arch == arch && (os != "macos" || cap.isolation == "L1")
            })
            && (cap.headless || level <= 2),
        Fault(422, "INCOMPATIBLE_ENGINE"),
    )?;
    let setting: Option<(Option<i8>, i8, String)> = sqlx::query_as(
        "SELECT headless,headed_available,health FROM \
            veriq_runtime_browsers WHERE runtime_id=? FOR SHARE",
    )
    .bind(d.pk)
    .fetch_optional(&mut *db)
    .await?;
    // Without a browser observation only headless work can be considered. A configured mode mismatch,
    // unavailable display or failed launch instead yields a durable no-work decision.
    let eligible = setting.map_or(cap.headless, |(mode, headed, state)| {
        state == "READY"
            && mode.is_none_or(|v| (v == 1) == cap.headless)
            && (cap.headless || headed == 1)
    });
    let mut granted = None;
    if eligible
        && let Some((j, pools)) = next_job(db, d, level, cap.editor_protocol == Some(2)).await?
    {
        let job: i64 = j.get("id");
        // Increment the fence once per new attempt. Receipt replay returns above this branch, so a lost
        // claim response cannot advance the fence or reserve capacity twice.
        let fence = j.get::<i64, _>("fence") + 1;
        query("UPDATE veriq_jobs SET state='CLAIMED',fence=? WHERE id=?")
            .bind(fence)
            .bind(job)
            .execute(&mut *db)
            .await?;
        let aid = id();
        let pk=query("INSERT INTO veriq_attempts(workspace_id,public_id,job_id,runtime_id,epoch,fence,\
                lease_hash,nonce,expires_at,phase,capacity,evidence,isolation_level) VALUES(?,?,?,?,?,?,?,?,\
                UTC_TIMESTAMP(6)+INTERVAL 60 SECOND,'CLAIMED','HELD','PENDING',?)")
            .bind(d
                    .w)
            .bind(&aid)
            .bind(job)
            .bind(d
                    .pk)
            .bind(d
                    .epoch)
            .bind(fence)
            .bind(digest(&token))
            .bind(id())
            .bind(level)
            .execute(&mut *db).await?
            .last_insert_id() as i64;
        query("INSERT INTO veriq_attempt_browsers(attempt_id,headless) VALUES(?,?)")
            .bind(pk)
            .bind(cap.headless)
            .execute(&mut *db)
            .await?;
        // Bind the evidence policy at admission. The assignment and subsequent capture checks must
        // agree on what this attempt was allowed to collect.
        let sensitive = evidence::policy::sensitive(db, d.w).await?;
        query("INSERT INTO veriq_attempt_evidence_policies(workspace_id,attempt_id,is_sensitive) VALUES(?,?,?)")
            .bind(d.w).bind(pk).bind(sensitive).execute(&mut *db).await?;
        hold_capacity(db, d.w, pk, &pools).await?;
        audit(db, d.w, &d.did, "attempt.claim", &aid, &request).await?;
        granted = Some(pk);
    }
    query("INSERT INTO veriq_claim_receipts(workspace_id,runtime_id,request_key,digest,attempt_id) VALUES(?,?,?,\
            ?,?)").bind(d.w).bind(d.pk).bind(request).bind(hash).bind(granted).execute(&mut *db).await?;
    match granted {
        Some(pk) => assignment(db, pk, token).await,
        None => Ok(StatusCode::NO_CONTENT.into_response()),
    }
}
/// Re-evaluate live execution authority before exposing a job or a protected resource. Device ownership
/// gives an agent a communication channel, not unrestricted access to the workspace.
/// For delegated work the issuer must still have the required membership revision and grants, while the
/// service identity must remain enabled. A trial additionally has to match its pinned managed device and
/// remain uncancelled.
/// Check credential delivery separately from job visibility. A revoked binding must deny a new read even
/// if the agent still holds a valid lease for the attempt.
async fn permitted(db: &mut Db, pk: i64, credential: bool) -> Result<()> {
    let allowed=query("SELECT dp.id FROM veriq_attempts a JOIN veriq_jobs j ON a.job_id=j.id
        LEFT JOIN veriq_execution_delegations gd ON gd.workspace_id=j.workspace_id AND gd.run_id=j.run_id
 LEFT JOIN veriq_execution_tokens gt ON gt.workspace_id=gd.workspace_id AND gt.id=gd.token_id
 LEFT JOIN veriq_service_accounts gs ON gs.workspace_id=gd.workspace_id AND gs.id=gt.service_id
 JOIN veriq_effective_memberships m ON m.workspace_id=j.workspace_id AND m.account_id=COALESCE(gt.created_by,\
            j.created_by) AND m.deleted=0 AND JSON_CONTAINS(m.permissions,JSON_QUOTE('execute')) AND (j.debug=0 \
            OR JSON_CONTAINS(m.permissions,JSON_QUOTE('edit')))
 AND (gd.id IS NULL OR (gd.deleted=0 AND gt.deleted=0 AND gs.account_id=j.created_by AND gs.disabled=0 AND \
            gs.deleted=0
    AND gt.expires_at>UTC_TIMESTAMP(6) AND gt.issuer_revision=m.revision AND JSON_CONTAINS(m.permissions,\
            JSON_QUOTE('manage_workspace'))
    AND EXISTS(SELECT 1 FROM veriq_accounts issuer WHERE issuer.id=gt.created_by AND issuer.deleted=0 AND NOT \
            EXISTS(
        SELECT 1 FROM veriq_account_security iss WHERE iss.account_id=issuer.id AND iss.disabled=1 FOR SHARE) \
            FOR SHARE)))
        JOIN veriq_accounts u ON u.id=j.created_by AND u.deleted=0 AND NOT EXISTS(SELECT 1 FROM \
            veriq_account_security sec WHERE sec.account_id=u.id AND sec.disabled=1 FOR SHARE)
        JOIN veriq_device_permissions dp ON dp.runtime_id=a.runtime_id AND dp.workspace_id=j.workspace_id AND \
            dp.deleted=0
        WHERE a.id=? AND a.isolation_level>=j.minimum_isolation
        AND (a.isolation_level<3 OR dp.managed=1) AND (j.publication_id IS NOT NULL OR (j.debug=1 AND \
            dp.managed=1 AND dp.credential_delivery=1 AND EXISTS(
            SELECT 1 FROM veriq_draft_trials tr WHERE tr.workspace_id=j.workspace_id AND tr.run_id=j.run_id AND \
            tr.runtime_id=a.runtime_id AND tr.deleted=0 AND tr.cancelled=0 FOR SHARE)))
        AND NOT EXISTS(SELECT 1 FROM veriq_account_security owner_sec WHERE owner_sec.account_id=dp.owner_id \
            AND owner_sec.disabled=1 FOR SHARE) AND (dp.owner_id=u.id OR dp.workspace_access=1 OR \
            JSON_CONTAINS(dp.member_ids,JSON_QUOTE(u.public_id)))
        AND (?=0 OR (dp.managed=1 AND dp.credential_delivery=1))
        AND NOT EXISTS(SELECT 1 FROM veriq_fixture_bindings f JOIN veriq_asset_versions sa ON \
            sa.id=f.adapter_version AND sa.workspace_id=f.workspace_id
          JOIN veriq_asset_versions sc ON sc.id=f.credential_version AND sc.workspace_id=f.workspace_id
          WHERE f.workspace_id=j.workspace_id AND f.job_id=j.id AND (f.deleted=1 OR sa.deleted=1 OR \
            sc.deleted=1) FOR SHARE)
        AND NOT EXISTS(SELECT 1 FROM veriq_execution_bindings b
          JOIN veriq_asset_versions s ON s.workspace_id=b.workspace_id AND s.id=b.credential_version
          JOIN veriq_asset_versions adapter ON adapter.workspace_id=b.workspace_id AND adapter.id=b.adapter_version
          WHERE b.workspace_id=j.workspace_id AND b.job_id=j.id AND (b.deleted=1 OR s.deleted=1 OR \
            adapter.deleted=1 OR dp.managed=0 OR dp.credential_delivery=0) FOR SHARE) FOR SHARE")
        .bind(pk).bind(credential).fetch_optional(db).await?;
    checked(allowed.is_some(), FORBIDDEN)
}
/// Project the selected publication or pinned debug trial into the agent response. Replays come through
/// this permission check too, because access may have changed after the first response was lost.
async fn assignment(db: &mut Db, pk: i64, token: String) -> Result<Response> {
    permitted(db, pk, false).await?;
    let v=query("SELECT a.*,UTC_TIMESTAMP(6) AS server_time,j.public_id AS job_uuid,j.payload,COALESCE(p.script,\
            tr.script) AS script,COALESCE(p.digest,tr.digest) AS digest,COALESCE(p.title,tr.title) AS title,\
            COALESCE(p.timeout_ms,tr.timeout_ms) AS timeout_ms,
        EXISTS(SELECT 1 FROM veriq_execution_bindings b WHERE b.job_id=j.id AND b.workspace_id=j.workspace_id) \
            AS editor FROM veriq_attempts a JOIN veriq_jobs j ON j.id=a.job_id LEFT JOIN veriq_publications p \
            ON p.workspace_id=j.workspace_id AND p.id=j.publication_id LEFT JOIN veriq_draft_trials tr ON \
            tr.workspace_id=j.workspace_id AND tr.run_id=j.run_id AND j.debug=1 AND j.publication_id IS NULL \
            AND tr.deleted=0 WHERE a.id=?").bind(pk).fetch_one(&mut *db).await?;
    // Preserve the frozen job and its credential hash. The fixture namespace
    // and idempotency key must follow this attempt across claim replays.
    let mut data: Value = v.try_get("payload")?;
    let policy: Option<i8> = query_scalar(
        "SELECT is_sensitive FROM veriq_attempt_evidence_policies WHERE workspace_id=? AND attempt_id=?",
    )
    .bind(v.get::<i64, _>("workspace_id"))
    .bind(pk)
    .fetch_optional(&mut *db)
    .await?;
    data.as_object_mut()
        .ok_or(CONFLICT)?
        .insert("_veriqSensitive".into(), json!(policy.unwrap_or(1) != 0));
    if v.try_get::<i64, _>("editor")? != 0 {
        let execution = data
            .get_mut("execution")
            .and_then(Value::as_object_mut)
            .ok_or(CONFLICT)?;
        execution.insert("attemptNo".into(), json!(v.try_get::<i64, _>("fence")?));
        execution.insert(
            "namespace".into(),
            json!(format!("run_{}", v.try_get::<&str, _>("public_id")?)),
        );
    }
    Ok(response(json!({
        "isolation": format!("L{}",v.get::<i8,_>("isolation_level")),
        "jobId": v.get::<String,_>("job_uuid"),
        "attemptId": v.get::<String,_>("public_id"),
        "leaseToken": token,
        "fencingToken": v.get::<i64,_>("fence").to_string(),
        "nonce": v.get::<String,_>("nonce"),
        "serverTime": timestamp(v.get("server_time")),
        "expiresAt": timestamp(v.get("expires_at")),
        "title": v.get::<String,_>("title"),
        "script": v.get::<String,_>("script"),
        "sha256": hex::encode(v.get::<Vec<u8>,_>("digest")),
        "data": data,
        "timeoutMs": v.get::<i32,_>("timeout_ms"),
        "requiresActivation": true
    })))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Proof {
    device_id: String,
    attempt_id: String,
    fence: i64,
    nonce: String,
    supervisor_pid: u32,
    worker_pid: u32,
    supervisor_start: u64,
    worker_start: u64,
    #[serde(default, deserialize_with = "required_when_present")]
    browser_pid: Option<u32>,
    #[serde(default, deserialize_with = "required_when_present")]
    browser_start: Option<u64>,
    boot_id: Uuid,
    scope: String,
    #[serde(default)]
    sandbox: Option<Destruction>,
    gate_closed: bool,
    drained: bool,
    sequence: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Destruction {
    id: String,
    level: String,
    destroyed: bool,
}
impl Proof {
    // A managed sandbox must include destruction evidence for the exact isolation level. A process-only
    // attempt cannot acquire stronger evidence by adding a sandbox record to its proof.
    fn validate_isolation(&self, level: i8) -> Result<()> {
        checked(
            match (&self.sandbox, level) {
                (None, 1 | 2) => true,
                (Some(record), 3 | 4) => {
                    record.destroyed
                        && record.level == format!("L{level}")
                        && record.id.len() == 64
                        && record
                            .id
                            .bytes()
                            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                }
                _ => false,
            },
            CONFLICT,
        )
    }

    // Validate process relationships and the engine-specific supervision scope before using a proof to
    // release capacity. The caller still has to compare the attempt nonce, fence and expected sequence
    // against the locked database row.
    fn validate(&self, d: &Device, aid: &str) -> Result<()> {
        // macOS observes the headless browser after READY. Cancellation before
        // STEP_STARTED legitimately has no browser identity.
        checked(
            match (self.browser_pid, self.browser_start) {
                (None, None) => true,
                (Some(pid), Some(start)) => {
                    self.scope == "macos_controlled"
                        && pid > 0
                        && pid != self.worker_pid
                        && pid != self.supervisor_pid
                        && start >= self.worker_start
                }
                _ => false,
            },
            INVALID,
        )?;
        checked(
            self.device_id == d.did
                && self.attempt_id == aid
                && platform(&d.engine).is_some_and(|(_, _, scope)| self.scope == scope)
                && self.gate_closed
                && self.drained
                && self.sequence > 0
                && self.worker_pid > 0
                && self.supervisor_pid > 0
                && self.supervisor_pid != self.worker_pid
                && self.supervisor_start > 0
                && self.worker_start >= self.supervisor_start
                && !self.boot_id.is_nil(),
            CONFLICT,
        )
    }
}
/// Bind the caller to its original device epoch and job fence under row locks. A closed attempt may
/// still be reconciled after a replacement, but that exception never authorizes another execution.
pub(super) async fn attempt(
    db: &mut Db,
    d: &Device,
    aid: &str,
    fence: &str,
    token: Option<&str>,
) -> Result<MySqlRow> {
    // MySQL fixes UTC_TIMESTAMP at statement start. Wait for both locks
    // before sampling the clock used by lease checks.
    query(
        "SELECT a.id FROM veriq_jobs j JOIN veriq_attempts a ON a.job_id=j.id
           WHERE a.runtime_id=? AND a.public_id=? AND a.workspace_id=? FOR UPDATE",
    )
    .bind(d.pk)
    .bind(aid)
    .bind(d.w)
    .fetch_one(&mut *db)
    .await?;
    let row=query("SELECT a.*,j.fence AS current_fence,UTC_TIMESTAMP(6) AS server_time FROM veriq_jobs j JOIN \
            veriq_attempts a ON a.job_id=j.id WHERE a.runtime_id=? AND a.public_id=? AND a.workspace_id=? FOR \
            UPDATE").bind(d.pk).bind(aid).bind(d.w).fetch_one(db).await?;
    checked(
        row.get::<i64, _>("epoch") == d.epoch
            && row.get::<i64, _>("fence").to_string() == fence
            && (row.get::<i64, _>("current_fence").to_string() == fence
                || row.get::<String, _>("phase") == "CLOSED"),
        CONFLICT,
    )?;
    if let Some(key) = token {
        checked(
            bool::from(row.get::<Vec<u8>, _>("lease_hash").ct_eq(&digest(key))),
            CONFLICT,
        )?
    }
    Ok(row)
}
/// Check admission against the post-lock database timestamp. Operations that create a new receipt
/// or advance the event cursor must also test expiry at the final mutation, after dependent reads.
pub(super) fn active(a: &MySqlRow) -> bool {
    a.get::<PlainDateTime, _>("expires_at") > a.get::<PlainDateTime, _>("server_time")
        && a.get::<String, _>("capacity") == "HELD"
}
/// Release the original reservations in pool order, including quarantined slots. Expiration alone leaves
/// capacity charged because a remote browser may still be active. Only an accepted stop or verified
/// shutdown can justify these decrements.
async fn release(db: &mut Db, pk: i64) -> Result<()> {
    let pools:Vec<i64>=query_scalar("SELECT c.pool_id FROM veriq_capacity_reservations c JOIN \
            veriq_capacity_pools p ON p.id=c.pool_id WHERE c.attempt_id=? AND c.state IN ('HELD','QUARANTINED') \
            ORDER BY p.pool_key").bind(pk).fetch_all(&mut *db).await?;
    // Every grant consumes the four common limits. Fewer rows indicate incomplete accounting or an
    // already released attempt. Never compensate by guessing from the current device quota.
    checked(pools.len() >= 4, CONFLICT)?;
    for pool in pools {
        let change =
            query("UPDATE veriq_capacity_pools SET occupied=occupied-1 WHERE id=? AND occupied>0")
                .bind(pool)
                .execute(&mut *db)
                .await?;
        checked(change.rows_affected() == 1, CONFLICT)?;
    }
    query("UPDATE veriq_capacity_reservations SET state='RELEASED' WHERE attempt_id=?")
        .bind(pk)
        .execute(db)
        .await?;
    Ok(())
}

fn valid_outcome(outcome: &str) -> bool {
    matches!(
        outcome,
        "PASSED" | "FAILED" | "ERROR" | "CANCELLED" | "INCOMPLETE"
    )
}
/// Process one operation on the caller's transaction. On conflict the caller must roll back all
/// intermediate evidence writes. A controlled stop can release capacity even after execution expires.
async fn lifecycle(
    db: &mut Db,
    r: &Request<'_>,
    d: &Device,
    aid: &str,
    op: &str,
) -> Result<Response> {
    let mut body: serde_json::Map<String, Value> = parse(r.body)?;
    let key = body.remove("leaseToken");
    let token = key.as_ref().and_then(Value::as_str);
    checked(op == "reconcile" || token.is_some(), INVALID)?;
    checked(
        body.remove("sessionEpoch") == Some(json!(d.epoch.to_string())),
        CONFLICT,
    )?;
    let fence = body.remove("fencingToken").ok_or(INVALID)?;
    let a = attempt(db, d, aid, fence.as_str().ok_or(INVALID)?, token).await?;
    let phase: String = a.get("phase");
    let pk: i64 = a.get("id");
    let job: i64 = a.get("job_id");
    // An unexpired claim is still waiting for activation. Conversely a running phase alone cannot
    // authorize another event after expiry or quarantine.
    let executing = active(&a) && matches!(phase.as_str(), "ACTIVATED" | "RUNNING");
    let cancelled = a.get::<i8, _>("cancel") != 0;
    let mut changed = false;
    // Recheck live permissions for operations that enable execution. Keep the proof and reconciliation
    // paths available so withdrawal of a grant cannot prevent an agent from returning capacity.
    if matches!(op, "activate" | "credentials" | "step-files" | "heartbeat") && !cancelled {
        permitted(db, pk, matches!(op, "credentials" | "step-files")).await?;
    }
    match op {
        "activate" => {
            changed = true;
            checked(body.is_empty(), INVALID)?;
            checked(phase == "CLAIMED" && active(&a) && !cancelled, CONFLICT)?;
            query(
                "UPDATE veriq_attempts SET phase='ACTIVATED' WHERE id=? AND expires_at>UTC_TIMESTAMP(6)",
            )
            .bind(pk)
            .execute(&mut *db)
            .await?
            .rows_affected()
            .eq(&1)
            .then_some(())
            .ok_or(CONFLICT)?;
        }
        "step-files" => {
            checked(executing && !cancelled, FORBIDDEN)?;
            return step_files::read(db, d.w, job, Value::Object(body)).await;
        }
        "credentials" => {
            checked(executing && !cancelled, FORBIDDEN)?;
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Credential {
                version: Uuid,
                identity: String,
            }
            let c: Credential = serde_json::from_value(Value::Object(body)).map_err(|_| INVALID)?;
            let secret = veriq_assets::resolve(db, d.w, pk, c.version, &c.identity).await?;
            audit(
                db,
                d.w,
                &d.did,
                "credential.resolve",
                &c.version.to_string(),
                r.rid,
            )
            .await?;
            return Ok(response(secret));
        }
        // A cancelled worker still needs to observe the cancellation response. Leave the original
        // deadline intact so repeated heartbeats cannot sustain cancelled work.
        "heartbeat" => {
            checked(body.is_empty(), INVALID)?;
            checked(executing, CONFLICT)?;
            if !cancelled {
                let n=query("UPDATE veriq_attempts SET phase='RUNNING',expires_at=UTC_TIMESTAMP(6)+INTERVAL 60 \
                        SECOND WHERE id=? AND expires_at>UTC_TIMESTAMP(6)").bind(pk).execute(&mut *db).await?;
                checked(n.rows_affected() == 1, CONFLICT)?;
            }
        }
        "events" => {
            checked(executing, CONFLICT)?;
            let seq = body
                .remove("sequence")
                .and_then(|v| v.as_i64())
                .ok_or(INVALID)?;
            let event = body.remove("event").ok_or(INVALID)?;
            checked(
                seq > 0
                    && body.is_empty()
                    && event["seq"] == seq
                    && matches!(
                        event["type"].as_str(),
                        Some(
                            "READY"
                                | "STEP_STARTED"
                                | "STEP_FINISHED"
                                | "CASE_RESULT"
                                | "LOG"
                                | "ARTIFACT"
                                | "ARTIFACT_MISSING"
                                | "COMPLETED"
                                | "CANCEL_ACK"
                                | "ERROR"
                        )
                    )
                    && r.body.len() <= 1_049_600,
                INVALID,
            )?;
            // Apply the closed Worker schema before persisting public observations. When source
            // locations are present, resolve them against the bound plan now to reject structurally
            // valid but unrelated references.
            if event["type"] == "CASE_RESULT" {
                checked(
                    event.as_object().is_some_and(|o| o.len() == 3) && r.body.len() <= 262144,
                    INVALID,
                )?;
                let result: veriq_worker_contract::CaseResult =
                    serde_json::from_value(event["result"].clone()).map_err(|_| INVALID)?;
                checked(result.bounded(), INVALID)?;
                if result.locations.is_some() {
                    checked(
                        reports::timeline::metadata::project(db, d.w, job, &result)
                            .await?
                            .is_some(),
                        INVALID,
                    )?;
                }
                checked(
                    query(
                        "SELECT id FROM veriq_execution_bindings WHERE workspace_id=? AND job_id=?",
                    )
                    .bind(d.w)
                    .bind(a.get::<i64, _>("job_id"))
                    .fetch_optional(&mut *db)
                    .await?
                    .is_some(),
                    INVALID,
                )?;
            }
            if matches!(
                event["type"].as_str(),
                Some("ARTIFACT" | "ARTIFACT_MISSING")
            ) {
                checked(
                    event.as_object().is_some_and(|o| o.len() == 3)
                        && matches!(
                            event["name"].as_str(),
                            Some("screenshot.png" | "trace.zip" | "video.webm" | "downloads.tar")
                        ),
                    INVALID,
                )?;
            }
            let hash = digest(veriq_crypto::canonical_json(event.clone()));
            let cursor: i64 = a.get("sequence_no");
            // A duplicate sequence number can acknowledge only the previously stored canonical payload.
            // Do not repeat artifact admission or move the event cursor for a matching retry.
            if seq <= cursor {
                let old: Vec<u8> = query_scalar(
                    "SELECT digest FROM veriq_execution_events WHERE attempt_id=? AND sequence_no=?",
                )
                .bind(pk)
                .bind(seq)
                .fetch_one(&mut *db)
                .await?;
                checked(hash == old, CONFLICT)?;
            } else {
                // An unfilled gap would make a later stop proof appear to cover events never observed
                // by the server. Require the next ordinal before inserting anything.
                checked(seq == cursor + 1, CONFLICT)?;
                if event["type"] == "ARTIFACT" {
                    uploads::check_capture(db, pk).await?;
                }
                query("INSERT INTO veriq_execution_events(workspace_id,attempt_id,sequence_no,payload,digest) \
                        VALUES(?,?,?,?,?)")
                    .bind(d
                            .w)
                    .bind(pk)
                    .bind(seq)
                    .bind(event)
                    .bind(hash)
                    .execute(&mut *db).await?;
                // An event insert can wait on a dependency long enough to outlive the lease. The cursor
                // write is the final admission check. On conflict the same transaction discards the
                // inserted event.
                let changed = query(
                    "UPDATE veriq_attempts SET sequence_no=?
                    WHERE id=? AND expires_at>UTC_TIMESTAMP(6)",
                )
                .bind(seq)
                .bind(pk)
                .execute(&mut *db)
                .await?;
                checked(changed.rows_affected() == 1, CONFLICT)?;
            }
        }
        "reconcile" if body.is_empty() => {}
        "stop" | "reconcile" => {
            let proof = body.remove("proof").ok_or(INVALID)?;
            let files: Vec<uploads::Declaration> = if op == "stop" {
                serde_json::from_value(body.remove("uploads").unwrap_or_else(|| json!([])))
                    .map_err(|_| INVALID)?
            } else {
                vec![]
            };
            checked(body.is_empty(), INVALID)?;
            let parsed: Proof = serde_json::from_value(proof.clone()).map_err(|_| INVALID)?;
            parsed.validate(d, aid)?;
            parsed.validate_isolation(a.get("isolation_level"))?;
            checked(
                parsed.nonce == a.get::<String, _>("nonce")
                    && parsed.fence == a.get::<i64, _>("fence"),
                CONFLICT,
            )?;
            // Normal stop follows the last recorded event exactly. Recovery may know about additional
            // local events that never reached the server. Accept the later proof only for
            // reconciliation, which cannot publish a successful execution.
            let expected = a.get::<i64, _>("sequence_no") as u64 + 1;
            checked(
                parsed.sequence == expected || (op == "reconcile" && parsed.sequence >= expected),
                CONFLICT,
            )?;
            let hash = digest(veriq_crypto::canonical_json(proof.clone()));
            let old: Option<Vec<u8>> =
                query_scalar("SELECT digest FROM veriq_stop_receipts WHERE attempt_id=?")
                    .bind(pk)
                    .fetch_optional(&mut *db)
                    .await?;
            if op == "stop" {
                uploads::declare(db, d, pk, files, old.is_some()).await?;
            }
            // An existing receipt proves the release already ran. A matching recovery request can still
            // close expired settlement as incomplete without decrementing any pool a second time.
            if let Some(previous) = old {
                checked(previous == hash, CONFLICT)?;
                if phase == "SETTLING"
                    && op == "reconcile"
                    && a.get::<PlainDateTime, _>("expires_at")
                        <= a.get::<PlainDateTime, _>("server_time")
                {
                    changed = true;
                    query("UPDATE veriq_attempts SET phase='CLOSED',closed_at=COALESCE(closed_at,\
                            UTC_TIMESTAMP(6)),outcome=COALESCE(outcome,'INCOMPLETE'),evidence='INCOMPLETE' \
                            WHERE id=?").bind(pk).execute(&mut *db).await?;
                    query("UPDATE veriq_jobs SET state='CLOSED' WHERE id=?")
                        .bind(job)
                        .execute(&mut *db)
                        .await?;
                }
            } else {
                checked(executing || op == "reconcile", CONFLICT)?;
                changed = true;
                query("INSERT INTO veriq_stop_receipts(public_id,workspace_id,attempt_id,proof,digest) VALUES(?,\
                        ?,?,?,?)").bind(id()).bind(d.w).bind(pk).bind(proof).bind(hash).execute(&mut *db).await?;
                release(db, pk).await?;
                if op == "reconcile" {
                    query("UPDATE veriq_attempts SET phase='CLOSED',closed_at=COALESCE(closed_at,\
                            UTC_TIMESTAMP(6)),outcome=COALESCE(outcome,'INCOMPLETE'),capacity='RELEASED',\
                            evidence='INCOMPLETE' WHERE id=?").bind(pk).execute(&mut *db).await?;
                    query("UPDATE veriq_jobs SET state='CLOSED' WHERE id=?")
                        .bind(job)
                        .execute(&mut *db)
                        .await?;
                } else {
                    query(
                        "UPDATE veriq_attempts SET phase='SETTLING',capacity='RELEASED',\
                            expires_at=UTC_TIMESTAMP(6)+INTERVAL 24 HOUR WHERE id=?",
                    )
                    .bind(pk)
                    .execute(&mut *db)
                    .await?;
                    query("UPDATE veriq_jobs SET state='SETTLING' WHERE id=?")
                        .bind(job)
                        .execute(&mut *db)
                        .await?;
                }
            }
        }
        "complete" => {
            // Hash the submitted outcome together with its manifest before consuming either field. The
            // stored outcome can be downgraded by evidence checks and therefore cannot identify an
            // exact replay.
            let hash = digest(veriq_crypto::canonical_json(Value::Object(body.clone())));
            let manifest = body.remove("manifest").ok_or(INVALID)?;
            let value = body.remove("outcome").ok_or(INVALID)?;
            let outcome = value.as_str().ok_or(INVALID)?;
            checked(
                body.is_empty() && valid_outcome(outcome) && manifest.is_object(),
                INVALID,
            )?;
            if phase == "CLOSED" {
                let old: Vec<u8> =
                    query_scalar("SELECT digest FROM veriq_completion_receipts WHERE attempt_id=?")
                        .bind(pk)
                        .fetch_optional(&mut *db)
                        .await?
                        .ok_or(CONFLICT)?;
                checked(old == hash, CONFLICT)?;
            } else {
                checked(
                    phase == "SETTLING"
                        && a.get::<PlainDateTime, _>("expires_at")
                            > a.get::<PlainDateTime, _>("server_time"),
                    CONFLICT,
                )?;
                changed = true;
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields, rename_all = "camelCase")]
                struct Manifest {
                    artifacts: Vec<String>,
                    event_count: i64,
                    reason: Option<String>,
                }
                let parsed: Manifest =
                    serde_json::from_value(manifest.clone()).map_err(|_| INVALID)?;
                checked(
                    parsed.reason.is_none_or(|s| s.len() <= 1024) && parsed.event_count >= 0,
                    INVALID,
                )?;
                let files = &parsed.artifacts;
                let mut unique = std::collections::HashSet::new();
                checked(files.len() <= 256, INVALID)?;
                uploads::require_sealed(db, pk, files).await?;
                let mut verified = true;
                for file in files {
                    let expected = hex::decode(file).map_err(|_| INVALID)?;
                    checked(
                        expected.len() == 32 && unique.insert(expected.clone()),
                        INVALID,
                    )?;
                    let found: Option<i64> = query_scalar(
                        "SELECT id FROM veriq_artifacts WHERE attempt_id=? AND digest=? AND deleted=0",
                    )
                    .bind(pk)
                    .bind(expected)
                    .fetch_optional(&mut *db)
                    .await?;
                    verified &= found.is_some();
                }
                let count = a.get::<i64, _>("sequence_no");
                verified &= parsed.event_count == count;
                // A failed capture or an announced file rejected by the local size limit
                // is an evidence gap even if every *uploaded* digest is correct.
                let missing: Option<i64> = query_scalar(
                    "SELECT id FROM veriq_execution_events WHERE attempt_id=? AND \
                            payload->>'$.type'='ARTIFACT_MISSING' LIMIT 1",
                )
                .bind(pk)
                .fetch_optional(&mut *db)
                .await?;
                let announced: i64 = query_scalar(
                    "SELECT COUNT(*) FROM veriq_execution_events WHERE attempt_id=? AND payload->>'$.type'='ARTIFACT'",
                ).bind(pk).fetch_one(&mut *db).await?;
                verified &= missing.is_none() && announced <= files.len() as i64;
                let terminal: Option<Value> = query_scalar(
                    "SELECT payload FROM veriq_execution_events WHERE attempt_id=? AND sequence_no=?",
                )
                .bind(pk)
                .bind(count)
                .fetch_optional(&mut *db)
                .await?;
                let failed=query("SELECT id FROM veriq_execution_events WHERE attempt_id=? AND \
                        payload->>'$.type' IN ('STEP_FINISHED','COMPLETED') AND payload->>'$.outcome'='FAILED' \
                        LIMIT 1").bind(pk).fetch_optional(&mut *db).await?.is_some();
                let mut failed = failed;
                let mut safe_retry = false;
                if query(
                    "SELECT id FROM veriq_execution_bindings WHERE workspace_id=? AND job_id=?",
                )
                .bind(d.w)
                .bind(a.get::<i64, _>("job_id"))
                .fetch_optional(&mut *db)
                .await?
                .is_some()
                {
                    let results:Vec<Value>=query_scalar("SELECT payload->'$.result' FROM veriq_execution_events \
                            WHERE attempt_id=? AND payload->>'$.type'='CASE_RESULT' ORDER BY sequence_no LIMIT 2")
                        .bind(pk)
                        .fetch_all(&mut *db).await?;
                    // The query deliberately reads up to two rows. A missing summary and competing
                    // summaries both prevent verification. Never select whichever result happens to
                    // report success.
                    if let [value] = results.as_slice() {
                        let summary: veriq_worker_contract::CaseResult =
                            serde_json::from_value(value.clone()).map_err(|_| INVALID)?;
                        failed |=
                            summary.business_outcome == veriq_worker_contract::Business::Failed;
                        safe_retry = summary.can_retry();
                        verified &= !summary.truncated && (outcome != "PASSED" || summary.passed());
                    } else {
                        verified = false
                    }
                }
                let success =
                    terminal.is_some_and(|t| t["type"] == "COMPLETED" && t["outcome"] == "PASSED");
                let outcome = if failed {
                    "FAILED"
                } else if outcome == "PASSED" && (!verified || !success || cancelled) {
                    "INCOMPLETE"
                } else {
                    outcome
                };
                query("INSERT INTO veriq_completion_receipts(public_id,workspace_id,attempt_id,manifest,digest) \
                        VALUES(?,?,?,?,?)")
                    .bind(id())
                    .bind(d
                            .w)
                    .bind(pk)
                    .bind(manifest)
                    .bind(hash)
                    .execute(&mut *db).await?;
                let updated = query("UPDATE veriq_attempts SET phase='CLOSED',
                        closed_at=COALESCE(closed_at,UTC_TIMESTAMP(6)),
                        outcome=?,evidence=? WHERE id=? AND phase='SETTLING' AND expires_at>UTC_TIMESTAMP(6)")
                    .bind(outcome)
                    .bind(if verified {
                        "ACKNOWLEDGED"
                    } else {
                        "INCOMPLETE"
                    })
                    .bind(pk)
                    .execute(&mut *db)
                    .await?;
                checked(updated.rows_affected() == 1, CONFLICT)?;
                // A read-only failure makes retry possible, not mandatory. Honor the operator trigger
                // only on the initial fence and only while cancellation is absent. Commit the requeue
                // with the old receipt so another scheduler cannot race ahead of settlement.
                let retry = verified
                    && safe_retry
                    && !cancelled
                    && matches!(outcome, "FAILED" | "ERROR")
                    && a.get::<i64, _>("fence") == 1
                    && query(
                        "SELECT t.id FROM veriq_console_triggers t JOIN veriq_jobs j ON \
                            j.workspace_id=t.workspace_id AND j.run_id=t.run_id
                        WHERE j.id=? AND t.cancelled=0 AND t.retries=1 AND t.deleted=0 FOR \
                            SHARE",
                    )
                    .bind(job)
                    .fetch_optional(&mut *db)
                    .await?
                    .is_some();
                query("UPDATE veriq_jobs SET state=? WHERE id=?")
                    .bind(if retry { "QUEUED" } else { "CLOSED" })
                    .bind(job)
                    .execute(&mut *db)
                    .await?;
            }
        }
        _ => return Err(MISSING),
    }
    if changed {
        audit(db, d.w, &d.did, op, aid, r.rid).await?
    }
    let row=query("SELECT a.phase,a.capacity,a.cancel,a.expires_at,UTC_TIMESTAMP(6) AS now_utc,c.public_id AS \
            receipt FROM veriq_attempts a LEFT JOIN veriq_completion_receipts c ON c.attempt_id=a.id WHERE \
            a.id=?").bind(pk).fetch_one(db).await?;
    Ok(response(json!({
        "locationVersion": 1,
        "phase": row.get::<String,_>("phase"),
        "capacity": row.get::<String,_>("capacity"),
        "cancel": row.get::<i8,_>("cancel")!=0,
        "expiresAt": timestamp(row.get("expires_at")),
        "serverTime": timestamp(row.get("now_utc")),
        "receipt": row.get::<Option<String>,_>("receipt")
    })))
}
/// Accept the recorded result of a previously issued offline package. A report is tied to both the
/// original runtime and the package. Acknowledging it authorizes evidence transfer, never another local
/// execution.
async fn offline(db: &mut Db, r: &Request<'_>, d: &Device) -> Result<Response> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Offline {
        package_id: Uuid,
        attempt_id: Uuid,
        manifest: Value,
        outcome: String,
        proof: Value,
    }
    let data: Offline = parse(r.body)?;
    checked(
        valid_outcome(&data.outcome) && data.manifest.is_object(),
        INVALID,
    )?;
    let proof: Proof = serde_json::from_value(data.proof.clone()).map_err(|_| INVALID)?;
    let aid = data.attempt_id.to_string();
    proof.validate(d, &aid)?;
    proof.validate_isolation(1)?;
    checked(
        proof.fence == 1
            && Uuid::parse_str(&proof.nonce).is_ok_and(|n| !n.is_nil())
            && !data.attempt_id.is_nil(),
        INVALID,
    )?;
    let package = query(
        "SELECT id,payload_hash,script_hash,report_id,envelope FROM veriq_offline_packages
        WHERE workspace_id=? AND public_id=? AND runtime_id=? AND deleted=0
        AND JSON_EXTRACT(envelope->>'$.payload', '$.v')=1 FOR UPDATE",
    )
    .bind(d.w)
    .bind(data.package_id.to_string())
    .bind(d.pk)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(FORBIDDEN)?;
    super::offline::manifest(&package, &data.manifest)?;
    let linked: Option<i64> = package.try_get("report_id")?;
    let hash = digest(veriq_crypto::canonical_json(parse::<Value>(r.body)?));
    if let Some(old) = query(
        "SELECT id,public_id,digest FROM veriq_offline_reports WHERE runtime_id=? AND attempt_key=?",
    )
    .bind(d.pk)
    .bind(&aid)
    .fetch_optional(&mut *db)
    .await?
    {
        checked(
            // Reusing an attempt key requires the same canonical body and the package link to the very
            // same report. A digest match alone cannot establish that a different package was consumed.
            linked == Some(old.get::<i64, _>("id")) && old.get::<Vec<u8>, _>("digest") == hash,
            CONFLICT,
        )?;
        super::offline::declare(db, d, old.get("id"), &data.manifest).await?;
        return Ok(response(
            json!({"receipt":old.get::<String,_>("public_id"),"transfer":"CHUNKED"}),
        ));
    }
    let receipt = id();
    checked(linked.is_none(), CONFLICT)?;
    let pk=query("INSERT INTO veriq_offline_reports(workspace_id,public_id,runtime_id,package_key,attempt_key,\
            manifest,outcome,proof,digest) VALUES(?,?,?,?,?,?,?,?,?)")
        .bind(d
                .w)
        .bind(&receipt)
        .bind(d
                .pk)
        .bind(data
                .package_id
                .to_string())
        .bind(&aid)
        .bind(&data
                .manifest)
        .bind(data
                .outcome)
        .bind(data
                .proof)
        .bind(hash)
        .execute(&mut *db).await?
        .last_insert_id();
    query("UPDATE veriq_offline_packages SET report_id=? WHERE id=? AND report_id IS NULL")
        .bind(pk)
        .bind(package.get::<i64, _>("id"))
        .execute(&mut *db)
        .await?;
    super::offline::declare(db, d, pk as i64, &data.manifest).await?;
    audit(db, d.w, &d.did, "offline.report", &aid, r.rid).await?;
    Ok(response(json!({"receipt":receipt,"transfer":"CHUNKED"})))
}

/// An independently authenticated administrator can submit evidence after device revocation.
/// Only quarantined, expired attempts are eligible. This path can never authorize execution.
pub(super) async fn verify_shutdown(
    db: &mut Db,
    r: &Request<'_>,
    access: &auth::Access,
    aid: &str,
) -> Result<Response> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Verification {
        runtime_id: Uuid,
        fencing_token: String,
        evidence_id: Uuid,
        evidence_sha256: String,
        reason: String,
        confirmed_stopped: bool,
    }
    checked(access.environment, FORBIDDEN)?;
    let input: Verification = parse(r.body)?;
    checked(
        input.confirmed_stopped
            && input.reason.trim().len() >= 10
            && input.reason.len() <= 512
            && !input.evidence_id.is_nil()
            && hex::decode(&input.evidence_sha256)
                .is_ok_and(|b| b.len() == 32 && b.iter().any(|&n| n != 0)),
        INVALID,
    )?;
    let w = access.w;
    let runtime: i64 = query_scalar(
        "SELECT id FROM veriq_runtimes WHERE workspace_id=? AND public_id=? FOR UPDATE",
    )
    .bind(w)
    .bind(input.runtime_id.to_string())
    .fetch_one(&mut *db)
    .await?;
    let row=query("SELECT a.id,a.job_id,a.fence FROM veriq_attempts a JOIN veriq_jobs j ON j.id=a.job_id WHERE \
            a.workspace_id=? AND a.public_id=? AND a.runtime_id=? AND a.capacity='QUARANTINED' AND \
            a.expires_at<=UTC_TIMESTAMP(6) AND a.fence=j.fence FOR UPDATE")
        .bind(w)
        .bind(aid)
        .bind(runtime)
        .fetch_optional(&mut *db).await?
        .ok_or(CONFLICT)?;
    checked(
        input.fencing_token == row.get::<i64, _>("fence").to_string(),
        CONFLICT,
    )?;
    let pk: i64 = row.get("id");
    let receipt = id();
    let proof = json!({
        "scope": "external_verification",
        "runtimeId": input.runtime_id,
        "attemptId": aid,
        "fencingToken": input.fencing_token,
        "evidenceId": input.evidence_id,
        "evidenceSha256": input.evidence_sha256,
        "reason": input.reason,
        "requestId": r.rid
    });
    query("INSERT INTO veriq_stop_receipts(public_id,workspace_id,attempt_id,digest,proof,created_by) VALUES(?,\
            ?,?,?,?,?)")
        .bind(&receipt)
        .bind(w)
        .bind(pk)
        .bind(digest(veriq_crypto::canonical_json(proof
                .clone())))
        .bind(proof)
        .bind(access
                .uid)
        .execute(&mut *db).await?;
    release(db, pk).await?;
    query("UPDATE veriq_attempts SET phase='CLOSED',closed_at=COALESCE(closed_at,UTC_TIMESTAMP(6)),\
            capacity='RELEASED',outcome=COALESCE(outcome,'INCOMPLETE'),evidence='INCOMPLETE',updated_by=? WHERE \
            id=?").bind(access.uid).bind(pk).execute(&mut *db).await?;
    query("UPDATE veriq_jobs SET state='CLOSED' WHERE id=?")
        .bind(row.get::<i64, _>("job_id"))
        .execute(&mut *db)
        .await?;
    audit(
        db,
        w,
        &access.uid.to_string(),
        "shutdown.verified",
        aid,
        r.rid,
    )
    .await?;
    Ok(response(json!({"receipt":receipt,"capacity":"RELEASED"})))
}

#[cfg(test)]
mod concurrency;

// Status checks never acquire a presence lease. Logout refuses to strand unresolved work.
pub(super) async fn identity(r: &Request<'_>) -> Result<Response> {
    checked(r.query.is_empty(), INVALID)?;
    if r.method == "POST" {
        let _: Empty = parse(r.body)?;
    } else {
        checked(r.body.is_empty(), INVALID)?;
    }
    let mut tx = r.app.pool.begin().await?;
    let row = credentials::lock(&mut tx, r, false).await?;
    let pk: i64 = row.get("id");
    let w: i64 = row.get("workspace_id");
    let device: String = row.get("public_id");
    let info = query(
        "SELECT w.public_id,p.managed FROM veriq_workspaces w JOIN veriq_device_permissions p ON \
            p.workspace_id=w.id WHERE p.runtime_id=? AND w.id=? AND p.deleted=0 FOR SHARE",
    )
    .bind(pk)
    .bind(w)
    .fetch_one(&mut *tx)
    .await?;
    let online = row
        .get::<Option<PlainDateTime>, _>("last_seen")
        .is_some_and(|seen| {
            row.get::<PlainDateTime, _>("clock") - seen < time::Duration::seconds(60)
        });
    if r.method == "POST" {
        checked(query("SELECT id FROM veriq_attempts WHERE runtime_id=? AND workspace_id=? AND \
                (capacity<>'RELEASED' OR phase<>'CLOSED' OR evidence NOT IN ('ACKNOWLEDGED','RETIRED')) LIMIT 1 \
                FOR UPDATE").bind(pk).bind(w).fetch_optional(&mut *tx).await?.is_none(),CONFLICT)?;
        query("UPDATE veriq_runtimes SET deleted=1,epoch=epoch+1 WHERE id=?")
            .bind(pk)
            .execute(&mut *tx)
            .await?;
        audit(&mut tx, w, &device, "device.revoke", &device, r.rid).await?;
    }
    tx.commit().await?;
    Ok(response(json!({
        "runtimeId": device,
        "workspaceId": info.get::<String,_>("public_id"),
        "status": if r.method=="POST"{"REVOKED"}else if online{"ONLINE"}else{"OFFLINE"},
        "trustStatus": if info.get::<bool,_>("managed"){"MANAGED"}else{"USER_REGISTERED"}
    })))
}

#[cfg(test)]
mod tests;
