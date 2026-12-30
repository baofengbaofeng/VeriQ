//! Employee-only membership edits. The caller holds the workspace row lock
//! before checking the acting account. Every edit compares the displayed revision.
use super::*;

/// Removal carries only an optimistic concurrency check. A role or status in this request would imply an
/// update the removal path cannot honor.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Remove {
    expected_revision: i64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Update {
    expected_revision: i64,
    role: String,
    status: String,
}

/// Change another employee's workspace access under the caller's workspace lock. Distinguish a
/// reversible suspension from removal using a marker tied to the resulting membership revision. Return
/// the updated row for edits and an empty object for removal.
pub async fn change_membership(
    db: &mut Db,
    w: i64,
    actor: i64,
    target: Uuid,
    remove: bool,
    input: Value,
) -> Result<Value> {
    let (revision, grant, enabled) = if remove {
        (parse::<Remove>(input)?.expected_revision, None, false)
    } else {
        let edit: Update = parse(input)?;
        // Owner is a valid stored role but requires checks against the acting member later in this
        // transaction. All other roles use the ordinary grant vocabulary.
        if edit.role != "OWNER" {
            role(&edit.role)?;
        }
        let enabled = match edit.status.as_str() {
            "ACTIVE" => true,
            "DISABLED" => false,
            _ => return Err(INVALID),
        };
        (edit.expected_revision, Some(edit.role), enabled)
    };
    if revision <= 0 {
        return Err(INVALID);
    }
    require_admin(db, w, actor).await?;
    // Member-management permission alone cannot transfer ownership. Read the actor's role in the same
    // workspace and retain the shared lock while deciding which target edits are permitted.
    let owner = query_scalar::<_, String>(
        "SELECT role FROM veriq_memberships WHERE workspace_id=? AND \
            account_id=? AND deleted=0 FOR SHARE",
    )
    .bind(w)
    .bind(actor)
    .fetch_one(&mut *db)
    .await?
        == "OWNER";
    // A deleted grant can be edited only if a current suspension explains its absence. Exclude service
    // accounts and take the employee label and account-disabled flag from the same locked view.
    let row=query("SELECT m.id,m.revision,m.role,m.deleted,m.account_id,a.email,
        COALESCE(p.display_name,a.email) AS label,CAST(IFNULL(s.disabled,0) AS SIGNED) AS disabled
        FROM veriq_memberships m JOIN veriq_accounts a ON a.id=m.account_id
        LEFT JOIN veriq_account_profiles p ON p.account_id=a.id AND p.deleted=0
        LEFT JOIN veriq_account_security s ON s.account_id=a.id
        LEFT JOIN veriq_membership_suspensions ms ON ms.workspace_id=m.workspace_id AND ms.membership_id=m.id \
            AND ms.revision=m.revision AND ms.deleted=0
        WHERE m.workspace_id=? AND a.public_id=? AND a.deleted=0 AND a.password_hash<>'SERVICE_DISABLED'
        AND (m.deleted=0 OR ms.id IS NOT NULL) FOR UPDATE OF m FOR SHARE OF a,s,p")
        .bind(w).bind(target.to_string()).fetch_one(&mut *db).await?;
    let current = row.try_get::<&str, _>("role")?;
    let disabled = row.try_get::<i64, _>("disabled")? != 0;
    // Only a different active owner may change an owner. This also keeps
    // the last owner in place without a separate, racy count.
    if row.try_get::<i64, _>("account_id")? == actor
        || (!owner && (current == "OWNER" || grant.as_deref() == Some("OWNER")))
    {
        return Err(DENIED);
    }
    // Membership deletion is the inverse of the requested enabled flag. An unchanged role and
    // activation state is a conflict, as is activating or newly granting ownership to a disabled
    // account.
    if revision != row.try_get::<i64, _>("revision")?
        || grant.as_deref() == Some(current) && enabled != row.try_get::<bool, _>("deleted")?
        || grant.as_deref() == Some("OWNER") && disabled && (enabled || current != "OWNER")
    {
        return Err(CONFLICT);
    }
    let pk: i64 = row.try_get("id")?;
    query("UPDATE veriq_memberships SET deleted=?,role=COALESCE(?,role),revision=revision+1,updated_by=? WHERE \
            id=? AND workspace_id=?")
        .bind(!enabled).bind(&grant).bind(actor).bind(pk).bind(w).execute(&mut *db).await?;
    // Attach the suspension to the incremented revision. Activation and removal retire that marker,
    // preventing a later lookup from reviving an obsolete administrative decision.
    if !enabled && !remove {
        query("INSERT INTO veriq_membership_suspensions(workspace_id,membership_id,revision,created_by,updated_by)
        VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE revision=?,deleted=0,updated_by=?")
        .bind(w)
            .bind(pk)
            .bind(revision+1)
            .bind(actor)
            .bind(actor)
            .bind(revision+1)
            .bind(actor)
            .execute(&mut *db).await?;
    } else {
        query("UPDATE veriq_membership_suspensions SET deleted=1,updated_by=? WHERE workspace_id=? AND \
                membership_id=? AND deleted=0")
            .bind(actor).bind(w).bind(pk).execute(&mut *db).await?;
    }
    // A removed employee has no editable membership projection. Do not echo the previously locked
    // profile as if it still represented a current row.
    if remove {
        return Ok(json!({}));
    }
    Ok(
        json!({"userId":target,"email":row.try_get::<&str,_>("email")?,"displayName":row.try_get::<&str,_>("label")?,
    "userDisabled":disabled,"role":grant,"status":if enabled{"ACTIVE"}else{"DISABLED"},"revision":revision+1}),
    )
}
