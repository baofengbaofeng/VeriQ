use super::*;

pub(crate) fn validate(key: &str, raw: &str) -> Result<()> {
    checked(raw.len() <= 1_048_576, PROFILE)?;
    let valid = match key {
        "SMTP" => veriq_delivery::IdentityRelay::from_settings(raw).is_ok(),
        "OAUTH" => veriq_identity::oauth::Verifier::from_settings(
            raw,
            std::env::var("VERIQ_ORIGIN").is_ok_and(|v| v.starts_with("http://127.0.0.1:")),
        )
        .is_ok(),
        _ => false,
    };
    checked(valid, PROFILE)
}

pub(crate) async fn candidate(db: &mut Db, group: i64, key: &str, reference: &str) -> Result<()> {
    if reference != "disabled" {
        Uuid::parse_str(reference).map_err(|_| PROFILE)?;
        let sealed: Vec<u8> = query_scalar(
            "SELECT sealed FROM veriq_config_profiles WHERE group_id=? AND \
                public_id=? AND deleted=0 FOR SHARE",
        )
        .bind(group)
        .bind(reference)
        .fetch_optional(db)
        .await?
        .ok_or(PROFILE)?;
        let raw = veriq_assets::open_config(&format!("{key}:{reference}"), &sealed)?;
        validate(key, &raw)?;
    }
    Ok(())
}

pub(crate) async fn register(
    db: &mut Db,
    pk: i64,
    group: &str,
    label: &str,
    raw: &str,
) -> Result<String> {
    let normalized = veriq_crypto::canonical_json(serde_json::from_str(raw).map_err(|_| PROFILE)?);
    let hash = veriq_assets::config_fingerprint(format!("{group}:{normalized}").as_bytes())?;
    let public = id();
    let sealed = veriq_assets::seal_config(&format!("{group}:{public}"), normalized.as_bytes())?;
    query("INSERT INTO veriq_config_profiles(group_id,public_id,label,sealed,fingerprint) VALUES(?,?,?,?,?) \
                ON DUPLICATE KEY UPDATE id=id")
       .bind(pk).bind(&public).bind(label.trim()).bind(sealed).bind(&hash).execute(&mut *db).await?;
    query_scalar(
        "SELECT public_id FROM veriq_config_profiles WHERE group_id=? AND \
            fingerprint=? AND deleted=0",
    )
    .bind(pk)
    .bind(hash)
    .fetch_optional(db)
    .await?
    .ok_or(PROFILE)
}

pub(crate) struct Publication<'a> {
    pub value: &'a str,
    pub actor: i64,
    pub reason: &'a str,
    pub operation: &'a str,
}

/// The caller holds both the installation clock and the group head for update.
pub(crate) async fn publish(
    db: &mut Db,
    group: i64,
    previous: i64,
    generation: i64,
    change: Publication<'_>,
) -> Result<(i64, i64)> {
    let revision = previous.checked_add(1).ok_or(BUSY)?;
    let serial = generation.checked_add(1).ok_or(BUSY)?;
    let Publication {
        value,
        actor,
        reason,
        operation,
    } = change;
    query("INSERT INTO veriq_config_revisions(public_id,group_id,revision,setting,digest,reason,created_by,updated_by)
           VALUES(?,?,?,?,?,?,?,?)")
        .bind(id()).bind(group).bind(revision).bind(value).bind(digest(value)).bind(reason)
        .bind(actor).bind(actor).execute(&mut *db).await?;
    query("UPDATE veriq_config_groups SET revision=?,setting=?,updated_by=? WHERE id=?")
        .bind(revision)
        .bind(value)
        .bind(actor)
        .bind(group)
        .execute(&mut *db)
        .await?;
    query("UPDATE veriq_config_clock SET generation=?,updated_by=? WHERE singleton=1")
        .bind(serial)
        .bind(actor)
        .execute(&mut *db)
        .await?;
    query("INSERT INTO veriq_config_changes(generation,group_id,revision,operation,created_by,updated_by)
           VALUES(?,?,?,?,?,?)")
        .bind(serial).bind(group).bind(revision).bind(operation).bind(actor).bind(actor).execute(db).await?;
    Ok((revision, serial))
}
