use clap::Parser;
#[derive(Parser)]
struct Args {
    #[arg(long, env = "VERIQ_LISTEN", default_value = "127.0.0.1:3000")]
    listen: String,
    #[cfg(feature = "s3")]
    #[command(subcommand)]
    action: Option<Action>,
}
#[cfg(feature = "s3")]
#[derive(clap::Subcommand)]
enum Action {
    /// Offline transfer for veriq-recovery. Keep the database and bucket isolated.
    RecoveryObjects {
        mode: Mode,
        root: std::path::PathBuf,
    },
}
#[cfg(feature = "s3")]
#[derive(Clone, clap::ValueEnum)]
enum Mode {
    Capture,
    Restore,
}
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    #[cfg(feature = "s3")]
    if let Some(Action::RecoveryObjects { mode, root }) = args.action {
        return veriq_control::transfer_objects(&root, matches!(mode, Mode::Restore)).await;
    }
    veriq_telemetry::init();
    veriq_control::App::connect()
        .await?
        .serve(&args.listen)
        .await
}
