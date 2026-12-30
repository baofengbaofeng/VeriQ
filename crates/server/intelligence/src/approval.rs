//! Separate proposal, employee decision and application into independent transactions. The approval row
//! binds one reviewed change to its author, grant and target revision. A durable tool receipt makes
//! repeated application safe while those bindings remain valid.
use super::*;

/// Select the failed or blocked manual test exactly as the proposer saw it. The requester supplies a
/// proposed title, while the service fixes the operation and resolves the target workspace.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Proposal {
    manual_id: Uuid,
    expected_revision: i64,
    title: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Id {
    id: Uuid,
}
/// Confirm or reject the exact digest displayed during review. This payload cannot replace any field of
/// the proposed change.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    id: Uuid,
    digest: String,
    approve: bool,
}

/// Construct the public change used both at proposal time and during subsequent review. Any field that
/// could alter the resulting defect must remain represented in this projection.
fn change(id: &str, revision: i64, title: &str) -> Value {
    json!({"operation":"open-defect","manualId":id,"expectedRevision":revision,"title":title})
}

/// Advance an approval under the caller's transaction. A Web session can make a decision, and the
/// original proposing authority can consume it. The stdio entry point additionally restricts which
/// actions can reach this dispatcher.
pub(super) async fn command(
    db: &mut MySqlConnection,
    a: Actor,
    action: &str,
    input: Value,
) -> Result<Value> {
    check(a.web || a.grant.is_some(), FORBIDDEN)?;
    match action {
        "grant-mcp" => {
            let _: Empty = parse(input)?;
            // Expose the new bearer value only to the issuing session. Store its digest, expiry and
            // current membership revision together so a later permission change invalidates this
            // delegation.
            let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
            let id = Uuid::new_v4().to_string();
            query("INSERT INTO veriq_mcp_grants(workspace_id,public_id,token_hash,membership_revision,\
                    expires_at,created_by,updated_by)
                VALUES(?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 1 HOUR,?,?)")
                .bind(a
                    .w)
                .bind(&id)
                .bind(hash(&token))
                .bind(a
                    .revision)
                .bind(a
                    .user)
                .bind(a
                    .user)
                .execute(&mut *db).await?;
            a.audit(db, "mcp.grant", &id).await?;
            return Ok(json!({"id":id,"token":token,"expiresIn":3600}));
        }
        "revoke-mcp" => {
            let id = parse::<Id>(input)?.id.to_string();
            // Scope revocation to the grant's creator as well as its workspace. Another editor in the
            // same workspace cannot withdraw this employee's delegation by knowing its public ID.
            let count = query(
                "UPDATE veriq_mcp_grants SET deleted=1 WHERE workspace_id=? AND created_by=? AND \
                    public_id=? AND deleted=0",
            )
            .bind(a.w)
            .bind(a.user)
            .bind(&id)
            .execute(&mut *db)
            .await?
            .rows_affected();
            check(count == 1, MISSING)?;
            a.audit(db, "mcp.revoke", &id).await?;
            return Ok(json!({}));
        }
        "propose" => {
            let p: Proposal = parse(input)?;
            text(&p.title, 200)?;
            let mid = p.manual_id.to_string();
            // Lock the exact failing revision while recording the proposed change. A later test edit
            // must force a new proposal even when the edited test is still failing.
            let target: i64 = query_scalar(
                "SELECT id FROM veriq_manual_tests WHERE workspace_id=? AND public_id=? AND revision=?
                AND outcome IN ('FAILED','BLOCKED') AND deleted=0 FOR SHARE",
            )
            .bind(a.w)
            .bind(&mid)
            .bind(p.expected_revision)
            .fetch_one(&mut *db)
            .await?;
            let change = change(&mid, p.expected_revision, &p.title);
            let digest = hash(veriq_crypto::canonical_json(change.clone()));
            let id = Uuid::new_v4().to_string();
            query("INSERT INTO veriq_approvals(workspace_id,public_id,grant_id,manual_id,target_revision,\
                    membership_revision,title,
                digest,state,expires_at,created_by,updated_by)
                VALUES(?,?,?,?,?,?,?,?,'PENDING',UTC_TIMESTAMP(6)+INTERVAL 15 MINUTE,?,?)")
                .bind(a.w).bind(&id).bind(a.grant).bind(target).bind(p.expected_revision).bind(a.revision)
                .bind(&p.title).bind(&digest).bind(a.user).bind(a.user).execute(&mut *db).await?;
            a.audit(db, "defect.propose", &id).await?;
            return Ok(
                json!({"id":id,"change":change,"digest":hex::encode(digest),"state":"PENDING"}),
            );
        }
        _ => {}
    }
    // Only a Web actor may submit a decision. Reading or applying an operation accepts an ID alone,
    // keeping the stored title and revision authoritative.
    let (id, decision) = if action == "decide" {
        check(a.web, FORBIDDEN)?;
        let d: Decision = parse(input)?;
        (d.id.to_string(), Some(d))
    } else {
        (parse::<Id>(input)?.id.to_string(), None)
    };
    // Lock the proposal and eligible manual test together before resolving the action. Ownership and
    // expiry are required even when a caller only wants to recover an application receipt.
    let row = query(
        "SELECT p.id,p.title,p.digest,p.state,p.grant_id,p.target_revision,p.membership_revision,
        t.public_id,t.revision FROM veriq_approvals p JOIN veriq_manual_tests t ON t.workspace_id=p.workspace_id
        AND t.id=p.manual_id AND t.deleted=0 AND t.outcome IN ('FAILED','BLOCKED')
        WHERE p.workspace_id=? AND p.created_by=? AND p.public_id=?
        AND p.deleted=0 AND p.expires_at>UTC_TIMESTAMP(6) FOR UPDATE",
    )
    .bind(a.w)
    .bind(a.user)
    .bind(&id)
    .fetch_one(&mut *db)
    .await?;
    let grant = row.get::<Option<i64>, _>("grant_id");
    // The owning employee can review a delegated proposal through the browser. Applying it requires the
    // same delegation that created it, preventing a different grant from consuming the approval.
    if action == "apply" || a.grant.is_some() {
        check(grant == a.grant, FORBIDDEN)?;
    }
    // Check the originating grant even for a browser review. The reviewer still has a live session
    // after revoking an integration, but that session cannot keep the proposal usable.
    if let Some(grant) = grant {
        query(
            "SELECT id FROM veriq_mcp_grants WHERE workspace_id=? AND id=? AND created_by=? AND deleted=0
            AND expires_at>UTC_TIMESTAMP(6) FOR SHARE",
        )
        .bind(a.w)
        .bind(grant)
        .bind(a.user)
        .fetch_optional(&mut *db)
        .await?
        .ok_or(FORBIDDEN)?;
    }
    // Permission changes and target edits invalidate different parts of the review. Compare both
    // revisions before reconstructing the payload or returning its current status.
    let revision: i64 = row.get("revision");
    check(
        row.get::<i64, _>("membership_revision") == a.revision,
        FORBIDDEN,
    )?;
    check(row.get::<i64, _>("target_revision") == revision, STALE)?;
    let mid: String = row.get("public_id");
    let title: String = row.get("title");
    // Rebuild the reviewed operation from locked fields. An approval ID alone cannot establish that the
    // current action still describes exactly what the reviewer saw.
    let change = change(&mid, revision, &title);
    let digest = hash(veriq_crypto::canonical_json(change.clone()));
    check(row.get::<Vec<u8>, _>("digest") == digest, STALE)?;
    let key: i64 = row.get("id");
    let state: String = row.get("state");
    if action == "approval" {
        return Ok(
            json!({"id":id,"state":state,"change":change,"digest":hex::encode(digest),"mcp":grant.is_some()}),
        );
    }
    // A decision consumes the pending state once and never creates the defect itself. A repeated
    // decision must fail even when it agrees with the stored answer.
    if let Some(d) = decision {
        check(state == "PENDING" && d.digest == hex::encode(digest), STALE)?;
        let status = if d.approve { "APPROVED" } else { "REJECTED" };
        query("UPDATE veriq_approvals SET state=? WHERE id=?")
            .bind(status)
            .bind(key)
            .execute(&mut *db)
            .await?;
        a.audit(
            db,
            if d.approve {
                "defect.approve"
            } else {
                "defect.reject"
            },
            &id,
        )
        .await?;
        return Ok(json!({"id":id,"state":status}));
    }
    check(action == "apply", INVALID)?;
    // A response may be lost after commit. Recover the receipt only after all live scope and revision
    // checks, without invoking the asset operation or emitting a second success audit.
    if state == "APPLIED" {
        return Ok(query_scalar(
            "SELECT receipt FROM veriq_tool_receipts WHERE workspace_id=? AND approval_id=?",
        )
        .bind(a.w)
        .bind(key)
        .fetch_one(db)
        .await?);
    }
    check(state == "APPROVED", STALE)?;
    // Use the same domain operation as an interactive defect write. Its result, the receipt and the
    // APPLIED transition must commit together to avoid creating a second defect on retry.
    let receipt = veriq_assets::dispatch(
        db,
        a.w,
        a.user,
        "open-defect",
        json!({"manualId":mid,"title":title}),
    )
    .await
    .map_err(|e| error(e.status, e.code))?;
    query("INSERT INTO veriq_tool_receipts(workspace_id,approval_id,receipt,created_by,updated_by) VALUES(?,?,?,?,?)")
        .bind(a.w).bind(key).bind(&receipt).bind(a.user).bind(a.user).execute(&mut *db).await?;
    query("UPDATE veriq_approvals SET state='APPLIED' WHERE id=?")
        .bind(key)
        .execute(&mut *db)
        .await?;
    a.audit(db, "defect.apply", &id).await?;
    Ok(receipt)
}

/// The HTTP adapter has already bound the employee cookie and, for a write,
/// validated Origin and CSRF. Re-check entitlement on this same transaction.
/// Return the complete review projection for a read or a status receipt for a decision. The route
/// accepts only proposals issued through MCP and distinguishes expired operations from missing or
/// inaccessible ones.
pub async fn review_mcp(
    db: &mut MySqlConnection,
    token: &[u8],
    workspace: i64,
    user: i64,
    id: Uuid,
    decision: Option<(String, bool)>,
) -> Result<Value> {
    let actor = authorize(db, token, workspace, user).await?;
    check(actor.web, FORBIDDEN)?;
    // A native Web proposal must not become reviewable at the MCP URL.
    let row = query("SELECT w.public_id,w.name,COALESCE(k.workspace_key,w.public_id) AS directory_key,
        DATE_FORMAT(p.expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS expires,
        CAST(p.expires_at<=UTC_TIMESTAMP(6) AS SIGNED) AS expired
        FROM veriq_approvals p JOIN veriq_workspaces w ON w.id=p.workspace_id AND w.deleted=0
        LEFT JOIN veriq_workspace_keys k ON k.workspace_id=w.id AND k.deleted=0
        WHERE p.workspace_id=? AND p.public_id=? AND p.created_by=? AND p.grant_id IS NOT NULL AND p.deleted=0
        FOR UPDATE OF p")
        .bind(workspace).bind(id.to_string()).bind(user).fetch_optional(&mut *db).await?.ok_or(MISSING)?;
    check(
        row.get::<i64, _>("expired") == 0,
        error(410, "OPERATION_EXPIRED"),
    )?;
    // Both paths go through the ordinary command checks, including membership, grant validity and the
    // current test revision. The route-specific lookup cannot substitute for those checks.
    let reading = decision.is_none();
    let result = match decision {
        None => command(db, actor, "approval", json!({"id":id})).await?,
        Some((digest, approve)) => {
            command(
                db,
                actor,
                "decide",
                json!({"id":id,"digest":digest,"approve":approve}),
            )
            .await?
        }
    };
    let state = match result["state"].as_str().ok_or(STORAGE)? {
        "PENDING" => "PENDING_APPROVAL",
        s @ ("APPROVED" | "REJECTED" | "APPLIED") => s,
        _ => return Err(STORAGE),
    };
    let mut data = json!({
        "operationId": id,
        "action": "open-defect",
        "status": state,
        "expiresAt": row.get::<String,_>("expires")
    });
    // Expose the payload hash with the exact title and target used to construct it. A decision response
    // needs only the resulting status and must not republish the change as a fresh proposal.
    if reading {
        let change = &result["change"];
        data["workspaceId"] = json!(row.get::<String, _>("public_id"));
        data["workspaceName"] = json!(row.get::<String, _>("name"));
        data["workspaceKey"] = json!(row.get::<String, _>("directory_key"));
        data["summary"] = json!(format!(
            "Open a defect for manual test revision {}.",
            change["expectedRevision"]
        ));
        data["diff"] = json!([{
            "path": "title",
            "changeType": "ADD",
            "before": null,
            "after": change["title"],
            "redacted": false
        }]);
        data["referenceIds"] = json!([change["manualId"]]);
        data["payloadHash"] = result["digest"].clone();
    }
    Ok(data)
}
