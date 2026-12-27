//! Upgrade all OAuth profiles in place, including drafts and versions retained for rollback.
use super::*;

pub(super) async fn upgrade(db: &mut Db) -> anyhow::Result<()> {
    let groups = sqlx::query_as::<_, (i64, String, bool)>(
        "SELECT id,group_key,deleted FROM veriq_config_groups
         WHERE group_key IN ('EMPLOYEE_OAUTH','OAUTH') FOR UPDATE",
    )
    .fetch_all(&mut *db)
    .await?;
    let [(group, name, false)] = groups.as_slice() else {
        anyhow::bail!("Missing or conflicting OAuth configuration groups at 0056");
    };
    let mut last = 0_i64;
    loop {
        // Limit memory to one small batch. A profile may contain up to one MiB of protected data.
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
        for (id, reference, sealed, original) in rows {
            let raw = veriq_assets::open_config(&format!("{name}:{reference}"), &sealed).map_err(
                |_| {
                    anyhow::anyhow!(
                        "Cannot open OAuth profile at 0056. Check the installation asset key"
                    )
                },
            )?;
            let fingerprint = |key: &str| {
                veriq_assets::config_fingerprint(format!("{key}:{}", raw.as_str()).as_bytes())
                    .map_err(|_| anyhow::anyhow!("Cannot fingerprint OAuth profile at 0056"))
            };
            ensure!(
                fingerprint(name)? == original,
                "OAuth profile fingerprint mismatch at 0056"
            );
            last = id;
            // A replay must verify the existing binding without replacing a valid ciphertext again.
            if name == "OAUTH" {
                continue;
            }
            let replacement =
                veriq_assets::seal_config(&format!("OAUTH:{reference}"), raw.as_bytes())
                    .map_err(|_| anyhow::anyhow!("Cannot seal OAuth profile at 0056"))?;
            query(
                "UPDATE veriq_config_profiles SET sealed=?,fingerprint=?,updated_by=0
                 WHERE id=? AND group_id=?",
            )
            .bind(replacement)
            .bind(fingerprint("OAUTH")?)
            .bind(id)
            .bind(group)
            .execute(&mut *db)
            .await?;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL and VERIQ_ASSET_KEY"]
    async fn upgrade_rebinds_history_and_preserves_profile_ids() -> anyhow::Result<()> {
        let url = std::env::var("VERIQ_TEST_DATABASE_URL")?;
        ensure!(url.ends_with("_test"));
        let pool = MySqlPool::connect(&url).await?;
        let mut tx = pool.begin().await?;
        let db = &mut *tx;
        query("UPDATE veriq_config_groups SET group_key='EMPLOYEE_OAUTH' WHERE group_key='OAUTH'")
            .execute(&mut *db)
            .await?;
        let reference = id();
        let raw = format!(r#"{{"clientId":"{}"}}"#, id());
        let old = format!("EMPLOYEE_OAUTH:{reference}");
        let original = veriq_assets::seal_config(&old, raw.as_bytes()).unwrap();
        let hash =
            veriq_assets::config_fingerprint(format!("EMPLOYEE_OAUTH:{raw}").as_bytes()).unwrap();
        let pk = query(
            "INSERT INTO veriq_config_profiles(group_id,public_id,label,sealed,fingerprint)
             SELECT id,?,'upgrade probe',?,? FROM veriq_config_groups WHERE group_key='EMPLOYEE_OAUTH'",
        )
        .bind(&reference)
        .bind(&original)
        .bind(&hash)
        .execute(&mut *db)
        .await?
        .last_insert_id();
        upgrade(db).await?;
        let sql = MIGRATIONS.iter().find(|(v, _)| *v == 56).unwrap().1;
        sqlx::raw_sql(sql).execute(&mut *db).await?;
        let (public, sealed, fingerprint) = sqlx::query_as::<_, (String, Vec<u8>, Vec<u8>)>(
            "SELECT p.public_id,p.sealed,p.fingerprint FROM veriq_config_profiles p
             JOIN veriq_config_groups g ON p.group_id=g.id WHERE p.id=? AND g.group_key='OAUTH'",
        )
        .bind(pk)
        .fetch_one(&mut *db)
        .await?;
        assert_eq!(public, reference);
        assert_ne!(original, sealed);
        assert!(veriq_assets::open_config(&old, &sealed).is_err());
        let current = veriq_assets::open_config(&format!("OAUTH:{public}"), &sealed).unwrap();
        assert_eq!(current.as_str(), raw);
        assert_ne!(hash, fingerprint);
        assert_eq!(
            fingerprint,
            veriq_assets::config_fingerprint(format!("OAUTH:{raw}").as_bytes()).unwrap()
        );
        upgrade(db).await?;
        tx.rollback().await?;
        Ok(())
    }
}
