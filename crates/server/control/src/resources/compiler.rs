//! Compiler results are stored independently of the SQL lease. A stale worker
//! may write the same content-addressed object but cannot issue a receipt.
use super::*;
use anyhow::ensure;
pub(crate) fn key(hash: &[u8]) -> String {
    format!("c0/{}/{}", hex::encode(&hash[..2]), hex::encode(hash))
}

fn tool_major(version: &Value, expected: &str) -> bool {
    let Some(text) = version.as_str() else {
        return false;
    };
    let mut parts = text.split('.');
    parts.next() == Some(expected)
        && parts.all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

async fn stage(app: &App, output: &Value, source: &Value) -> Result<Vec<u8>> {
    checked(output["diagnostics"] == json!([]), INVALID)?;
    let bytes = output["bundle"].as_str().ok_or(INVALID)?.as_bytes();
    let bundle: Value = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    checked(
        bundle["sourceHash"] == source["sourceHash"]
            && bundle["engineVersion"] == snapshot::VERSION
            && bundle["compilerVersion"] == snapshot::VERSION
            && tool_major(&bundle["typescript"], "5")
            && tool_major(&bundle["node"], "24")
            && bundle["files"]["source/context.js"].is_string()
            && bundle["cases"].is_array(),
        INVALID,
    )?;
    let hash = digest(bytes);
    let name = key(&hash);
    app.store.put(&name, bytes).await?;
    checked(digest(app.store.get(&name).await?) == hash, BUSY)?;
    Ok(hash)
}

pub(crate) async fn finish(
    app: &App,
    row: &MySqlRow,
    fence: i64,
    output: Value,
) -> anyhow::Result<bool> {
    let w: i64 = row.try_get("workspace_id")?;
    let pk: i64 = row.try_get("id")?;
    let uid: i64 = row.try_get("created_by")?;
    let source: String = row.try_get("source")?;
    let input: Value = serde_json::from_str(&source)?;
    let staged = stage(app, &output, &input).await;
    let mut tx = app.pool.begin().await?;
    let Some(current)=query("SELECT c.source,c.engine,v.source_hash,v.candidate_id,d.document_hash,d.revision,\
            r.kind,r.public_id,w.public_id AS wid,r.archived
        FROM veriq_compilations c JOIN veriq_draft_validations v ON v.workspace_id=c.workspace_id AND \
            v.compilation_id=c.id
        JOIN veriq_authoring_resources r ON r.id=v.resource_id AND r.workspace_id=v.workspace_id
        JOIN veriq_authoring_drafts d ON d.workspace_id=v.workspace_id AND d.id=v.draft_id
        JOIN veriq_workspaces w ON w.id=v.workspace_id
        WHERE c.workspace_id=? AND c.id=? AND c.created_by=? AND c.fence=? AND c.state='COMPILING' AND \
            c.deadline>UTC_TIMESTAMP(6)
        AND c.deleted=0 AND v.deleted=0 AND v.receipt_id IS NULL FOR UPDATE")
        .bind(w).bind(pk).bind(uid).bind(fence).fetch_optional(&mut *tx).await? else{return Ok(false)};
    let wid: &str = current.try_get("wid")?;
    let rid: &str = current.try_get("public_id")?;
    let kind: &str = current.try_get("kind")?;
    let allowed=auth::access(&mut tx,uid,wid).await.and_then(|a|may_edit(&a,kind)).is_ok()
        &&query("SELECT a.id FROM veriq_accounts a LEFT JOIN veriq_account_security s ON s.account_id=a.id \
                WHERE a.id=? AND a.deleted=0 AND COALESCE(s.disabled,0)=0 FOR SHARE")
            .bind(uid)
            .fetch_optional(&mut *tx).await?
            .is_some();
    let valid = allowed
        && !current.try_get::<bool, _>("archived")?
        && current.try_get::<&str, _>("engine")? == editor_engine()
        && current.try_get::<&str, _>("source")? == source
        && input["workspaceId"] == wid
        && input["validationTarget"]["versionId"] == current.try_get::<&str, _>("candidate_id")?
        && input["validationTarget"]["revision"] == current.try_get::<i64, _>("revision")?
        && input["validationTarget"]["resourceId"] == rid
        && input["sourceHash"] == hex::encode(current.try_get::<Vec<u8>, _>("source_hash")?);
    let (state, diagnostics) = if let Ok(hash) = staged
        && valid
    {
        let changed=query("UPDATE veriq_draft_validations SET receipt_id=?,bundle_hash=?,\
                validated_at=UTC_TIMESTAMP(6) WHERE workspace_id=? AND compilation_id=? AND receipt_id IS NULL")
        .bind(id()).bind(hash).bind(w).bind(pk).execute(&mut *tx).await?;
        ensure!(changed.rows_affected() == 1, "Duplicate validation proof");
        ("VALIDATED", json!([]))
    } else {
        let safe = output["diagnostics"]
            .as_array()
            .filter(|items| valid && !items.is_empty() && items.iter().all(|v| v.is_object()));
        let issues = if let Some(items) = safe {
            json!(items)
        } else {
            json!([{
                "path": "",
                "pathStatus": "REDACTED",
                "code": if valid{"COMPILER_UNAVAILABLE"}else{"VALIDATION_REVOKED"},
                "message": "Validation could not be completed."
            }])
        };
        ("FAILED", issues)
    };
    let changed = query(
        "UPDATE veriq_compilations SET state=?,diagnostics=? WHERE workspace_id=? AND id=? AND \
            fence=? AND deadline>UTC_TIMESTAMP(6) AND state='COMPILING'",
    )
    .bind(state)
    .bind(diagnostics.to_string())
    .bind(w)
    .bind(pk)
    .bind(fence)
    .execute(&mut *tx)
    .await?;
    ensure!(changed.rows_affected() == 1, "Expired compiler lease");
    audit(
        &mut tx,
        w,
        &uid.to_string(),
        state,
        row.try_get("public_id")?,
        &id(),
    )
    .await
    .map_err(|_| anyhow::anyhow!("audit failed"))?;
    tx.commit().await?;
    Ok(true)
}

#[test]
fn accepts_toolchain_patch_changes_only_within_major() {
    for version in ["24", "24.20.0", "24.22.3"] {
        assert!(tool_major(&json!(version), "24"));
    }
    for version in ["240.1", "23.99.0", "24.x", "24..3", "24."] {
        assert!(!tool_major(&json!(version), "24"));
    }
}
