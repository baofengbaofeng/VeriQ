use clap::{Parser, Subcommand};
use veriq_control::*;
#[derive(Parser)]
struct Admin {
    #[command(subcommand)]
    action: Operation,
}
#[derive(Subcommand)]
enum Operation {
    Migrate,
    Init {
        #[arg(long)]
        email: String,
    },
    Doctor,
}
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    veriq_telemetry::init();
    let args = Admin::parse();
    let app = App::connect().await?;
    match args.action {
        Operation::Init { email } => println!("{}", bootstrap(&app, &email).await?),
        Operation::Migrate => migrate(&app).await?,
        Operation::Doctor => doctor(&app).await?,
    }
    Ok(())
}
