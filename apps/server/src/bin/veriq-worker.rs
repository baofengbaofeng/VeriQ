//! Start one worker process with a bounded maintenance consumer and a separate inbox consumer.
//! The inbox transaction assigns recipient sequence numbers before marking a local event sent. Outbound
//! delivery has its own claim and acknowledgement. A slow relay must not keep the same process from
//! advancing the inbox.
//! Both consumers share the process shutdown path. An interrupted handoff can be recovered as uncertain
//! on the next boot, so a successful restart never implies permission to resend a credential.
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    veriq_server::run(veriq_server::Role::Worker).await
}
