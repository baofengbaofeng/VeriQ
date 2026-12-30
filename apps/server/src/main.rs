//! HTTP process entry point. The listening address selects the local socket. The public origin used for
//! cookies, links and request validation comes from the application configuration and may be different
//! behind a reverse proxy.
//! The default listener stays on loopback. Changing the bind address does not make another origin
//! trusted. The application validates its canonical public origin independently before serving requests.
//! An S3-enabled build also exposes the recovery transfer command. Its purpose is offline movement of
//! backup objects under operator control. Selecting that subcommand must never start the HTTP listener
//! or a background consumer.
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
// Keep the operator-only object transfer in the feature-gated command parser. A build without the
// backend must reject the command as unsupported rather than starting a normal API server.
enum Action {
    /// Offline transfer for veriq-recovery. Keep the database and bucket isolated.
    RecoveryObjects {
        mode: Mode,
        root: std::path::PathBuf,
    },
}
#[cfg(feature = "s3")]
#[derive(Clone, clap::ValueEnum)]
// Capture reads the configured store into a recovery directory. Restore reverses the direction. Pass
// the mode explicitly because selecting the wrong direction changes which copy is authoritative.
enum Mode {
    Capture,
    Restore,
}
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    #[cfg(feature = "s3")]
    if let Some(Action::RecoveryObjects { mode, root }) = args.action {
        // Propagate the transfer result directly to the recovery tool. Even a failed transfer must
        // terminate this invocation so an orchestration script cannot mistake a running server for a
        // completed backup.
        return veriq_control::transfer_objects(&root, matches!(mode, Mode::Restore)).await;
    }
    veriq_telemetry::init();
    // Construct the process state before binding. The serve path performs installation checks and can
    // return an error before any endpoint becomes reachable.
    veriq_control::App::connect()
        .await?
        .serve(&args.listen)
        .await
}
