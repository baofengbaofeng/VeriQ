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
    /// Validate and compare an operator-supplied configuration. Import never publishes.
    ConfigImport {
        #[arg(long)]
        group: String,
        #[arg(long)]
        label: String,
        #[arg(long)]
        apply: bool,
    },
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
    match args.action {
        Operation::Init { email } => {
            println!("{}", bootstrap(&App::connect().await?, &email).await?)
        }
        Operation::Migrate => migrate(&database_pool().await?).await?,
        Operation::RetireEvidence {
            attempt,
            receipt,
            days,
            apply,
        } => println!(
            "{}",
            retire_evidence(&App::connect().await?, &attempt, &receipt, days, apply).await?
        ),
        Operation::ConfigImport {
            group,
            label,
            apply,
        } => println!(
            "{}",
            import_configuration(&database_pool().await?, &group, &label, apply).await?
        ),
        Operation::Doctor => doctor(&App::connect().await?).await?,
    }
    Ok(())
}
