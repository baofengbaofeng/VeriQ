use super::*;
use tokio::sync::{Mutex, RwLock};

#[derive(Default)]
pub(crate) struct Cache {
    snapshot: RwLock<Option<Arc<Snapshot>>>,
    refresh: Mutex<()>,
    // Reuse the verifier, its JWKS cache and its outbound concurrency limit across requests.
    oauth: std::sync::Mutex<Option<(i64, Arc<veriq_identity::oauth::Verifier>)>>,
}

async fn generation(pool: &MySqlPool) -> Result<i64> {
    Ok(
        query_scalar("SELECT generation FROM veriq_config_clock WHERE singleton=1 AND deleted=0")
            .fetch_one(pool)
            .await?,
    )
}

impl Cache {
    pub(crate) fn verifier(&self, local: bool) -> Result<Arc<veriq_identity::oauth::Verifier>> {
        let generation = veriq_settings::generation().ok_or(UNAUTH)?;
        let mut cached = self.oauth.lock().map_err(|_| BUSY)?;
        if let Some((_, v)) = cached.as_ref().filter(|(n, _)| *n == generation) {
            return Ok(v.clone());
        }
        let v = Arc::new(veriq_identity::oauth::Verifier::configured(local)?.ok_or(UNAUTH)?);
        *cached = Some((generation, v.clone()));
        Ok(v)
    }
    async fn reload(&self, pool: &MySqlPool, n: i64) -> Result<Arc<Snapshot>> {
        if let Some(s) = self
            .snapshot
            .read()
            .await
            .as_ref()
            .filter(|s| s.generation == n)
        {
            return Ok(s.clone());
        }
        let _guard = self.refresh.lock().await;
        if let Some(s) = self
            .snapshot
            .read()
            .await
            .as_ref()
            .filter(|s| s.generation == n)
        {
            return Ok(s.clone());
        }
        // One consistent read bounds recovery even if the consumer missed several publications.
        let rows=query("SELECT c.generation,g.group_key,g.source_mode,g.setting,g.revision,r.schema_version,r.setting published,r.digest,p.sealed
      FROM veriq_config_clock c CROSS JOIN veriq_config_groups g
      LEFT JOIN veriq_config_revisions r ON r.group_id=g.id AND r.revision=g.revision AND r.deleted=0
      LEFT JOIN veriq_config_profiles p ON p.group_id=g.id AND p.public_id=g.setting AND p.deleted=0
      WHERE c.singleton=1 AND c.deleted=0 AND g.deleted=0").fetch_all(pool).await?;
        checked(rows.len() == GROUPS.len(), BUSY)?;
        let mut snapshot = Snapshot {
            generation: rows[0].try_get("generation")?,
            ..Default::default()
        };
        for row in rows {
            let key: String = row.try_get("group_key")?;
            checked(GROUPS.contains(&key.as_str()), BUSY)?;
            if row.try_get::<String, _>("source_mode")? == "deployment" {
                checked(row.try_get::<i64, _>("revision")? == 0, BUSY)?;
                continue;
            }
            let setting: String = row.try_get("setting")?;
            checked(
                row.try_get::<i32, _>("schema_version")? == 1
                    && row.try_get::<String, _>("published")? == setting
                    && row.try_get::<Vec<u8>, _>("digest")? == digest(&setting),
                BUSY,
            )?;
            let value = if setting == "disabled" {
                None
            } else {
                let bytes: Vec<u8> = row.try_get("sealed")?;
                let plain = veriq_assets::open_config(&format!("{key}:{setting}"), &bytes)?;
                profiles::validate(&key, &plain)?;
                Some(plain)
            };
            snapshot.values.insert(format!("VERIQ_{key}"), value);
        }
        *self.oauth.lock().map_err(|_| BUSY)? = None;
        let s = Arc::new(snapshot);
        *self.snapshot.write().await = Some(s.clone());
        Ok(s)
    }
}

impl App {
    // Allow only recovery paths with all deployment grants masked and a non-publishable generation.
    pub(crate) fn recovery_context(&self) -> Context {
        let values = GROUPS
            .iter()
            .map(|group| (format!("VERIQ_{group}"), None))
            .collect();
        Context {
            snapshot: Arc::new(Snapshot {
                generation: -1,
                values,
            }),
            pool: self.pool.clone(),
        }
    }
    pub(crate) async fn settings_context(&self) -> Result<Context> {
        let n = generation(&self.pool).await?;
        let snapshot = self.settings.reload(&self.pool, n).await?;
        Ok(Context {
            snapshot,
            pool: self.pool.clone(),
        })
    }
    pub async fn watch_settings(&self, role: &'static str) -> anyhow::Result<()> {
        let app = self.clone();
        let instance = std::env::var("VERIQ_INSTANCE_NAME")
            .unwrap_or_else(|_| format!("{role}-{}", std::process::id()));
        anyhow::ensure!(
            !instance.trim().is_empty()
                && instance.len() <= 128
                && !instance.chars().any(char::is_control),
            "Invalid instance name"
        );
        let boot = id();
        tokio::spawn(async move {
            let mut last = None;
            let mut applied = -1;
            let mut heartbeat = std::time::Instant::now();
            loop {
                if app.stopping() {
                    break;
                }
                let checked = generation(&app.pool).await.unwrap_or(-1);
                let ok = if checked >= 0
                    && let Ok(snapshot) = app.settings.reload(&app.pool, checked).await
                {
                    applied = snapshot.generation;
                    true
                } else {
                    false
                };
                let status = (checked, applied, ok);
                if (last!=Some(status)||heartbeat.elapsed()>=Duration::from_secs(30)) &&
                query("INSERT INTO veriq_config_consumers(public_id,instance_name,role_name,checked_generation,applied_generation,schema_version,error_code,heartbeat)
                    VALUES(?,?,?,?,?,1,?,UTC_TIMESTAMP(6)) AS incoming ON DUPLICATE KEY UPDATE checked_generation=incoming.checked_generation,
                    applied_generation=incoming.applied_generation,error_code=incoming.error_code,heartbeat=incoming.heartbeat")
                    .bind(&boot).bind(&instance).bind(role).bind(checked).bind(applied).bind(if ok{""}else{"CONFIG_RELOAD_FAILED"})
                    .execute(&app.pool).await.is_ok(){
                heartbeat=std::time::Instant::now();last=Some(status);
            }
                let delay = 4000 + (Uuid::new_v4().as_u128() % 2001) as u64;
                tokio::select! {_=app.stopped()=>break,_=tokio::time::sleep(Duration::from_millis(delay))=>{}}
            }
        });
        Ok(())
    }
}
