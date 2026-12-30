//! The Web installer and the maintenance command share the same one-time
//! write. The migration row exists even when the accounts table is empty.
use super::*;
use std::io::Read;
use subtle::ConstantTimeEq;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Install {
    installation_secret: String,
    display_name: String,
    email: String,
    password: String,
}
const INSTALLED: Fault = Fault(409, "ALREADY_INITIALIZED");

async fn initialized(app: &App) -> Result<bool> {
    Ok(query("SELECT id FROM veriq_accounts LIMIT 1")
        .fetch_optional(&app.pool)
        .await?
        .is_some())
}

pub(super) async fn status(r: &Request<'_>) -> Result<Response> {
    checked(r.query.is_empty(), INVALID)?;
    let ready = initialized(r.app).await?;
    let mut reply = response(json!({"initialized": ready}));
    if !ready {
        let secure = if r.app.origin.starts_with("https:") {
            "; Secure"
        } else {
            ""
        };
        reply.headers_mut().append(
            axum::http::header::SET_COOKIE,
            format!(
                "veriq_csrf={}; Path=/; SameSite=Strict; Max-Age=1800{secure}",
                secret()
            )
            .parse()
            .unwrap(),
        );
    }
    Ok(reply)
}

// Only an explicitly configured, private local file enables Web setup.
// Check the opened file, bound the read and never put a path or value in errors.
fn operator_digest() -> Option<Vec<u8>> {
    let path = PathBuf::from(std::env::var_os("VERIQ_INSTALLATION_SECRET_FILE")?);
    if !path.is_absolute() || !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let mut options = std::fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > 258 {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0 || meta.nlink() != 1 {
            return None;
        }
    }
    let mut bytes = Vec::new();
    file.take(259).read_to_end(&mut bytes).ok()?;
    let value = bytes
        .strip_suffix(b"\r\n")
        .or_else(|| bytes.strip_suffix(b"\n"))
        .unwrap_or(&bytes);
    ((32..=256).contains(&value.len()) && value.iter().all(u8::is_ascii_graphic))
        .then(|| digest(value))
}

pub(super) async fn install(r: &Request<'_>) -> Result<Response> {
    checked(r.query.is_empty() && r.body.len() <= 8192, INVALID)?;
    let csrf = header(r.headers, "x-csrf-token").ok_or(FORBIDDEN)?;
    checked(
        header(r.headers, "origin") == Some(r.app.origin.as_str())
            && csrf.len() == 64
            && csrf.bytes().all(|b| b.is_ascii_hexdigit())
            && header(r.headers, "cookie").is_some_and(|s| {
                s.split(';')
                    .any(|part| part.trim().strip_prefix("veriq_csrf=") == Some(csrf))
            }),
        FORBIDDEN,
    )?;
    let input: Install = parse(r.body)?;
    checked(!initialized(r.app).await?, INSTALLED)?;
    let expected = tokio::task::spawn_blocking(operator_digest)
        .await
        .map_err(|_| BUSY)?
        .ok_or(FORBIDDEN)?;
    checked(
        bool::from(expected.ct_eq(&digest(input.installation_secret))),
        FORBIDDEN,
    )?;
    employees::validate_name(&input.display_name)?;
    let (person, _) = initialize(
        r.app,
        &input.email,
        input.display_name.trim(),
        input.password,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(person)).into_response())
}

/// Initialize the first installation administrator from operator-supplied credentials. Return the two
/// public IDs only after the account, workspace, owner membership and audit event have committed
/// together.
pub async fn bootstrap(app: &App, email: &str) -> anyhow::Result<Value> {
    let password = std::env::var("VERIQ_ADMIN_PASSWORD")?;
    let (person, wid) = initialize(app, email, "", password)
        .await
        .map_err(|fault| anyhow::anyhow!("{}", fault.1))?;
    Ok(json!({"accountId":person["id"],"workspaceId":wid}))
}

// Share this path between HTTP setup and the administrator command. An early installation status check
// is advisory because two different API replicas can observe an empty installation concurrently.
async fn initialize(
    app: &App,
    email: &str,
    display_name: &str,
    password: String,
) -> Result<(Value, String)> {
    let email = veriq_identity::email(email)?;
    doctor(app).await.map_err(|_| BUSY)?;
    let hash = employees::password_hash(app, password).await?;
    let mut tx = app.pool.begin().await?;
    // Use an existing ledger row as a serialization point even when the accounts table is empty. Read
    // the account count after acquiring the lock so a waiting installer sees the winning commit.
    query("SELECT id FROM veriq_schema_versions WHERE version=1 FOR UPDATE")
        .fetch_one(&mut *tx)
        .await?;
    let n: i64 = query_scalar("SELECT COUNT(*) FROM veriq_accounts")
        .fetch_one(&mut *tx)
        .await?;
    // Count historical accounts as well as active ones. Deleting or suspending an administrator must
    // never reopen the first-installation path.
    checked(n == 0, INSTALLED)?;
    let uid = id();
    let wid = id();
    let account = query("INSERT INTO veriq_accounts(public_id,email,password_hash) VALUES(?,?,?)")
        .bind(&uid)
        .bind(&email)
        .bind(hash)
        .execute(&mut *tx)
        .await?
        .last_insert_id();
    query("INSERT INTO veriq_account_profiles(account_id,display_name,system_admin,created_by) VALUES(?,?,1,?)")
        .bind(account)
        .bind((!display_name.is_empty()).then_some(display_name))
        .bind(account)
        .execute(&mut *tx)
        .await?;
    let workspace =
        query("INSERT INTO veriq_workspaces(public_id,name,created_by) VALUES(?,'VeriQ',?)")
            .bind(&wid)
            .bind(account)
            .execute(&mut *tx)
            .await?
            .last_insert_id();
    query("INSERT INTO veriq_memberships(account_id,workspace_id,role,created_by) VALUES(?,?,'OWNER',?)")
        .bind(account)
        .bind(workspace)
        .bind(account)
        .execute(&mut *tx)
        .await?;
    audit(&mut tx, workspace as i64, &uid, "bootstrap", &wid, &id()).await?;
    let person = employees::employee(&mut tx, account as i64).await?;
    tx.commit().await?;
    Ok((person, wid))
}
