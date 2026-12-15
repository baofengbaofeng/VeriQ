use super::*;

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
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    id: Uuid,
    digest: String,
    approve: bool,
}

fn change(id: &str, revision: i64, title: &str) -> Value {
    json!({"operation":"open-defect","manualId":id,"expectedRevision":revision,"title":title})
}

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
            let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
            let id = Uuid::new_v4().to_string();
            query("INSERT INTO mcp_grants(workspace_id,public_id,token_hash,membership_revision,expires_at,created_by,updated_by)
                VALUES(?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 1 HOUR,?,?)")
                .bind(a.w).bind(&id).bind(hash(&token)).bind(a.revision).bind(a.user).bind(a.user).execute(&mut *db).await?;
            a.audit(db, "mcp.grant", &id).await?;
            return Ok(json!({"id":id,"token":token,"expiresIn":3600}));
        }
        "revoke-mcp" => {
            let id = parse::<Id>(input)?.id.to_string();
            let count=query("UPDATE mcp_grants SET deleted=1 WHERE workspace_id=? AND created_by=? AND public_id=? AND deleted=0")
                .bind(a.w).bind(a.user).bind(&id).execute(&mut *db).await?.rows_affected();
            check(count == 1, MISSING)?;
            a.audit(db, "mcp.revoke", &id).await?;
            return Ok(json!({}));
        }
        "propose" => {
            let p: Proposal = parse(input)?;
            text(&p.title, 200)?;
            let mid = p.manual_id.to_string();
            let target: i64 = query_scalar(
                "SELECT id FROM manual_tests WHERE workspace_id=? AND public_id=? AND revision=?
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
            query("INSERT INTO approvals(workspace_id,public_id,grant_id,manual_id,target_revision,membership_revision,title,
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
    let (id, decision) = if action == "decide" {
        check(a.web, FORBIDDEN)?;
        let d: Decision = parse(input)?;
        (d.id.to_string(), Some(d))
    } else {
        (parse::<Id>(input)?.id.to_string(), None)
    };
    let row = query(
        "SELECT p.id,p.title,p.digest,p.state,p.grant_id,p.target_revision,p.membership_revision,
        t.public_id,t.revision FROM approvals p JOIN manual_tests t ON t.workspace_id=p.workspace_id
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
    if action == "apply" || a.grant.is_some() {
        check(grant == a.grant, FORBIDDEN)?;
    }
    if let Some(grant) = grant {
        query(
            "SELECT id FROM mcp_grants WHERE workspace_id=? AND id=? AND created_by=? AND deleted=0
            AND expires_at>UTC_TIMESTAMP(6) FOR SHARE",
        )
        .bind(a.w)
        .bind(grant)
        .bind(a.user)
        .fetch_optional(&mut *db)
        .await?
        .ok_or(FORBIDDEN)?;
    }
    let revision: i64 = row.get("revision");
    check(
        row.get::<i64, _>("membership_revision") == a.revision,
        FORBIDDEN,
    )?;
    check(row.get::<i64, _>("target_revision") == revision, STALE)?;
    let mid: String = row.get("public_id");
    let title: String = row.get("title");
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
    if let Some(d) = decision {
        check(state == "PENDING" && d.digest == hex::encode(digest), STALE)?;
        let status = if d.approve { "APPROVED" } else { "REJECTED" };
        query("UPDATE approvals SET state=? WHERE id=?")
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
    if state == "APPLIED" {
        return Ok(query_scalar(
            "SELECT receipt FROM tool_receipts WHERE workspace_id=? AND approval_id=?",
        )
        .bind(a.w)
        .bind(key)
        .fetch_one(db)
        .await?);
    }
    check(state == "APPROVED", STALE)?;
    let receipt = veriq_assets::dispatch(
        db,
        a.w,
        a.user,
        "open-defect",
        json!({"manualId":mid,"title":title}),
    )
    .await
    .map_err(|e| error(e.status, e.code))?;
    query("INSERT INTO tool_receipts(workspace_id,approval_id,receipt,created_by,updated_by) VALUES(?,?,?,?,?)")
        .bind(a.w).bind(key).bind(&receipt).bind(a.user).bind(a.user).execute(&mut *db).await?;
    query("UPDATE approvals SET state='APPLIED' WHERE id=?")
        .bind(key)
        .execute(&mut *db)
        .await?;
    a.audit(db, "defect.apply", &id).await?;
    Ok(receipt)
}
