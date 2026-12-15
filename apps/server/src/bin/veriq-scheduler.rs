#[tokio::main]
async fn main() -> anyhow::Result<()> {
    veriq_server::run(veriq_server::Role::Scheduler).await
}
