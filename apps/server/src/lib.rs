//! Host the non-HTTP control roles. The executable fixes the role so a deployment can independently
//! scale compilation, scheduling and delivery while using the same schema and artifact checks.
//! The role boundary matters for shutdown. A compiler iteration can own a child process, a scheduler
//! iteration can hold a transaction, and the worker owns two independent consumer loops. Each path must
//! finish or yield to the application's common shutdown deadline.
//! A process that exits after a deadline can leave durable work behind. Compilation fences, attempt
//! receipts and delivery leases remain the authority on restart. Process liveness is never used as
//! evidence that another replica may repeat an external side effect.
use std::time::Duration;
use veriq_control::{App, compiler, doctor, sweep, worker};

/// Select the control process at its binary entry point. Each process owns its pool budget and
/// shutdown deadline, including both consumers hosted together in the Worker process.
pub enum Role {
    /// Run maintenance and local notification delivery concurrently. Each consumer owns its idle delay,
    /// error handling and admission checks. The host waits for both on shutdown.
    Worker,
    /// Advance due schedules and revoke or quarantine work that lost authorization. Lease cleanup must
    /// still run if the current settings snapshot cannot admit new schedules.
    Scheduler,
    /// Claim a compilation, run the compiler outside SQL and finalize only under the claim fence. A
    /// second process may take over an expired claim while the first is still computing.
    Compiler,
}

/// Verify the installed schema and artifact store before taking any work. Worker and scheduler
/// subscriptions must be ready before their first configuration-dependent decision. Service exit
/// and process signals share the same drain path so admission closes before detached receipts finish.
/// An idle result from a single-batch role schedules a delay. A productive batch can immediately look
/// for another item. The worker instead returns after its consumers stop, so feeding its return value
/// into the single-batch loop would restart a drained service.
/// Startup and batch errors propagate to the process supervisor. Recoverable delivery failures are
/// handled inside the worker so an unavailable external endpoint cannot stop local notification
/// progress.
pub async fn run(role: Role) -> anyhow::Result<()> {
    veriq_telemetry::init();
    let app = App::connect().await?;
    doctor(&app).await?;
    // Start reporting settings consumption only for the roles that use published profiles here. The
    // compiler follows its own source and revision checks and does not register a fictitious profile
    // consumer.
    if let Some(name) = match role {
        Role::Worker => Some("worker"),
        Role::Scheduler => Some("scheduler"),
        Role::Compiler => None,
    } {
        app.watch_settings(name).await?;
    }
    // Schedule discovery uses a slower idle cadence than interactive compilation. These timers only
    // pace polling. Eligibility and expiry use the shared database clock across replicas.
    let idle = match role {
        Role::Scheduler => Duration::from_secs(2),
        _ => Duration::from_millis(500),
    };
    app.supervise(async {
        while !app.stopping() {
            let processed = match role {
                Role::Compiler => compiler(&app).await?,
                Role::Scheduler => sweep(&app).await?,
                Role::Worker => {
                    worker(&app).await;
                    break;
                }
            };
            // A shutdown can arrive after the loop condition but before sleep. Select on the stop
            // notification here to avoid spending the drain budget on an idle interval.
            if !processed {
                tokio::select! {
                    _ = app.stopped() => break,
                    _ = tokio::time::sleep(idle) => {}
                }
            }
        }
        Ok(())
    })
    .await
}
