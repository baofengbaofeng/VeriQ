use clap::Parser;
#[derive(Parser)]
struct Args {
    #[arg(long, env = "VERIQ_LISTEN", default_value = "127.0.0.1:3000")]
    listen: String,
}
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    veriq_telemetry::init();
    let args = Args::parse();
    veriq_control::App::connect()
        .await?
        .serve(&args.listen)
        .await
}
