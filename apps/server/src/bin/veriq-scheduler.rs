//! Schedule and reconcile work against the installation database. Multiple replicas can run this entry
//! point because the domain queries coordinate claims and expiry through row locks.
//! The host sleeps only when a sweep reports no immediate follow-up. An expired assignment with unproven
//! process shutdown still consumes capacity. Starting another scheduler cannot release it without the
//! required evidence.
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    veriq_server::run(veriq_server::Role::Scheduler).await
}
