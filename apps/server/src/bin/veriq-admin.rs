//! Privileged installation and evidence maintenance commands. The operator selects a single action per
//! process. A migration needs database connectivity before the application can rely on the schema,
//! whereas the installation health check also opens the artifact backend.
//! For a new installation run migration, verify the resulting schema and storage, then initialize the
//! first administrator. Repeating migration verifies the installed ledger. Repeating initialization must
//! not mint another initial administrator.
//! The initial password comes from the environment. The initialization reply contains public account and
//! workspace identifiers so deployment tooling can consume it without parsing a credential.
//! Evidence retirement is a separate operation keyed to an existing attempt and completion receipt. A
//! preview may read objects to verify their integrity. Supplying the apply flag makes the recorded
//! intent actionable and permits deletion.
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
    match args.action {
        // The HTTP installer and this command converge on the same serialized bootstrap operation. An
        // earlier check by deployment tooling cannot reserve the first-account slot.
        Operation::Init { email } => {
            println!("{}", bootstrap(&App::connect().await?, &email).await?)
        }
        // Open only the database pool. Requiring a fully initialized application here could prevent the
        // command that creates the very tables later checks need.
        Operation::Migrate => migrate(&database_pool().await?).await?,
        // Pass both identifiers and the retention period on every invocation. A retry after
        // interruption must inspect the original receipt and object set before resuming a recorded
        // retirement.
        Operation::RetireEvidence {
            attempt,
            receipt,
            days,
            apply,
        } => println!(
            "{}",
            retire_evidence(&App::connect().await?, &attempt, &receipt, days, apply).await?
        ),
        // Perform read-only verification rather than applying missing migrations. A failing health
        // check should remain visible until an explicit maintenance operation repairs the installation.
        Operation::Doctor => doctor(&App::connect().await?).await?,
    }
    Ok(())
}
