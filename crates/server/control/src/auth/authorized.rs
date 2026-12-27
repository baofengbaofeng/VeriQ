//! Dispatch after identity resolution. Borrowed handlers commit here. External work
//! explicitly releases the connection and must revalidate access on a new transaction.
use super::*;

pub(crate) async fn authorized(r: &Request<'_>, p: &[&str]) -> Result<Response> {
    let mut tx = r.app.pool.begin().await?;
    if let Some(token) = header(r.headers, "authorization")
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|s| s.starts_with("vq_plan_"))
    {
        let response = plan_tokens::authorize(&mut tx, r, p, token).await?;
        tx.commit().await?;
        return Ok(response);
    }
    if let Some(token) = header(r.headers, "authorization")
        .and_then(|h| h.strip_prefix("Bearer "))
        .filter(|t| t.starts_with("vq_ci_"))
    {
        let ["workspaces", wid, rest @ ..] = p else {
            return Err(FORBIDDEN);
        };
        let operation = match (r.method, rest) {
            ("POST", ["runs"]) => "trigger",
            ("GET", ["runs", _] | ["runs", _, "ci-report" | "junit"]) => "poll",
            ("POST", ["attempts", _, "cancel"]) => "cancel",
            _ => return Err(FORBIDDEN),
        };
        let uid = veriq_identity::service(&mut tx, digest(token), wid, operation).await?;
        let grant = access(&mut tx, uid, wid).await?;
        checked(!grant.archived || r.method == "GET", FORBIDDEN)?;
        match rest {
            ["runs", rid, ..] => {
                checked(query("SELECT id FROM veriq_runs WHERE workspace_id=? AND public_id=? AND created_by=? \
                        FOR SHARE")
                    .bind(grant
                            .w)
                    .bind(rid)
                    .bind(uid)
                    .fetch_optional(&mut *tx).await?
                    .is_some(),FORBIDDEN)?;
            }
            ["attempts", aid, "cancel"] => {
                checked(query("SELECT j.id FROM veriq_jobs j JOIN veriq_attempts a ON a.job_id=j.id WHERE \
                        j.workspace_id=? AND a.public_id=? AND j.created_by=? FOR UPDATE")
                    .bind(grant
                            .w)
                    .bind(aid)
                    .bind(uid)
                    .fetch_optional(&mut *tx).await?
                    .is_some(),FORBIDDEN)?;
            }
            _ => {}
        }
        let result = if let ["runs", rid, format @ ("ci-report" | "junit")] = rest {
            reports::ci(&mut tx, r, grant.w, rid, format).await?
        } else {
            jobs::workspace(&mut tx, r, &grant, rest).await?
        };
        tx.commit().await?;
        return Ok(result);
    }
    let uid = actor(&mut tx, r).await?;
    let token = r.bearer().or_else(|_| cookie(r))?;
    let res = match (r.method, p) {
        ("GET" | "POST", ["notifications", rest @ ..]) => {
            notifications::handle(&mut tx, r, uid, rest).await?
        }
        ("GET", ["admin", "audit"] | ["admin", "audit", "options"]) => {
            audit_read::read(&mut tx, r, uid, None, p.len() == 3).await?
        }
        ("GET", ["workspaces", wid, "audit"] | ["workspaces", wid, "audit", "options"]) => {
            audit_read::read(&mut tx, r, uid, Some(wid), p.len() == 4).await?
        }
        ("POST", ["audit", source @ ("ui-events" | "desktop-events")]) => {
            client_audit::ingest(&mut tx, r, uid, *source == "desktop-events").await?
        }
        (_, ["account", "skills", tail @ ..]) => {
            tx.commit().await?;
            return skills::account(r, uid, tail).await;
        }
        ("GET", ["account", "sessions"]) => account::list(&mut tx, r, uid, token).await?,
        ("POST" | "DELETE", ["account", "sessions" | "password", ..]) => {
            tx.commit().await?;
            return account::change(r, uid, token, &p[1..]).await;
        }
        ("POST", ["desktop", "authorize"]) => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Challenge {
                challenge: String,
            }
            checked(
                !r.headers.contains_key("authorization") && r.headers.contains_key("origin"),
                FORBIDDEN,
            )?;
            let code = secret();
            let c: Challenge = parse(r.body)?;
            checked(
                c.challenge.len() == 43
                    && c.challenge
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
                INVALID,
            )?;
            query("INSERT INTO veriq_desktop_grants(account_id,challenge,code_hash,expires_at,session_id) \
                    SELECT account_id,?,?,UTC_TIMESTAMP(6)+INTERVAL 60 SECOND,id FROM veriq_sessions WHERE \
                    token_hash=? AND account_id=?")
                .bind(c
                        .challenge)
                .bind(digest(&code))
                .bind(digest(token))
                .bind(uid)
                .execute(&mut *tx).await?;
            response(json!({"code":code}))
        }
        ("GET" | "PATCH", ["account", "preferences"]) => {
            preferences::handle(&mut tx, uid, r).await?
        }
        ("PATCH", ["account", "profile"]) => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Profile {
                display_name: String,
            }
            let input: Profile = parse(r.body)?;
            let name = input.display_name.trim();
            checked(
                !name.is_empty()
                    && name.chars().count() <= 160
                    && !name.chars().any(char::is_control),
                INVALID,
            )?;
            query("INSERT INTO veriq_account_profiles(account_id,display_name,created_by,updated_by) VALUES(?,?,\
                    ?,?) ON DUPLICATE KEY UPDATE display_name=?,updated_by=?")
                .bind(uid).bind(name).bind(uid).bind(uid).bind(name).bind(uid).execute(&mut *tx).await?;
            response(me(&mut tx, uid, token, r.scope()).await?)
        }
        ("GET", ["me"]) => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields, rename_all = "camelCase")]
            struct IdentityQuery {
                workspace_id: Option<Uuid>,
            }
            let query: IdentityQuery = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
            let target = query.workspace_id.map(|id| id.to_string());
            if let (Some(bound), Some(id)) = (r.scope(), target.as_deref()) {
                checked(bound == id, FORBIDDEN)?;
            }
            // A missing grant yields an empty membership list without hiding the signed-in identity.
            response(me(&mut tx, uid, token, target.as_deref().or(r.scope())).await?)
        }
        ("POST", ["logout"]) => {
            let _: Empty = parse(r.body)?;
            query("UPDATE veriq_sessions SET deleted=1 WHERE token_hash=?")
                .bind(digest(token))
                .execute(&mut *tx)
                .await?;
            response(json!({}))
        }
        ("POST", ["workspaces"]) => organization::change(&mut tx, r, uid, None).await?,
        ("DELETE", ["workspaces", wid]) => organization::archive(&mut tx, r, uid, wid).await?,
        ("PATCH", ["workspaces", wid]) => organization::change(&mut tx, r, uid, Some(wid)).await?,
        ("GET", ["workspaces"]) => {
            let filter: Directory = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
            response(workspaces(&mut tx, uid, r.scope(), filter).await?)
        }
        ("GET", ["reports", attempt]) => {
            report_scope(&mut tx, r, attempt).await?;
            jobs::report(&mut tx, uid, attempt, r.query).await?
        }
        ("GET", ["", "metrics"]) if r.scope().is_none() => {
            r.bearer()?;
            maintenance::metrics(
                &mut tx,
                uid,
                r.app.pools.as_deref().ok_or(BUSY)?,
                r.app.exporter.as_ref(),
            )
            .await?
        }
        (_, ["workspaces", wid, rest @ ..]) => {
            // Serialize changes before reading either membership. In particular two
            // owners may not simultaneously retire each other's grant.
            if matches!(
                (r.method, rest),
                ("PUT" | "DELETE", ["members", _])
                    | ("PUT", ["role-policy"])
                    | (
                        "POST",
                        ["identity", "invite" | "update-member" | "remove-member"]
                    )
            ) {
                query("SELECT id FROM veriq_workspaces WHERE public_id=? AND deleted=0 FOR UPDATE")
                    .bind(wid)
                    .fetch_optional(&mut *tx)
                    .await?
                    .ok_or(FORBIDDEN)?;
            }
            let mut a = access(&mut tx, uid, wid).await?;
            checked(
                !a.archived || r.method == "GET",
                Fault(409, "WORKSPACE_ARCHIVED"),
            )?;
            match (r.method, rest) {
                ("POST", ["step-files"]) => {
                    tx.commit().await?;
                    return step_files::create(r, wid, &a, step_files::Target::Step).await;
                }
                ("POST", ["attachment-library", tail @ ..]) => {
                    let target = match tail {
                        [] => step_files::Target::Library,
                        [id, "versions"] => step_files::Target::Version(library::uuid(id)?),
                        _ => return Err(MISSING),
                    };
                    tx.commit().await?;
                    return step_files::create(r, wid, &a, target).await;
                }
                (_, ["attachment-library", tail @ ..]) => {
                    library::handle(&mut tx, r, &a, tail).await?
                }
                ("GET", ["step-files", version]) if r.query.is_empty() => {
                    checked(a.edit || a.execute, FORBIDDEN)?;
                    response(
                        veriq_assets::execution::files::metadata(
                            &mut tx,
                            a.w,
                            Uuid::parse_str(version).map_err(|_| INVALID)?,
                        )
                        .await?,
                    )
                }
                ("GET", ["runs", rid, "step-files"]) if r.query.is_empty() => {
                    step_files::history(&mut tx, a.w, rid).await?
                }
                ("GET" | "POST", ["runs", run, action @ ("document" | "archive")]) => {
                    reports::document::handle(&mut tx, r, &a, run, action).await?
                }
                ("GET" | "PUT", ["agent", "profile"]) => {
                    skills::profile(&mut tx, r, &a, wid).await?
                }
                (_, ["skills", tail @ ..]) => {
                    tx.commit().await?;
                    return skills::workspace(r, &a, wid, tail).await;
                }
                ("POST", ["requirement-documents"]) => {
                    checked(a.edit, FORBIDDEN)?;
                    checked(r.query.is_empty(), INVALID)?;
                    tx.commit().await?;
                    return documents::import(r, wid, &a).await;
                }
                ("GET" | "DELETE", ["table-queries", id]) => {
                    tables::read(&mut tx, r, &a, id).await?
                }
                ("POST" | "PUT", ["table-queries", tail @ ..]) => {
                    checked(r.query.is_empty(), INVALID)?;
                    tx.commit().await?;
                    return tables::write(r, &a, wid, tail).await;
                }
                ("POST", ["resources", rid, "http-preview"]) if r.query.is_empty() => {
                    checked(a.edit, FORBIDDEN)?;
                    tx.commit().await?;
                    return resources::http_preview::run(r, &a, wid, rid).await;
                }
                ("GET", ["resources", "http-connections"]) => {
                    resources::http_preview::connections(&mut tx, r, &a, wid).await?
                }
                ("GET", ["resources", "dataset-copies"]) => {
                    resources::copies::catalog(&mut tx, r, &a).await?
                }
                ("POST", ["resources", "dataset-copies"]) => {
                    checked(a.edit && r.scope().is_none(), FORBIDDEN)?;
                    tx.commit().await?;
                    return resources::copies::copy(r, &a, wid).await;
                }
                ("GET" | "PUT", ["quality", "evidence-policy"]) => {
                    evidence::policy::handle(&mut tx, r, &a, wid).await?
                }
                (_, ["quality", "evidence-connections", tail @ ..]) => {
                    tx.commit().await?;
                    return evidence::connections::handle(r, &a, wid, tail).await;
                }
                ("GET", ["runs", run, "system-logs"]) => {
                    checked(r.scope().is_none(), FORBIDDEN)?;
                    evidence::logs::list(&mut tx, &a, run, r.query).await?
                }
                ("POST", ["runs", run, "system-logs", "collect"]) => {
                    checked(r.scope().is_none() && a.execute && a.download, FORBIDDEN)?;
                    checked(
                        r.query.is_empty() && parse::<Value>(r.body)? == json!({}),
                        INVALID,
                    )?;
                    let targets = evidence::logs::targets(&mut tx, &a, run).await?;
                    tx.commit().await?;
                    return evidence::logs::refresh(r, &a, wid, run, targets).await;
                }
                ("GET", ["runs", run, "database-evidence"]) => {
                    checked(a.database_view, FORBIDDEN)?;
                    evidence::observations::list(&mut tx, &a, wid, run, r.query).await?
                }
                ("POST", ["runs", run, "database-evidence", "verify-v2"]) => {
                    checked(a.database_view && a.database_query, FORBIDDEN)?;
                    tx.commit().await?;
                    return evidence::observations::verify(r, &a, wid, run).await;
                }
                ("GET", ["quality", "dashboard"]) => dashboard::read(&mut tx, a.w, r.query).await?,
                ("POST", ["test-defects"]) => {
                    checked(a.edit, FORBIDDEN)?;
                    checked(r.query.is_empty(), INVALID)?;
                    tx.commit().await?;
                    return defects::create(r, &a, wid).await;
                }
                ("GET", ["test-defects", id, "repair-context"]) => {
                    checked(r.query.is_empty(), INVALID)?;
                    tx.commit().await?;
                    return evidence::repair_context(r, &a, wid, id).await;
                }
                (_, ["test-defects", tail @ ..]) => defects::handle(&mut tx, r, &a, tail).await?,
                (_, ["manual-tests", tail @ ..]) => manual::handle(&mut tx, r, &a, tail).await?,
                (_, ["requirement-documents", tail @ ..]) => {
                    documents::handle(&mut tx, r, &a, tail).await?
                }
                ("GET", ["resource-version-options", tail @ ..]) => {
                    documents::options(&mut tx, r, &a, tail).await?
                }
                ("GET", ["jobs", cid]) if r.query.is_empty() => {
                    resources::publication::status(&mut tx, &a, wid, cid, false).await?
                }
                ("GET", ["jobs", cid, "validation-receipt"]) if r.query.is_empty() => {
                    resources::publication::status(&mut tx, &a, wid, cid, true).await?
                }
                (
                    "GET",
                    [
                        "resources",
                        rid,
                        "versions",
                        vid,
                        "compiled-source",
                        tail @ ..,
                    ],
                ) if matches!(tail, [] | ["files"]) => {
                    tx.commit().await?;
                    return resources::sources::get(r, &a, wid, rid, vid, !tail.is_empty()).await;
                }
                ("POST", ["draft-trials"]) if r.query.is_empty() => {
                    tx.commit().await?;
                    return resources::trials::create(r, &a, wid).await;
                }
                ("POST", ["resources", rid, "publish"]) if r.query.is_empty() => {
                    tx.commit().await?;
                    return resources::publication::publish(r, &a, wid, rid).await;
                }
                (_, ["resources", tail @ ..]) => {
                    if matches!((r.method, tail), ("POST", []) | ("PUT", [_, "draft"])) {
                        checked(a.edit || a.environment, FORBIDDEN)?;
                        tx.commit().await?;
                        return resources::save(r, wid, &a, tail).await;
                    }
                    resources::handle(&mut tx, r, &a, wid, tail).await?
                }
                (_, [route @ ("credentials" | "auth-adapters"), tail @ ..]) => {
                    environment_identity::handle(&mut tx, r, &a, wid, route, tail).await?
                }
                (_, ["service-accounts", tail @ ..]) => {
                    service_accounts::handle(&mut tx, r, &a, wid, tail).await?
                }
                ("GET" | "PUT", ["role-policy"]) => policy::handle(&mut tx, r, &a, wid).await?,
                ("GET", []) => response(workspace_detail(&mut tx, uid, wid).await?),
                ("GET", ["attempts", aid, "source-evidence"]) => {
                    checked(a.download && r.scope().is_none(), FORBIDDEN)?;
                    evidence::attempts::list(&mut tx, a.w, aid, r.query).await?
                }
                ("GET", ["attempts", aid, action @ ("history" | "artifacts")]) => {
                    reports::attempt(&mut tx, a.w, aid, action, r.query).await?
                }
                ("GET", ["runs"]) => reports::read(&mut tx, a.w, &[], r.query).await?,
                ("GET", ["runs", rid, format @ ("ci-report" | "junit")]) => {
                    reports::ci(&mut tx, r, a.w, rid, format).await?
                }
                ("GET", ["runs", rid, action, tail @ ..]) => {
                    let mut route = vec![*rid, *action];
                    route.extend_from_slice(tail);
                    reports::read(&mut tx, a.w, &route, r.query).await?
                }
                (_, ["execution-plans", tail @ ..]) => {
                    console_plans::handle(&mut tx, r, &a, wid, tail).await?
                }
                ("POST", ["runs", rid, "cancel"]) => {
                    console_plans::cancel(&mut tx, r, &a, rid).await?
                }
                ("POST", ["plans", action]) => {
                    checked(a.edit && a.execute, FORBIDDEN)?;
                    let result = veriq_plans::dispatch(&mut tx, a.w, uid, action, parse(r.body)?)
                        .await
                        .map_err(|e| Fault(e.status, e.code))?;
                    audit(&mut tx, a.w, &uid.to_string(), action, wid, r.rid).await?;
                    response(result)
                }
                ("POST", ["identity", action]) => {
                    checked(a.members, FORBIDDEN)?;
                    let result =
                        veriq_identity::dispatch(&mut tx, a.w, uid, action, parse(r.body)?).await?;
                    audit(&mut tx, a.w, &uid.to_string(), action, wid, r.rid).await?;
                    response(result)
                }
                (
                    _,
                    [
                        "ai",
                        head @ ("providers" | "generations" | "context"),
                        tail @ ..,
                    ],
                ) if r.method != "POST"
                    || *head != "providers"
                    || !tail.is_empty()
                    || parse::<Value>(r.body)? != json!({}) =>
                {
                    tx.commit().await?;
                    return providers::handle(r, &a, wid, head, tail).await;
                }
                (_, ["agent", tail @ ..]) => {
                    tx.commit().await?;
                    return providers::assistant::handle(r, &a, wid, tail).await;
                }
                ("GET", ["mcp-operations", id]) | ("POST", ["mcp-operations", id, "decision"]) => {
                    checked(
                        a.edit && r.scope().is_none() && !r.headers.contains_key("authorization"),
                        FORBIDDEN,
                    )?;
                    checked(r.query.is_empty(), INVALID)?;
                    let id = Uuid::parse_str(id).map_err(|_| INVALID)?;
                    let decision = if r.method == "POST" {
                        #[derive(Deserialize)]
                        #[serde(rename_all = "UPPERCASE")]
                        enum Decision {
                            Approve,
                            Reject,
                        }
                        #[derive(Deserialize)]
                        #[serde(rename_all = "camelCase", deny_unknown_fields)]
                        struct Input {
                            decision: Decision,
                            payload_hash: String,
                        }
                        let value: Input = parse(r.body)?;
                        checked(
                            value.payload_hash.len() == 64
                                && value
                                    .payload_hash
                                    .bytes()
                                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
                            INVALID,
                        )?;
                        Some((
                            value.payload_hash,
                            matches!(value.decision, Decision::Approve),
                        ))
                    } else {
                        checked(r.body.is_empty(), INVALID)?;
                        None
                    };
                    let data = veriq_intelligence::review_mcp(
                        &mut tx,
                        &digest(token),
                        a.w,
                        uid,
                        id,
                        decision,
                    )
                    .await
                    .map_err(|e| Fault(e.status, e.code))?;
                    response(json!({"requestId":r.rid,"data":data}))
                }
                ("POST", ["ai", action]) => {
                    let value = parse(r.body)?;
                    tx.commit().await?;
                    let result = veriq_intelligence::dispatch_tracked(
                        &r.app.pool,
                        digest(token),
                        a.w,
                        uid,
                        action,
                        value,
                        r.app.shutdown.enter()?,
                    )
                    .await
                    .map_err(|e| Fault(e.status, e.code))?;
                    if *action == "events"
                        && header(r.headers, "accept") == Some("text/event-stream")
                    {
                        let mut encoded = String::new();
                        for item in result["items"].as_array().ok_or(BUSY)? {
                            encoded.push_str(&format!(
                                "id: {}\ndata: {}\n\n",
                                item["cursor"],
                                veriq_crypto::canonical_json(item.clone())
                            ));
                        }
                        encoded.push_str(&format!("event: status\ndata: {}\n\n", result["status"]));
                        return Ok(
                            ([("content-type", "text/event-stream")], encoded).into_response()
                        );
                    }
                    return Ok(response(result));
                }
                ("POST", ["assets", action @ ("check-evidence" | "capture-evidence")]) => {
                    tx.commit().await?;
                    return evidence::handle(r, wid, &a, action).await;
                }
                ("POST", ["assets", action]) => {
                    let write = !action.starts_with("get-") && !action.starts_with("list-");
                    let allowed = |grant: &Access| match *action {
                        "get-source" | "get-attachment" => grant.download,
                        "rotate-credential" => grant.environment && grant.edit,
                        "record-step" | "complete-manual" => grant.execute,
                        _ => !write || grant.edit,
                    };
                    checked(allowed(&a), FORBIDDEN)?;
                    tx.commit().await?;
                    let input = veriq_assets::prepare(a.w, action, parse(r.body)?).await?;
                    r.recheck().await?;
                    tx = r.app.pool.begin().await?;
                    checked(actor(&mut tx, r).await? == uid, FORBIDDEN)?;
                    let original = a.w;
                    a = access(&mut tx, uid, wid).await?;
                    checked(a.w == original && !a.archived && allowed(&a), FORBIDDEN)?;
                    let output = veriq_assets::dispatch(&mut tx, a.w, a.uid, action, input).await?;
                    if write {
                        audit(&mut tx, a.w, &uid.to_string(), action, wid, r.rid).await?;
                    }
                    response(output)
                }
                ("PUT" | "DELETE", ["members", target]) => {
                    checked(a.members && r.query.is_empty(), FORBIDDEN)?;
                    let data = veriq_identity::change_membership(
                        &mut tx,
                        a.w,
                        uid,
                        Uuid::parse_str(target).map_err(|_| INVALID)?,
                        r.method == "DELETE",
                        parse(r.body)?,
                    )
                    .await?;
                    audit(
                        &mut tx,
                        a.w,
                        &uid.to_string(),
                        if r.method == "DELETE" {
                            "member.remove"
                        } else {
                            "member.change"
                        },
                        target,
                        r.rid,
                    )
                    .await?;
                    response(data)
                }
                ("GET", ["members"]) => device_access::members(&mut tx, r, &a).await?,
                (_, ["offline-packages", path @ ..]) => {
                    offline::handle(&mut tx, r, &a, wid, path).await?
                }
                (_, ["devices", path @ ..]) => device_access::handle(&mut tx, r, &a, path).await?,
                _ => jobs::workspace(&mut tx, r, &a, rest).await?,
            }
        }
        _ => return Err(MISSING),
    };
    tx.commit().await?;
    if r.method == "GET" && matches!(p, ["me"] | ["account", "sessions"]) {
        // Best-effort session activity, never extend the grant lifetime.
        let _ = query(
            "UPDATE veriq_sessions SET updated_at=UTC_TIMESTAMP(6) WHERE token_hash=? AND deleted=0
            AND updated_at<UTC_TIMESTAMP(6)-INTERVAL 1 MINUTE",
        )
        .bind(digest(token))
        .execute(&r.app.pool)
        .await;
    }
    Ok(res)
}
