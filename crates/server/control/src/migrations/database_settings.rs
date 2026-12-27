//! The 0057 transaction is the only reader of the previous deployment settings.
//! Refuse incomplete credentials before committing either group or its history.
use super::*;
use crate::configuration::{GROUPS, profiles};
use anyhow::{anyhow, bail};
use std::env;

fn password_name(name: &str) -> bool {
    name.len() <= 128
        && (name == "VERIQ_SMTP_PASSWORD"
            || name
                .strip_prefix("VERIQ_SMTP_PASSWORD_")
                .is_some_and(|suffix| {
                    !suffix.is_empty()
                        && suffix
                            .bytes()
                            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
                }))
}

/// Resolve only the old operator-owned secret slots, never an arbitrary variable from a payload.
fn materialize(
    key: &str,
    raw: &str,
    secret: impl Fn(&str) -> Option<String>,
) -> anyhow::Result<String> {
    ensure!(raw.len() <= 1_048_576, "Oversize {key} settings at 0057");
    let mut data: Value =
        serde_json::from_str(raw).map_err(|_| anyhow!("Invalid {key} JSON at 0057"))?;
    ensure!(data.is_object(), "Invalid {key} at 0057");
    if key == "SMTP" {
        if let Some(auth) = data
            .pointer_mut("/transport/auth")
            .and_then(Value::as_object_mut)
            && let Some(reference) = auth.remove("passwordEnv")
        {
            let name = reference
                .as_str()
                .context("Invalid SMTP credential reference at 0057")?;
            if !name.is_empty() {
                ensure!(
                    password_name(name) && auth.get("password").is_none_or(|p| p == ""),
                    "Invalid or ambiguous SMTP credential at 0057"
                );
                let password = secret(name).context("Missing SMTP password at 0057")?;
                auth.insert("password".into(), Value::String(password));
            }
        }
    } else if key == "OAUTH" && data.get("introspectionSecret").is_none_or(Value::is_null) {
        data["introspectionSecret"] = Value::String(
            secret("VERIQ_INTROSPECTION_SECRET")
                .context("Missing OAuth introspection secret at 0057")?,
        );
    }
    let normalized = veriq_crypto::canonical_json(data);
    profiles::validate(key, &normalized)
        .map_err(|_| anyhow!("Invalid {key} configuration at 0057"))?;
    Ok(normalized)
}

fn fingerprint(key: &str, raw: &str) -> anyhow::Result<Vec<u8>> {
    veriq_assets::config_fingerprint(format!("{key}:{raw}").as_bytes())
        .map_err(|_| anyhow!("Cannot verify {key} at 0057. Check the installation asset key"))
}

// Unpublished profiles and rollback targets must be independent of the environment too.
async fn upgrade_profiles(db: &mut Db, group: i64, key: &str) -> anyhow::Result<()> {
    let mut last = 0_i64;
    loop {
        let rows = sqlx::query_as::<_, (i64, String, Vec<u8>, Vec<u8>)>(
            "SELECT id,public_id,sealed,fingerprint FROM veriq_config_profiles
             WHERE group_id=? AND id>? ORDER BY id LIMIT 8 FOR UPDATE",
        )
        .bind(group)
        .bind(last)
        .fetch_all(&mut *db)
        .await?;
        if rows.is_empty() {
            return Ok(());
        }
        for (pk, reference, sealed, original) in rows {
            last = pk;
            let binding = format!("{key}:{reference}");
            let raw = veriq_assets::open_config(&binding, &sealed).map_err(|_| {
                anyhow!("Cannot open {key} profile at 0057. Check the installation asset key")
            })?;
            ensure!(
                fingerprint(key, &raw)? == original,
                "Invalid {key} fingerprint at 0057"
            );
            let normalized = materialize(key, &raw, |name| env::var(name).ok())?;
            if normalized == raw.as_str() {
                continue;
            }
            let replacement = veriq_assets::seal_config(&binding, normalized.as_bytes())
                .map_err(|_| anyhow!("Cannot seal {key} profile at 0057"))?;
            query("UPDATE veriq_config_profiles SET sealed=?,fingerprint=?,updated_by=0 WHERE id=? AND group_id=?")
                .bind(replacement).bind(fingerprint(key,&normalized)?).bind(pk).bind(group)
                .execute(&mut *db).await.map_err(|_|anyhow!("Cannot update {key} profile at 0057"))?;
        }
    }
}

pub(super) async fn upgrade(db: &mut Db, existing: bool) -> anyhow::Result<()> {
    let mut generation: i64 = query_scalar(
        "SELECT generation FROM veriq_config_clock WHERE singleton=1 AND deleted=0 FOR UPDATE",
    )
    .fetch_one(&mut *db)
    .await?;
    let heads = sqlx::query_as::<_, (i64, String, i64, String, String)>(
        "SELECT id,group_key,revision,setting,source_mode FROM veriq_config_groups
         WHERE deleted=0 ORDER BY group_key FOR UPDATE",
    )
    .fetch_all(&mut *db)
    .await?;
    ensure!(
        heads
            .iter()
            .map(|h| h.1.as_str())
            .eq(GROUPS.iter().copied()),
        "Unexpected groups at 0057"
    );
    for (group, key, revision, setting, source) in heads {
        upgrade_profiles(db, group, &key).await?;
        if revision > 0 {
            ensure!(
                source == "database",
                "Inconsistent published {key} group at 0057"
            );
            // A valid, disabled or superseded deployment must never replace a publication.
            profiles::candidate(db, group, &key, &setting)
                .await
                .map_err(|_| anyhow!("Invalid active {key} at 0057"))?;
            continue;
        }
        ensure!(
            source == "deployment" && setting.is_empty(),
            "Inconsistent unpublished {key} group at 0057"
        );
        if !existing {
            continue;
        }
        let raw = match env::var(format!("VERIQ_{key}")) {
            Ok(raw) => raw,
            Err(env::VarError::NotPresent) => continue,
            Err(_) => bail!("Invalid {key} encoding at 0057"),
        };
        let data = materialize(&key, &raw, |name| env::var(name).ok())?;
        let reference = profiles::register(db, group, &key, &format!("{key} 1"), &data)
            .await
            .map_err(|_| anyhow!("Cannot store {key} at 0057. Check the installation asset key"))?;
        let initial = profiles::Publication {
            value: &reference,
            actor: 0,
            reason: "Initial configuration",
            operation: "initialize",
        };
        (_, generation) = profiles::publish(db, group, revision, generation, initial)
            .await
            .map_err(|_| anyhow!("Cannot initialize {key} revision at 0057"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_approved_mail_passwords_are_sealed() {
        let mut relay = json!({"host":"relay.example.test","port":587,"from":"sender@example.test",
            "transport":{"security":"starttls","auth":{"username":"mail","passwordEnv":"VERIQ_SMTP_PASSWORD_MAIL"}}});
        let raw = relay.to_string();
        let migrated = materialize("SMTP", &raw, |name| {
            (name == "VERIQ_SMTP_PASSWORD_MAIL").then(|| "example".into())
        })
        .unwrap();
        assert!(!migrated.contains("passwordEnv"));
        assert_eq!(
            serde_json::from_str::<Value>(&migrated).unwrap()["transport"]["auth"]["password"],
            "example"
        );
        assert!(materialize("SMTP", &raw, |_| None).is_err());
        relay["transport"]["auth"]["passwordEnv"] = json!("VERIQ_DATABASE_URL");
        assert!(materialize("SMTP", &relay.to_string(), |_| panic!("unapproved lookup")).is_err());
    }
}
