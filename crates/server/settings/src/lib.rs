//! Explicit per-operation snapshots. No process environment mutation, including during reload.
use sqlx::{MySqlConnection, MySqlPool};
use std::{
    collections::BTreeMap,
    env::{self, VarError},
    future::Future,
    sync::Arc,
};
use zeroize::Zeroizing;

#[derive(Default)]
pub struct Snapshot {
    pub generation: i64,
    pub values: BTreeMap<String, Option<Zeroizing<String>>>,
}
#[derive(Clone)]
pub struct Context {
    pub snapshot: Arc<Snapshot>,
    pub pool: MySqlPool,
}
tokio::task_local!(static CURRENT: Context);

impl Context {
    pub async fn run<F: Future>(&self, work: F) -> F::Output {
        CURRENT.scope(self.clone(), work).await
    }
}
pub fn inherited<F: Future>(work: F) -> impl Future<Output = F::Output> {
    let parent = CURRENT.try_with(Clone::clone).ok();
    async move {
        match parent {
            Some(ctx) => ctx.run(work).await,
            None => work.await,
        }
    }
}

/// A managed disabled value masks the deployment source even when it exists.
pub fn managed(key: &str) -> Option<Option<String>> {
    CURRENT
        .try_with(|ctx| {
            ctx.snapshot
                .values
                .get(key)
                .map(|s| s.as_ref().map(|x| x.to_string()))
        })
        .ok()
        .flatten()
}
pub fn read(key: &str) -> Result<String, VarError> {
    match managed(key) {
        Some(v) => v.ok_or(VarError::NotPresent),
        None => env::var(key),
    }
}

pub fn generation() -> Option<i64> {
    CURRENT.try_with(|ctx| ctx.snapshot.generation).ok()
}

pub async fn current() -> bool {
    let Ok(ctx) = CURRENT.try_with(Clone::clone) else {
        return true;
    };
    let Ok(mut db) = ctx.pool.acquire().await else {
        return false;
    };
    check(&mut db, &ctx, false).await
}
/// Use the existing transaction at the commit boundary. This also works with a one-connection pool.
pub async fn lock_current(db: &mut MySqlConnection) -> bool {
    let Ok(ctx) = CURRENT.try_with(Clone::clone) else {
        return true;
    };
    check(db, &ctx, true).await
}
async fn check(db: &mut MySqlConnection, ctx: &Context, lock: bool) -> bool {
    let sql = if lock {
        "SELECT generation FROM veriq_config_clock WHERE singleton=1 AND deleted=0 FOR SHARE"
    } else {
        "SELECT generation FROM veriq_config_clock WHERE singleton=1 AND deleted=0"
    };
    sqlx::query_scalar::<_, i64>(sql)
        .fetch_one(db)
        .await
        .is_ok_and(|n| n == ctx.snapshot.generation)
}
