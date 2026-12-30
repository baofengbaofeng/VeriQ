//! Each API process reserves independent SQL capacity for lease traffic,
//! transfers, model work and the console. They share one authority and the
//! exact same session setup, never a transaction or a cached grant.
use super::*;

#[derive(Deserialize, Clone, Copy)]
#[serde(deny_unknown_fields)]
pub(super) struct Limits {
    pub api: u32,
    runtime: u32,
    transfer: u32,
    ai: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            api: 12,
            runtime: 6,
            transfer: 3,
            ai: 3,
        }
    }
}

impl Limits {
    fn parse(raw: &str) -> anyhow::Result<Self> {
        let limits: Self =
            serde_json::from_str(raw).map_err(|_| anyhow::anyhow!("Invalid VERIQ_MYSQL_POOLS"))?;
        anyhow::ensure!(
            [limits.api, limits.runtime, limits.transfer, limits.ai]
                .into_iter()
                .all(|n| (1..=256).contains(&n)),
            "Each VERIQ_MYSQL_POOLS limit must be between 1 and 256"
        );
        Ok(limits)
    }

    /// Use defaults only when the setting is absent. Reject malformed input rather than silently
    /// changing the number of concurrent connections a deployment expects each replica to open.
    pub fn configured() -> anyhow::Result<Self> {
        match std::env::var("VERIQ_MYSQL_POOLS") {
            Ok(raw) => Self::parse(&raw),
            Err(std::env::VarError::NotPresent) => Ok(Self::default()),
            Err(_) => anyhow::bail!("Invalid VERIQ_MYSQL_POOLS"),
        }
    }
}

pub(super) struct Pools {
    api: MySqlPool,
    runtime: MySqlPool,
    transfer: MySqlPool,
    ai: MySqlPool,
}

impl Pools {
    /// Reuse the existing API pool and allocate independent queues for the other traffic classes. Copy
    /// the connection and session options into lazy pools so idle classes need not reserve connections
    /// on startup.
    pub fn new(api: &MySqlPool, limits: Limits) -> Self {
        let separate = |n| {
            api.options()
                .clone()
                .max_connections(n)
                .connect_lazy_with((*api.connect_options()).clone())
        };
        Self {
            api: api.clone(),
            runtime: separate(limits.runtime),
            transfer: separate(limits.transfer),
            ai: separate(limits.ai),
        }
    }

    /// Use the same transfer budget for paths served outside the generic route dispatcher. A long upload
    /// should not compete with the connection needed to renew an execution lease.
    pub fn transfer(&self) -> &MySqlPool {
        &self.transfer
    }

    /// Select by the normalized route segments before acquiring a database connection. Match dataset and
    /// offline transfers before the general runtime prefix so bulk work cannot exhaust renewal capacity.
    /// The selected pool determines scheduling only. Every operation still authenticates against the
    /// session and workspace state on the connection that performs the work.
    pub fn select(&self, path: &[&str]) -> &MySqlPool {
        match path {
            ["uploads", ..]
            | ["workspaces", _, "attachment-uploads", _]
            | ["reports", _, "artifacts", _]
            | [
                "workspaces",
                _,
                "offline-packages" | "attempts",
                _,
                "artifacts",
                _,
            ]
            | ["runtime", "offline"]
            | ["runtime", "attempts", _, "datasets"] => &self.transfer,
            ["runtime", ..] => &self.runtime,
            ["workspaces", _, "ai" | "agent", ..] => &self.ai,
            _ => &self.api,
        }
    }

    /// Report limits, established connections and idle counts per traffic class and for this process as
    /// a whole. The measurements are sampled sequentially and cannot be used as a transactionally
    /// consistent cluster-wide admission decision.
    pub fn metrics(&self) -> String {
        let mut totals = [0usize; 3];
        let mut output = String::new();
        for (name, pool) in [
            ("api", &self.api),
            ("runtime", &self.runtime),
            ("transfer", &self.transfer),
            ("ai", &self.ai),
        ] {
            let values = [
                pool.options().get_max_connections() as usize,
                pool.size() as usize,
                pool.num_idle(),
            ];
            for (i, label) in ["max", "size", "idle"].into_iter().enumerate() {
                totals[i] += values[i];
                output.push_str(&format!(
                    "veriq_mysql_{}_pool_{} {}\n",
                    name, label, values[i]
                ));
            }
        }
        for (label, value) in ["max", "size", "idle"].into_iter().zip(totals) {
            output.push_str(&format!("veriq_mysql_pool_{label} {value}\n"));
        }
        output
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pool_limits_reject_unknown_missing_and_out_of_range_values() {
        let valid = json!({"api":12,"runtime":6,"transfer":3,"ai":3});
        assert!(Limits::parse(&valid.to_string()).is_ok());
        for key in ["api", "runtime", "transfer", "ai"] {
            for invalid in [json!(0), json!(257), Value::Null, json!("2")] {
                let mut bad = valid.clone();
                bad[key] = invalid;
                assert!(Limits::parse(&bad.to_string()).is_err());
            }
        }
        let mut bad = valid;
        bad["shared"] = json!(4);
        assert!(Limits::parse(&bad.to_string()).is_err());
        assert!(Limits::parse("{}").is_err());
    }

    #[tokio::test]
    #[ignore = "requires a disposable VERIQ_TEST_DATABASE_URL"]
    async fn renewal_keeps_a_connection_when_other_pools_are_exhausted() {
        let url = std::env::var("VERIQ_TEST_DATABASE_URL").unwrap();
        assert!(url.ends_with("_test"));
        let api = MySqlPoolOptions::new()
            .max_connections(1)
            .after_connect(|conn, _| {
                Box::pin(async move {
                    query("SET @veriq_test_pool=17").execute(conn).await?;
                    Ok(())
                })
            })
            .connect(&url)
            .await
            .unwrap();
        let pools = Pools::new(
            &api,
            Limits {
                api: 1,
                runtime: 1,
                transfer: 1,
                ai: 1,
            },
        );
        let mut held = Vec::new();
        for path in [
            &["workspaces"][..],
            &["uploads", "id", "digest"],
            &["workspaces", "w", "ai", "send"],
        ] {
            let pool = pools.select(path);
            held.push(pool.acquire().await.unwrap());
            assert!(pool.try_acquire().is_none());
        }
        assert!(
            pools
                .select(&["runtime", "offline"])
                .try_acquire()
                .is_none()
        );
        assert!(
            pools
                .select(&["runtime", "attempts", "id", "datasets"])
                .try_acquire()
                .is_none()
        );
        assert!(
            pools
                .select(&["workspaces", "id", "attachment-uploads", "id"])
                .try_acquire()
                .is_none()
        );
        let pool = pools.select(&["runtime", "attempts", "id", "heartbeat"]);
        let n: i64 = query_scalar("SELECT CAST(@veriq_test_pool AS SIGNED)")
            .fetch_one(pool)
            .await
            .unwrap();
        assert_eq!(n, 17);
        assert_eq!(pools.runtime.size(), 1);
        assert!(pools.metrics().contains("veriq_mysql_pool_max 4\n"));
    }
}
