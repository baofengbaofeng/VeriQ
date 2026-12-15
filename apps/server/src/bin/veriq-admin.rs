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
    /// Preview the retirement of a specific receipt. Use --apply to remove its objects.
    RetireEvidence {
        #[arg(long)]
        attempt: String,
        #[arg(long)]
        receipt: String,
        #[arg(long)]
        days: u32,
        #[arg(long)]
        apply: bool,
    },
}
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    veriq_telemetry::init();
    let args = Admin::parse();
    let app = App::connect().await?;
    match args.action {
        Operation::Init { email } => println!("{}", bootstrap(&app, &email).await?),
        Operation::Migrate => migrate(&app).await?,
        Operation::RetireEvidence {
            attempt,
            receipt,
            days,
            apply,
        } => println!(
            "{}",
            retire_evidence(&app, &attempt, &receipt, days, apply).await?
        ),
        Operation::Doctor => doctor(&app).await?,
    }
    Ok(())
}
