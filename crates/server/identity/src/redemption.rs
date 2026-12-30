//! Verify password material outside SQL, then consume a single link after rechecking both
//! the issuer's authorization and the target's identity under row locks.

use super::*;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};
use sqlx::MySqlPool;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Redeem {
    token: String,
    password: String,
}

/// Carry the observed password state across the gap between the initial lookup and the locked
/// transaction. An absent replacement means the employee authenticated an existing account without
/// requesting a password change.
struct Proof {
    previous: Option<String>,
    replacement: Option<String>,
}

/// Run password work on the blocking pool before acquiring transaction locks. Reject excess demand at
/// admission so cancelled clients cannot leave an unbounded queue of expensive jobs.
async fn prove(password: String, previous: Option<String>, reset: bool) -> Result<Proof> {
    static HASHERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);
    let permit = HASHERS.try_acquire().map_err(|_| UNAVAILABLE)?;
    tokio::task::spawn_blocking(move || {
        // Keep the permit inside the blocking task. Dropping its async waiter does not stop password
        // hashing, so releasing capacity in the waiter would undercount active work.
        let _permit = permit;
        let hasher = Argon2::default();
        if !reset && let Some(hash) = &previous {
            // A workspace invitation is insufficient authority to change an existing password.
            let encoded = PasswordHash::new(hash).map_err(|_| DENIED)?;
            hasher
                .verify_password(password.as_bytes(), &encoded)
                .map_err(|_| DENIED)?;
            return Ok(Proof {
                previous,
                replacement: None,
            });
        }
        // Apply the creation rule only when a new hash will be stored. An existing employee can
        // authenticate with an older password without having it silently replaced by an invitation.
        if password.trim().chars().count() < 12 {
            return Err(INVALID);
        }
        let salt = SaltString::generate(&mut rand::rngs::OsRng);
        let hash = hasher
            .hash_password(password.as_bytes(), &salt)
            .map_err(|_| UNAVAILABLE)?
            .to_string();
        Ok(Proof {
            previous,
            replacement: Some(hash),
        })
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

/// Redeem a fresh invitation or password reset. The link contains the identity and role.
/// The submitted password either authenticates an existing invitee or sets a new password.
pub async fn redeem(pool: &MySqlPool, action: &str, input: Value) -> Result<Value> {
    let purpose = match action {
        "accept-invite" => "INVITE",
        "reset-password" => "RESET",
        _ => return Err(MISSING),
    };
    let Redeem { token, password } = parse(input)?;
    if token.len() != 72
        || !token.starts_with("vq_link_")
        || password.is_empty()
        || password.len() > 512
    {
        return Err(INVALID);
    }
    let hash = digest(&token);
    // An invitation can name an address with no account yet. Distinguish that case from a missing or
    // expired link before spending password-hashing capacity.
    let (previous,): (Option<String>,) = sqlx::query_as(
        "SELECT a.password_hash FROM veriq_access_links l
        LEFT JOIN veriq_accounts a ON a.email=l.email WHERE l.token_hash=? AND l.purpose=? AND l.deleted=0
        AND l.expires_at>UTC_TIMESTAMP(6) AND l.consumed_at IS NULL",
    )
    .bind(&hash)
    .bind(purpose)
    .fetch_optional(pool)
    .await?
    .ok_or(DENIED)?;
    let proof = prove(password, previous, purpose == "RESET").await?;
    let mut tx = pool.begin().await?;
    let response = consume(&mut tx, &hash, purpose, proof).await?;
    tx.commit().await?;
    Ok(response)
}

/// Accept through the explicit "new account" form. This path never signs in
/// or changes the profile of an existing employee, even in a registration race.
pub async fn register_invited(
    pool: &MySqlPool,
    token: &str,
    password: String,
    name: &str,
) -> Result<i64> {
    if token.len() != 72
        || !token.starts_with("vq_link_")
        || password.len() > 512
        || !(1..=160).contains(&name.trim().chars().count())
        || name.chars().any(char::is_control)
    {
        return Err(INVALID);
    }
    let hash = digest(token);
    if query(
        "SELECT l.id FROM veriq_access_links l LEFT JOIN veriq_accounts a ON a.email=l.email
        WHERE l.purpose='INVITE' AND l.token_hash=? AND l.deleted=0 AND l.consumed_at IS NULL
        AND l.expires_at>UTC_TIMESTAMP(6) AND a.id IS NULL",
    )
    .bind(&hash)
    .fetch_optional(pool)
    .await?
    .is_none()
    {
        return Err(DENIED);
    }
    // The preliminary absence check saves work on invalid registrations. The proof records that absence
    // so an account created during hashing cannot be overwritten inside consume.
    let proof = prove(password, None, false).await?;
    let mut tx = pool.begin().await?;
    // Create the employee profile in the same transaction as link consumption. A profile insert failure
    // must leave the invitation usable on retry.
    let result = consume(&mut tx, &hash, "INVITE", proof).await?;
    let uid: i64 = query_scalar("SELECT id FROM veriq_accounts WHERE public_id=?")
        .bind(result["accountId"].as_str().ok_or(UNAVAILABLE)?)
        .fetch_one(&mut *tx)
        .await?;
    query("INSERT INTO veriq_account_profiles(account_id,display_name,created_by,updated_by) VALUES (?,?,?,?)")
        .bind(uid).bind(name.trim()).bind(uid).bind(uid).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(uid)
}

/// An already authenticated account may accept only its own pending invitation.
/// Reuse the single-use path, including issuer revision and audit checks.
pub async fn accept_for_account(db: &mut Db, uid: i64, link: i64) -> Result<()> {
    let row = query(
        "SELECT l.token_hash,a.password_hash FROM veriq_access_links l JOIN veriq_accounts a ON a.email=l.email
        WHERE a.id=? AND a.deleted=0 AND l.id=? AND l.purpose='INVITE' AND l.deleted=0
        AND l.expires_at>UTC_TIMESTAMP(6) AND l.consumed_at IS NULL FOR UPDATE",
    )
    .bind(uid)
    .bind(link)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(DENIED)?;
    // This authenticated path obtains the digest only after joining the invitation to the current
    // account by email. It cannot use a request-supplied identity as proof of ownership.
    let hash: Vec<u8> = row.try_get("token_hash")?;
    let proof = Proof {
        previous: Some(row.try_get("password_hash")?),
        replacement: None,
    };
    consume(db, &hash, "INVITE", proof).await?;
    Ok(())
}

/// Serialize link use and apply its effect in the caller's transaction. Reconstruct the target and grant
/// from the locked link. Every error after an account or membership write requires rollback, including a
/// final expiry or audit failure.
async fn consume(db: &mut Db, hash: &[u8], purpose: &str, proof: Proof) -> Result<Value> {
    let link = query(
        "SELECT id,workspace_id,email,role,created_by,issuer_revision,target_revision
        FROM veriq_access_links WHERE token_hash=? AND purpose=? AND deleted=0 AND consumed_at IS NULL
        AND expires_at>UTC_TIMESTAMP(6) FOR UPDATE",
    )
    .bind(hash)
    .bind(purpose)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(DENIED)?;
    let w: i64 = link.try_get("workspace_id")?;
    let issuer: i64 = link.try_get("created_by")?;
    // A link cannot outlive the grant that issued it. Recheck both current authority and revision so
    // restoring the same permissions does not reactivate an older invitation.
    if require_admin(db, w, issuer).await? != link.try_get::<i64, _>("issuer_revision")? {
        return Err(DENIED);
    }
    let email: String = link.try_get("email")?;
    let granted: String = link.try_get("role")?;
    let account = query(
        "SELECT id,public_id,password_hash FROM veriq_accounts WHERE email=? AND deleted=0 FOR UPDATE",
    )
    .bind(&email)
    .fetch_optional(&mut *db)
    .await?;
    let (uid, public) = if let Some(row) = account {
        let current: i64 = row.try_get("id")?;
        if query(
            "SELECT id FROM veriq_account_security WHERE account_id=? AND disabled=1 FOR SHARE",
        )
        .bind(current)
        .fetch_optional(&mut *db)
        .await?
        .is_some()
        {
            return Err(DENIED);
        }
        // The account may have appeared or changed credentials during password work. Compare against
        // the exact preflight state before accepting that earlier proof.
        if proof.previous.as_deref() != Some(row.try_get::<&str, _>("password_hash")?) {
            return Err(DENIED);
        }
        (
            row.try_get::<i64, _>("id")?,
            row.try_get::<String, _>("public_id")?,
        )
    } else {
        // A reset can never create a replacement identity. Even an invitation must have observed an
        // absent account at preflight before it can enter the creation branch.
        if purpose != "INVITE" || proof.previous.is_some() {
            return Err(DENIED);
        }
        let public = Uuid::new_v4().to_string();
        let uid=query("INSERT INTO veriq_accounts(public_id,email,password_hash,created_by,updated_by) VALUES \
                (?,?,?,?,?)")
            .bind(&public).bind(email).bind(proof.replacement.as_deref().ok_or(DENIED)?).bind(issuer).bind(issuer)
            .execute(&mut *db).await?.last_insert_id() as i64;
        (uid, public)
    };
    // Reset authorization depends on current workspace exclusivity and the captured target revision.
    // Invalidate earlier sessions and pending recovery delivery before the new password becomes
    // visible.
    let operation = if purpose == "RESET" {
        recoverable(
            db,
            w,
            uid,
            link.try_get::<Option<i64>, _>("target_revision")?
                .ok_or(DENIED)?,
        )
        .await?;
        query("UPDATE veriq_accounts SET password_hash=?,updated_by=? WHERE id=?")
            .bind(proof.replacement.ok_or(DENIED)?)
            .bind(uid)
            .bind(uid)
            .execute(&mut *db)
            .await?;
        invalidate(db, uid, uid, true).await?;
        "password.reset"
    } else {
        let current: Option<(i64, i8)> = sqlx::query_as(
            "SELECT id,deleted FROM veriq_memberships
            WHERE workspace_id=? AND account_id=? FOR UPDATE",
        )
        .bind(w)
        .bind(uid)
        .fetch_optional(&mut *db)
        .await?;
        // Reusing a removed membership advances its revision so stale edits cannot apply to the new
        // grant. An active membership cannot be silently reassigned the invitation's role.
        match current {
            Some((id, 1)) => {
                query("UPDATE veriq_memberships SET deleted=0,revision=revision+1,role=?,updated_by=? WHERE id=?")
                    .bind(granted).bind(issuer).bind(id).execute(&mut *db).await?;
            }
            Some(_) => return Err(CONFLICT),
            None => {
                query("INSERT INTO veriq_memberships(workspace_id,account_id,role,created_by,updated_by) VALUES \
                        (?,?,?,?,?)")
                    .bind(w).bind(uid).bind(granted).bind(issuer).bind(issuer).execute(&mut *db).await?;
            }
        }
        "invitation.accept"
    };
    // Password or membership changes may have waited on locks. Use a new SQL statement to check expiry
    // at consumption time and require exactly one winner before recording success.
    let changed = query(
        "UPDATE veriq_access_links SET consumed_at=UTC_TIMESTAMP(6),updated_by=?
        WHERE id=? AND consumed_at IS NULL AND deleted=0 AND expires_at>UTC_TIMESTAMP(6)",
    )
    .bind(uid)
    .bind(link.try_get::<i64, _>("id")?)
    .execute(&mut *db)
    .await?;
    if changed.rows_affected() != 1 {
        return Err(DENIED);
    }
    veriq_audit::record(
        db,
        w,
        &uid.to_string(),
        operation,
        &public,
        veriq_audit::Keys::Database,
    )
    .await?;
    Ok(json!({"accountId":public}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::Connection;

    #[test]
    fn reject_reserved_and_malformed_invitees() {
        for invalid in [
            "@",
            "bad@@test.org",
            " john@example.org",
            "account@ci.veriq.invalid",
            "a@-bad.org",
        ] {
            assert!(email(invalid).is_err());
        }
        assert_eq!(email("John+1@example.ORG").unwrap(), "john+1@example.org");
        assert!(!scope("publish"));
    }

    #[tokio::test]
    async fn invitees_authenticate_existing_passwords() {
        let initial = prove("a strong password".into(), None, false)
            .await
            .unwrap();
        let hash = initial.replacement;
        assert!(
            prove("wrong password".into(), hash.clone(), false)
                .await
                .is_err()
        );
        let verified = prove("a strong password".into(), hash, false)
            .await
            .unwrap();
        assert!(verified.replacement.is_none());
    }

    #[tokio::test]
    #[ignore = "Requires a disposable migrated VERIQ_TEST_DATABASE_URL"]
    async fn consume_once_invalidate_sessions_and_revoke_ci() {
        let mut connection = Db::connect(&std::env::var("VERIQ_TEST_DATABASE_URL").unwrap())
            .await
            .unwrap();
        let mut tx = connection.begin().await.unwrap();
        let wid = Uuid::new_v4().to_string();
        let w = query("INSERT INTO veriq_workspaces(public_id,name) VALUES (?,'Auth journey')")
            .bind(&wid)
            .execute(&mut *tx)
            .await
            .unwrap()
            .last_insert_id() as i64;
        let actor = query(
            "INSERT INTO veriq_accounts(public_id,email,password_hash)
            VALUES (UUID(),CONCAT(UUID(),'@test.invalid'),'fixture')",
        )
        .execute(&mut *tx)
        .await
        .unwrap()
        .last_insert_id() as i64;
        query("INSERT INTO veriq_memberships(workspace_id,account_id,role) VALUES (?,?,'ADMIN')")
            .bind(w)
            .bind(actor)
            .execute(&mut *tx)
            .await
            .unwrap();
        macro_rules! action {
            ($name:expr,$input:expr) => {
                dispatch(&mut tx, w, actor, $name, $input).await
            };
        }
        let address = format!("{}@test.invalid", Uuid::new_v4());
        let grant = action!("invite", json!({"email":address,"role":"VIEWER"})).unwrap();
        let invite_hash = digest(grant["token"].as_str().unwrap());
        let initial = Proof {
            previous: None,
            replacement: Some("first-hash".into()),
        };
        let member = consume(&mut tx, &invite_hash, "INVITE", initial)
            .await
            .unwrap();
        let replay = Proof {
            previous: None,
            replacement: Some("second-hash".into()),
        };
        assert!(
            consume(&mut tx, &invite_hash, "INVITE", replay)
                .await
                .is_err()
        );
        let account: i64 = query_scalar("SELECT id FROM veriq_accounts WHERE email=?")
            .bind(address)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert!(
            dispatch(&mut tx, w, account, "list-members", json!({}))
                .await
                .is_err()
        );
        let members = action!("list-members", json!({})).unwrap();
        assert_eq!(members["total"], 2);

        let id = &member["accountId"];
        let update = json!({"accountId":id,"role":"EDITOR","expectedRevision":1});
        action!("update-member", update.clone()).unwrap();
        assert_eq!(action!("update-member", update).unwrap_err(), CONFLICT);
        query(
            "INSERT INTO veriq_sessions(account_id,token_hash,expires_at)
            VALUES (?,UNHEX(SHA2(UUID(),256)),UTC_TIMESTAMP(6)+INTERVAL 1 HOUR)",
        )
        .bind(account)
        .execute(&mut *tx)
        .await
        .unwrap();
        let reset = action!("issue-reset", json!({"accountId":id,"expectedRevision":2})).unwrap();
        let proof = Proof {
            previous: Some("first-hash".into()),
            replacement: Some("new-hash".into()),
        };
        consume(
            &mut tx,
            &digest(reset["token"].as_str().unwrap()),
            "RESET",
            proof,
        )
        .await
        .unwrap();
        let remaining: i64 =
            query_scalar("SELECT COUNT(*) FROM veriq_sessions WHERE account_id=? AND deleted=0")
                .bind(account)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        assert_eq!(remaining, 0);
        action!(
            "remove-member",
            json!({"accountId":id,"expectedRevision":2})
        )
        .unwrap();

        let request = json!({"name":"nightly","scopes":["trigger","poll"],"expiresInHours":1});
        let ci = action!("create-service", request).unwrap();
        let bearer = ci["token"].as_str().unwrap();
        let services = action!("list-services", json!({})).unwrap();
        assert_eq!(services["total"], 1);
        assert!(!services.to_string().contains(bearer));
        assert!(
            service(&mut tx, digest(bearer), &wid, "trigger")
                .await
                .is_ok()
        );
        assert!(
            service(&mut tx, digest(bearer), &wid, "cancel")
                .await
                .is_err()
        );
        assert!(
            service(&mut tx, digest(bearer), &Uuid::new_v4().to_string(), "poll")
                .await
                .is_err()
        );
        action!("revoke-service", json!({"id":ci["id"]})).unwrap();
        assert!(
            service(&mut tx, digest(bearer), &wid, "trigger")
                .await
                .is_err()
        );
        tx.rollback().await.unwrap();
    }
}
