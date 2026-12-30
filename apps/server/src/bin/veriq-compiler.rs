//! Run the compilation service or a single admission pass. Both paths verify the same installation
//! before touching the queue. The one-shot path is useful for a disposable worker or an operator
//! checking that a queued review can progress.
//! The exit status describes execution of the pass. An empty queue or a shared capacity limit can yield
//! a successful pass with no claimed job. Inspect the compilation record for diagnostics and the status
//! of an individual review.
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
        // The boolean tells the long-running host whether to poll again immediately. A one-shot
        // invocation intentionally returns even when more work might be ready.
        veriq_control::compiler(&app).await?;
        return Ok(());
    }
    // Keep the continuous path on the shared role host so it observes process signals and drains an
    // admitted compilation before exiting.
    veriq_server::run(veriq_server::Role::Compiler).await
}
