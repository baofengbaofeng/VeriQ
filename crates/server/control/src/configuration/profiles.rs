use super::*;

pub(super) fn validate(key: &str, raw: &str) -> Result<()> {
    checked(raw.len() <= 1_048_576, PROFILE)?;
    let valid = match key {
        "SMTP" => veriq_delivery::IdentityRelay::from_settings(raw).is_ok(),
        "EMPLOYEE_OAUTH" => veriq_identity::oauth::Verifier::from_settings(
            raw,
            std::env::var("VERIQ_ORIGIN").is_ok_and(|v| v.starts_with("http://127.0.0.1:")),
        )
        .is_ok(),
        _ => false,
    };
    checked(valid, PROFILE)
}

pub(super) async fn candidate(db: &mut Db, group: i64, key: &str, reference: &str) -> Result<()> {
    if reference != "disabled" {
        Uuid::parse_str(reference).map_err(|_| PROFILE)?;
        let sealed:Vec<u8>=query_scalar("SELECT sealed FROM veriq_config_profiles WHERE group_id=? AND public_id=? AND deleted=0 FOR SHARE")
      .bind(group).bind(reference).fetch_optional(db).await?.ok_or(PROFILE)?;
        let raw = veriq_assets::open_config(&format!("{key}:{reference}"), &sealed)?;
        validate(key, &raw)?;
    }
    Ok(())
}

pub(super) fn deployment(group: &str) -> anyhow::Result<String> {
    use anyhow::Context as _;
    std::env::var(format!("VERIQ_{group}")).context("Missing deployment value")
}

/// Offline registration remains available for operators.
pub async fn import_configuration(
    pool: &MySqlPool,
    group: &str,
    label: &str,
    apply: bool,
) -> anyhow::Result<Value> {
    use anyhow::ensure;
    ensure!(
        GROUPS.contains(&group)
            && !label.trim().is_empty()
            && label.chars().count() <= 80
            && !label.chars().any(char::is_control),
        "Unknown group or invalid label"
    );
    let row = query(
        "SELECT id,revision,setting FROM veriq_config_groups WHERE group_key=? AND deleted=0",
    )
    .bind(group)
    .fetch_one(pool)
    .await?;
    let pk: i64 = row.try_get("id")?;
    let revision: i64 = row.try_get("revision")?;
    let active: String = row.try_get("setting")?;
    let raw = deployment(group)?;
    ensure!(
        validate(group, &raw).is_ok(),
        "Invalid configuration or missing trust material"
    );
    let reference = register(&mut *pool.acquire().await?, pk, group, label, &raw, apply)
        .await
        .map_err(|_| anyhow::anyhow!("Failed to register profile"))?;
    Ok(
        json!({"group":group,"revision":revision.to_string(),"matches":reference.as_ref()==Some(&active),"profile":reference,"publishVia":"admin/config"}),
    )
}

pub(super) async fn register(
    db: &mut Db,
    pk: i64,
    group: &str,
    label: &str,
    raw: &str,
    apply: bool,
) -> Result<Option<String>> {
    let normalized = veriq_crypto::canonical_json(serde_json::from_str(raw).map_err(|_| PROFILE)?);
    let hash = veriq_assets::config_fingerprint(format!("{group}:{normalized}").as_bytes())?;
    if apply {
        let public = id();
        let sealed =
            veriq_assets::seal_config(&format!("{group}:{public}"), normalized.as_bytes())?;
        query("INSERT INTO veriq_config_profiles(group_id,public_id,label,sealed,fingerprint) VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id")
       .bind(pk).bind(&public).bind(label.trim()).bind(sealed).bind(&hash).execute(&mut *db).await?;
    }
    let reference:Option<String>=query_scalar("SELECT public_id FROM veriq_config_profiles WHERE group_id=? AND fingerprint=? AND deleted=0").bind(pk).bind(hash).fetch_optional(db).await?;
    Ok(reference)
}
