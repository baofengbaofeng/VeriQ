use clap::Parser;

#[derive(Parser)]
struct Args {
    /// Check the installation, attempt at most one queued compilation and exit.
    #[arg(long)]
    once: bool,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    if Args::parse().once {
        veriq_telemetry::init();
        let app = veriq_control::App::connect().await?;
        veriq_control::doctor(&app).await?;
        veriq_control::compiler(&app).await?;
        return Ok(());
    }
    veriq_server::run(veriq_server::Role::Compiler).await
}
