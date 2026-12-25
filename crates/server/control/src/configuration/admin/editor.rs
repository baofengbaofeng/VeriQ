//! The browser edits only structured, redacted settings. Never project the sealed
//! record, its fingerprint, a credential, or operator-owned filesystem locations.
use super::*;
use std::sync::LazyLock;

const KEEP: &str = "••••••••";
const SCHEMAS: &str =
    include_str!("../../../../../../packages/contracts/schemas/controlled-profiles.json");
static VALIDATORS: LazyLock<BTreeMap<String, jsonschema::Validator>> = LazyLock::new(|| {
    serde_json::from_str::<BTreeMap<String, Value>>(SCHEMAS)
        .expect("profile schemas")
        .into_iter()
        .map(|(key, s)| {
            (
                key,
                jsonschema::options()
                    .should_validate_formats(true)
                    .build(&s)
                    .expect("profile schema"),
            )
        })
        .collect()
});

fn secret_path(key: &str) -> &'static str {
    if key == "SMTP" {
        "/transport/auth/password"
    } else {
        "/introspectionSecret"
    }
}

fn redact(key: &str, mut data: Value) -> Value {
    if let Some(field) = data.pointer_mut(secret_path(key)) {
        *field = json!(KEEP);
    }
    data
}

fn absent(key: &str, reference: &str) -> bool {
    reference == "disabled"
        || (reference == "deployment" && std::env::var_os(format!("VERIQ_{key}")).is_none())
}

async fn load(db: &mut Db, pk: i64, key: &str, reference: &str) -> Result<Value> {
    if reference == "deployment" {
        let raw = profiles::deployment(key).map_err(|_| Fault(422, "CONFIG_DEPLOYMENT_MISSING"))?;
        profiles::validate(key, &raw)?;
        return parse(raw.as_bytes());
    }
    let sealed:Vec<u8>=query_scalar("SELECT sealed FROM veriq_config_profiles WHERE group_id=? AND public_id=? AND deleted=0 FOR SHARE")
        .bind(pk).bind(reference).fetch_optional(db).await?.ok_or(PROFILE)?;
    let raw = veriq_assets::open_config(&format!("{key}:{reference}"), &sealed)?;
    profiles::validate(key, &raw)?;
    parse(raw.as_bytes())
}

// Bind retained credentials and local capabilities to their previous recipient.
// A changed endpoint must never receive an existing token, even after approval.
fn restore(key: &str, data: &mut Value, original: Value) -> Result<()> {
    let same =
        |row: &Value, fields: &[&str]| fields.iter().all(|p| row.pointer(p) == original.pointer(p));
    let path = secret_path(key);
    if data.pointer(path).is_some_and(|v| v == KEEP) {
        let binding: &[&str] = match key {
            "SMTP" => &[
                "/host",
                "/port",
                "/transport/security",
                "/transport/caPem",
                "/transport/auth/username",
            ],
            "EMPLOYEE_OAUTH" => &["/introspectionUrl", "/introspectionClientId"],
            _ => return Err(PROFILE),
        };
        checked(same(data, binding), PROFILE)?;
        *data.pointer_mut(path).ok_or(PROFILE)? = original.pointer(path).ok_or(PROFILE)?.clone();
    }
    if data.pointer("/transport/auth/passwordEnv").is_some() {
        checked(same(data, &["/host", "/port", "/transport"]), PROFILE)?;
    }
    if key == "EMPLOYEE_OAUTH" && data.get("introspectionSecret").is_none() {
        checked(
            original.get("introspectionSecret").is_none()
                && same(data, &["/introspectionUrl", "/introspectionClientId"]),
            PROFILE,
        )?;
    }
    Ok(())
}

// Resolve legacy environment references only from a validated deployment snapshot.
// A browser-supplied field must never select an environment variable.
fn migrate_deployment(
    key: &str,
    raw: &str,
    secret: impl Fn(&str) -> Option<String>,
) -> Result<String> {
    profiles::validate(key, raw)?;
    let mut data: Value = parse(raw.as_bytes())?;
    if key == "SMTP" {
        let row = &mut data;
        if let Some(auth) = row
            .pointer_mut("/transport/auth")
            .and_then(Value::as_object_mut)
            && let Some(name) = auth.remove("passwordEnv")
        {
            // SMTP validation above checks the operator-only password variable namespace.
            let name = name.as_str().ok_or(PROFILE)?;
            if !name.is_empty() {
                auth.insert("password".into(), json!(secret(name).ok_or(PROFILE)?));
            }
        }
    } else if key == "EMPLOYEE_OAUTH" && data.get("introspectionSecret").is_none() {
        data["introspectionSecret"] = json!(secret("VERIQ_INTROSPECTION_SECRET").ok_or(PROFILE)?);
    }
    let raw = veriq_crypto::canonical_json(data);
    profiles::validate(key, &raw)?;
    Ok(raw)
}

pub(super) async fn prepare(db: &mut Db, pk: i64, c: &Change, old: &str) -> Result<String> {
    let key = &c.group;
    if c.action == "migrate" {
        checked(old == "deployment", STALE)?;
        let raw = profiles::deployment(key).map_err(|_| Fault(422, "CONFIG_DEPLOYMENT_MISSING"))?;
        return migrate_deployment(key, &raw, |name| std::env::var(name).ok());
    }
    let mut data = c.profile.clone().ok_or(INVALID)?;
    checked(
        VALIDATORS.get(key).is_some_and(|s| s.is_valid(&data)),
        PROFILE,
    )?;
    let prior = if absent(key, old) {
        Value::Null
    } else {
        load(db, pk, key, old).await?
    };
    restore(key, &mut data, prior)?;
    checked(VALIDATORS[key].is_valid(&data), PROFILE)?;
    let raw = veriq_crypto::canonical_json(data);
    profiles::validate(key, &raw)?;
    Ok(raw)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Read {
    action: String,
    group: String,
    expected_revision: String,
    #[serde(default, deserialize_with = "required_when_present")]
    reference: Option<Uuid>,
    #[serde(default, deserialize_with = "required_when_present")]
    entry: Option<usize>,
}
pub(super) enum ReadResult {
    Data(Value),
    Target(String, u16),
}
pub(super) async fn read(db: &mut Db, input: Read, rights: &[String]) -> Result<ReadResult> {
    let key = input.group.as_str();
    checked(GROUPS.contains(&key), INVALID)?;
    let probe = input.action == "probe";
    checked(
        if probe {
            input.entry.is_some() && input.reference.is_none()
        } else {
            input.action == "inspect" && input.entry.is_none()
        },
        INVALID,
    )?;
    checked(
        rights.iter().any(|r| {
            r == "edit" || (!probe && matches!(r.as_str(), "approve" | "publish" | "rollback"))
        }),
        FORBIDDEN,
    )?;
    let (pk,rev,setting):(i64,i64,String)=sqlx::query_as("SELECT id,revision,setting FROM veriq_config_groups WHERE group_key=? AND deleted=0 FOR SHARE")
        .bind(key).fetch_one(&mut *db).await?;
    checked(number(&input.expected_revision)? == rev, STALE)?;
    let reference = input.reference.map(|v| v.to_string()).unwrap_or_else(|| {
        if rev == 0 {
            "deployment".into()
        } else {
            setting
        }
    });
    if absent(key, &reference) {
        checked(!probe, Fault(422, "CONFIG_NO_ENDPOINT"))?;
        return Ok(ReadResult::Data(json!({"profile":{}})));
    }
    let data = load(db, pk, key, &reference).await?;
    if !probe {
        // Older CLI versions may include extra fields. Never send them to the browser.
        let empty = data.as_object().is_some_and(|v| v.is_empty())
            || data.as_array().is_some_and(|v| v.is_empty());
        checked(
            empty || VALIDATORS.get(key).is_some_and(|v| v.is_valid(&data)),
            PROFILE,
        )?;
        return Ok(ReadResult::Data(json!({"profile":redact(key,data)})));
    }
    // A test can only open a TCP connection to an already effective destination.
    // No user-supplied address, redirects, credentials or application data.
    checked(input.entry == Some(0), INVALID)?;
    let item = &data;
    if let (Some(host), Some(port)) = (item["host"].as_str(), item["port"].as_u64()) {
        return Ok(ReadResult::Target(
            host.to_owned(),
            u16::try_from(port).map_err(|_| PROFILE)?,
        ));
    }
    let raw = item["jwksUrl"]
        .as_str()
        .ok_or(Fault(422, "CONFIG_NO_ENDPOINT"))?;
    let url = reqwest::Url::parse(raw).map_err(|_| PROFILE)?;
    let host = url.host_str().ok_or(PROFILE)?;
    let port = url.port_or_known_default().ok_or(PROFILE)?;
    Ok(ReadResult::Target(
        host.trim_matches(['[', ']']).into(),
        port,
    ))
}
pub(super) async fn probe(host: String, port: u16) -> Result<Value> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let _slot = SLOTS.try_acquire().map_err(|_| BUSY)?;
    checked(veriq_settings::current().await, STALE)?;
    let success = matches!(
        tokio::time::timeout(
            std::time::Duration::from_secs(4),
            tokio::net::TcpStream::connect((host.as_str(), port))
        )
        .await,
        Ok(Ok(_))
    );
    checked(veriq_settings::current().await, STALE)?;
    Ok(json!({"connected":success}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_identity_schemas_are_exposed() {
        assert_eq!(
            VALIDATORS.keys().map(String::as_str).collect::<Vec<_>>(),
            GROUPS
        );
    }

    #[test]
    fn migration_resolves_only_deployed_mail_passwords() {
        let mut relay = json!({"host":"relay.example.test","port":587,"from":"sender@example.test","transport":{"security":"starttls","auth":{"username":"mail","passwordEnv":"VERIQ_SMTP_PASSWORD_MAIL"}}});
        let raw = relay.to_string();
        let key = "SMTP";
        let migrated = migrate_deployment(key, &raw, |name| {
            (name == "VERIQ_SMTP_PASSWORD_MAIL").then(|| "example-secret".to_string())
        })
        .unwrap();
        let value: Value = serde_json::from_str(&migrated).unwrap();
        assert_eq!(value["transport"]["auth"]["password"], "example-secret");
        assert!(!migrated.contains("passwordEnv"));
        assert!(!redact(key, value).to_string().contains("example-secret"));
        assert!(migrate_deployment(key, &raw, |_| None).is_err());
        relay["transport"]["auth"]["passwordEnv"] = json!("VERIQ_DATABASE_URL");
        assert!(
            migrate_deployment(key, &relay.to_string(), |_| panic!("unapproved lookup")).is_err()
        );
    }

    #[test]
    fn masked_credentials_cannot_be_redirected() {
        let old = json!({"host":"a","transport":{"auth":{"password":"test"}}});
        let mut edited = redact("SMTP", old.clone());
        edited["host"] = json!("b");
        assert!(restore("SMTP", &mut edited, old.clone()).is_err());
        edited["host"] = json!("a");
        restore("SMTP", &mut edited, old.clone()).unwrap();
        assert_eq!(edited, old);
        let old = json!({"introspectionUrl":"https://a.test","introspectionSecret":"test"});
        let mut edited = redact("EMPLOYEE_OAUTH", old.clone());
        edited["introspectionUrl"] = json!("https://b.test");
        assert!(restore("EMPLOYEE_OAUTH", &mut edited, old).is_err());
    }
}
