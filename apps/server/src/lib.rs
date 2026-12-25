use std::time::Duration;
use veriq_control::{App, compiler, doctor, sweep, worker};

pub enum Role {
    Worker,
    Scheduler,
    Compiler,
}

pub async fn run(role: Role) -> anyhow::Result<()> {
    veriq_telemetry::init();
    let app = App::connect().await?;
    doctor(&app).await?;
    if let Some(name) = match role {
        Role::Worker => Some("worker"),
        Role::Scheduler => Some("scheduler"),
        Role::Compiler => None,
    } {
        app.watch_settings(name).await?;
    }
    let idle = match role {
        Role::Scheduler => Duration::from_secs(2),
        _ => Duration::from_millis(500),
    };
    app.supervise(async {
        while !app.stopping() {
            let processed = match role {
                Role::Compiler => compiler(&app).await?,
                Role::Scheduler => sweep(&app).await?,
                Role::Worker => worker(&app).await?,
            };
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
