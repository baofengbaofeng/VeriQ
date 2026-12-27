//! Session management for first-party account holders. No token or stored
//! credential digest is used as the public session identifier.
use super::*;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};

const EXTERNAL: &str = "LOWER(LEFT(SHA2(CONCAT('veriq/session-id/v1/',HEX(s.token_hash)),256),32))";
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    page: Option<i64>,
    size: Option<i64>,
    #[serde(default)]
    q: String,
    #[serde(default)]
    sort: String,
}

fn order(value: &str) -> Result<String> {
    let mut terms = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if !value.is_empty() {
        for term in value.split(',') {
            let (name, direction) = term.split_once(':').ok_or(INVALID)?;
            checked(seen.insert(name), INVALID)?;
            let column = match name {
                "createdAt" => "s.created_at",
                "lastActiveAt" => "s.updated_at",
                "expiresAt" => "s.expires_at",
                _ => return Err(INVALID),
            };
            let dir = match direction {
                "asc" => "ASC",
                "desc" => "DESC",
                _ => return Err(INVALID),
            };
            terms.push(format!("{column} {dir}"));
        }
    } else {
        terms.push("s.created_at DESC".to_string());
    }
    terms.push("s.id DESC".to_string());
    Ok(terms.join(","))
}

// User-Agent is untrusted display metadata, never a device identity or authorization factor.
pub(super) fn session_device(agent: &str) -> Option<(&'static str, &str, &'static str)> {
    let (family, raw) = [
        ("Edg/", "EDGE"),
        ("OPR/", "OPERA"),
        ("Firefox/", "FIREFOX"),
        ("FxiOS/", "FIREFOX"),
        ("Chromium/", "CHROMIUM"),
        ("Chrome/", "CHROME"),
        ("CriOS/", "CHROME"),
        ("Version/", "SAFARI"),
    ]
    .into_iter()
    .find_map(|(marker, name)| agent.split_once(marker).map(|(_, v)| (name, v)))?;
    let version = raw
        .split(|c: char| !c.is_ascii_digit() && c != '.')
        .next()?;
    if version.len() > 32 || version.split('.').any(str::is_empty) {
        return None;
    }
    let platform = [
        ("Windows", "WINDOWS"),
        ("Android", "ANDROID"),
        ("iPhone", "IOS"),
        ("iPad", "IOS"),
        ("Mac OS", "MACOS"),
        ("CrOS", "CHROMEOS"),
        ("Linux", "LINUX"),
    ]
    .into_iter()
    .find_map(|(token, platform)| agent.contains(token).then_some(platform))
    .unwrap_or("OTHER");
    Some((family, version, platform))
}

#[test]
fn session_metadata_discards_unrecognized_or_private_fields() {
    assert_eq!(
        session_device("Windows NT 10.0 Firefox/128.0 private"),
        Some(("FIREFOX", "128.0", "WINDOWS"))
    );
    assert_eq!(
        session_device("Android Linux Chrome/120.0 Edg/122.1"),
        Some(("EDGE", "122.1", "ANDROID"))
    );
    assert_eq!(session_device("Firefox/private"), None);
    assert_eq!(session_device("Unknown"), None);
}

pub(super) async fn list(db: &mut Db, r: &Request<'_>, uid: i64, token: &str) -> Result<Response> {
    checked(r.employee.is_none(), FORBIDDEN)?;
    let options: Page = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    let page = options.page.unwrap_or(1);
    let size = options.size.unwrap_or(25);
    checked(
        (1..=10000000).contains(&page) && (1..=100).contains(&size) && options.q.len() <= 512,
        INVALID,
    )?;
    let q = options.q.trim().replace('-', "").to_ascii_lowercase();
    let sort = order(&options.sort)?;
    let current = ["this session", "当前会话"]
        .iter()
        .any(|label| label.contains(&q));
    let other = ["other session", "其他会话"]
        .iter()
        .any(|label| label.contains(&q));
    let filter = format!(
        " FROM veriq_sessions s LEFT JOIN veriq_session_devices d ON d.session_id=s.id
        WHERE s.account_id=? AND s.deleted=0 AND s.expires_at>UTC_TIMESTAMP(6)
        AND (LOCATE(?,LOWER(CONCAT_WS(' ',{EXTERNAL},IF(d.browser='EDGE','Microsoft Edge',d.browser),d.version,\
                '/',d.platform)))>0 OR IF(s.token_hash=?, ?, ?))"
    );
    let total: i64 = query_scalar(&format!("SELECT COUNT(*) {filter}"))
        .bind(uid)
        .bind(&q)
        .bind(digest(token))
        .bind(current)
        .bind(other)
        .fetch_one(&mut *db)
        .await?;
    let rows = query(&format!(
        "SELECT {EXTERNAL} AS external_id,d.browser,d.version,d.platform,s.created_at,s.updated_at,s.expires_at,
        CAST(s.token_hash=? AS SIGNED) AS is_current {filter} ORDER BY {sort} LIMIT ? OFFSET ?"
    ))
    .bind(digest(token))
    .bind(uid)
    .bind(&q)
    .bind(digest(token))
    .bind(current)
    .bind(other)
    .bind(size)
    .bind((page - 1) * size)
    .fetch_all(db)
    .await?;
    let mut items = Vec::new();
    for row in rows {
        let id = Uuid::parse_str(row.get("external_id")).map_err(|_| BUSY)?;
        let mut item = json!({
            "id": id,
            "current": row.get::<i64,_>("is_current")==1,
            "createdAt": timestamp(row.get("created_at")),
            "lastActiveAt":timestamp(row.get("updated_at")),"expiresAt":timestamp(row.get("expires_at"))});
        if let Some(browser) = row.try_get::<Option<String>, _>("browser")? {
            item["browser"] = json!(browser);
            item["browserVersion"] = json!(row.get::<String, _>("version"));
            item["operatingSystem"] = json!(row.get::<String, _>("platform"));
        }
        items.push(item);
    }
    Ok(response(
        json!({"items":items,"total":total,"totalPages":(total+size-1)/size,"page":page,"size":size}),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Change {
    current_password: String,
    new_password: String,
}

async fn rotate(app: &App, uid: i64, change: Change) -> Result<(String, String)> {
    checked(
        !change.current_password.trim().is_empty()
            && change.current_password.len() <= 512
            && change.new_password.trim().chars().count() >= 12
            && change.new_password.len() <= 512
            && change.new_password != change.current_password,
        INVALID,
    )?;
    let before: String =
        query_scalar("SELECT password_hash FROM veriq_accounts WHERE id=? AND deleted=0")
            .bind(uid)
            .fetch_one(&app.pool)
            .await?;
    let permit = app
        .hashers
        .clone()
        .try_acquire_owned()
        .map_err(|_| Fault(429, "IDENTITY_BUSY"))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let parsed = PasswordHash::new(&before).map_err(|_| FORBIDDEN)?;
        Argon2::default()
            .verify_password(change.current_password.as_bytes(), &parsed)
            .map_err(|_| FORBIDDEN)?;
        let salt = SaltString::generate(&mut rand::rngs::OsRng);
        let hash = Argon2::default()
            .hash_password(change.new_password.as_bytes(), &salt)
            .map_err(|_| BUSY)?
            .to_string();
        Ok((before, hash))
    })
    .await
    .map_err(|_| BUSY)?
}

pub(super) async fn change(
    r: &Request<'_>,
    uid: i64,
    token: &str,
    action: &[&str],
) -> Result<Response> {
    checked(r.employee.is_none() && r.query.is_empty(), FORBIDDEN)?;
    let mut target = None;
    let mut password = None;
    match (r.method, action) {
        ("DELETE", ["sessions", id]) => {
            checked(r.body.is_empty(), INVALID)?;
            target = Some(
                Uuid::parse_str(id)
                    .map_err(|_| INVALID)?
                    .simple()
                    .to_string(),
            );
        }
        ("POST", ["sessions", "revoke"]) => {
            let _: Empty = parse(r.body)?;
        }
        ("POST", ["password"]) => password = Some(rotate(r.app, uid, parse(r.body)?).await?),
        _ => return Err(MISSING),
    }
    let mut tx = r.app.pool.begin().await?;
    // Reset consumes its one-time link before locking the account. Preserve
    // that order so an old pending link cannot undo a successful change.
    if password.is_some() {
        query("UPDATE veriq_access_links SET deleted=1,updated_by=? WHERE purpose='RESET' AND consumed_at IS \
                NULL AND deleted=0
            AND email=(SELECT email FROM veriq_accounts WHERE id=?)").bind(uid).bind(uid).execute(&mut *tx).await?;
    }
    let current: String = query_scalar(
        "SELECT password_hash FROM veriq_accounts WHERE id=? AND deleted=0 FOR UPDATE",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    checked(auth::actor(&mut tx, r).await? == uid, UNAUTH)?;
    if let Some((previous, hash)) = password {
        checked(current == previous, CONFLICT)?;
        query("UPDATE veriq_accounts SET password_hash=?,updated_by=? WHERE id=?")
            .bind(hash)
            .bind(uid)
            .bind(uid)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(id) = target {
        let row = query(&format!(
            "SELECT s.id,s.token_hash FROM veriq_sessions s WHERE s.account_id=? AND s.deleted=0
            AND s.expires_at>UTC_TIMESTAMP(6) AND {EXTERNAL}=? FOR UPDATE"
        ))
        .bind(uid)
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
        checked(
            row.get::<Vec<u8>, _>("token_hash") != digest(token),
            CONFLICT,
        )?;
        query("UPDATE veriq_sessions SET deleted=1,updated_by=? WHERE id=?")
            .bind(uid)
            .bind(row.get::<i64, _>("id"))
            .execute(&mut *tx)
            .await?;
    } else {
        veriq_identity::invalidate(&mut tx, uid, uid, action == ["password"]).await?;
    }
    tx.commit().await?;
    Ok(response(json!({})))
}
