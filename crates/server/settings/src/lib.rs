//! Explicit per-operation snapshots. No process environment mutation, including during reload.
use sqlx::{MySqlConnection, MySqlPool};
use std::{collections::BTreeMap, future::Future, sync::Arc};
use zeroize::Zeroizing;

/// A coherent view of all published groups at one database generation.
/// The consumer validates every referenced revision before making this view visible. A request can
/// therefore use several profiles without combining endpoints from one publication with credentials from
/// another.
/// An old view may stay alive while a replacement loads. Recheck the generation before sending a request
/// or making its result visible.
#[derive(Default)]
pub struct Snapshot {
    /// Identifies the installation-wide publication. Individual group revisions can advance at different
    /// rates, so comparing one group's revision cannot validate this view.
    pub generation: i64,
    /// Only enabled groups have entries. Values contain decrypted settings and may include credentials.
    /// Keep them out of request diagnostics, even when parsing fails.
    pub values: BTreeMap<String, Zeroizing<String>>,
}
/// Binds a snapshot to the pool that can verify it. Cloning shares both resources and does not fetch the
/// latest configuration. A new batch needs a fresh context from the application.
#[derive(Clone)]
pub struct Context {
    pub snapshot: Arc<Snapshot>,
    pub pool: MySqlPool,
}
tokio::task_local!(static CURRENT: Context);

impl Context {
    /// Poll work with this snapshot installed as the task-local settings source.
    /// The binding follows the future through suspension and restores the surrounding scope on return. A
    /// task spawned from inside the future has its own task-local storage. Wrap detached work with
    /// `inherited` before spawning it if it must finish against the same settings.
    pub async fn run<F: Future>(&self, work: F) -> F::Output {
        CURRENT.scope(self.clone(), work).await
    }
}
/// Capture the parent's binding when constructing the future, before a child task can be scheduled.
/// Moving the lookup inside the async block would resolve the context of the first poller. In a detached
/// model call that could lose the generation used to authorize the request and reserve its budget.
/// Without a parent binding the returned future runs directly in the polling task's scope.
/// The child below starts polling after the parent's scope has already returned.
/// ```
/// use sqlx::mysql::MySqlPoolOptions;
/// use veriq_settings::{Context, Snapshot, generation, inherited};
/// # #[tokio::main]
/// # async fn main() -> Result<(), Box<dyn std::error::Error>> {
/// let operation = Context {
///     snapshot: Snapshot { generation: 7, ..Default::default() }.into(),
///     pool: MySqlPoolOptions::new().connect_lazy("mysql://localhost/example")?,
/// };
/// let child = operation.run(async { inherited(async { generation() }) }).await;
/// assert_eq!(generation(), None);
/// assert_eq!(tokio::spawn(child).await?, Some(7));
/// # Ok(())
/// # }
/// ```
pub fn inherited<F: Future>(work: F) -> impl Future<Output = F::Output> {
    let parent = CURRENT.try_with(Clone::clone).ok();
    async move {
        match parent {
            Some(ctx) => ctx.run(work).await,
            None => work.await,
        }
    }
}

/// No snapshot, unpublished and explicitly disabled groups all deny the operation.
/// The caller receives an independently owned copy that clears its buffer when dropped. Further copies
/// made while decoding a profile need their own lifetime and redaction policy.
pub fn profile(group: &str) -> Option<Zeroizing<String>> {
    CURRENT
        .try_with(|ctx| ctx.snapshot.values.get(group).cloned())
        .ok()
        .flatten()
}

/// Tag derived resources such as OAuth verifiers with their originating generation. Absence means that
/// the task has no binding. It must never collide with a real cache key.
pub fn generation() -> Option<i64> {
    CURRENT.try_with(|ctx| ctx.snapshot.generation).ok()
}

/// Check freshness before performing external work without holding a database lock across I/O.
/// This is a point-in-time check. A publication can race with the remote response, so use `lock_current`
/// inside the transaction that would expose that response.
/// With a bound context, pool exhaustion, a missing clock row and read errors all prevent dispatch.
/// Unscoped work bypasses this check. Callers needing a configured endpoint must first require its
/// profile.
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
/// A successful shared lock prevents a generation update until the caller commits or rolls back. In
/// autocommit mode that protection ends with the query itself.
/// Like `current`, this function accepts unscoped work. It cannot establish that the required profile
/// exists or that the caller holds a workspace grant.
pub async fn lock_current(db: &mut MySqlConnection) -> bool {
    let Ok(ctx) = CURRENT.try_with(Clone::clone) else {
        return true;
    };
    check(db, &ctx, true).await
}
// The clock is shared by all groups. Even if the operation touched only one endpoint, a new publication
// can change a dependent policy that was consulted earlier in the same operation.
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
