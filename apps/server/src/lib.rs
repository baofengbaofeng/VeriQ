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
    loop {
        let processed = match role {
            Role::Compiler => compiler(&app).await?,
            Role::Scheduler => sweep(&app).await?,
            Role::Worker => worker(&app).await?,
        };
        if !processed {
            tokio::time::sleep(Duration::from_millis(if matches!(role, Role::Scheduler) {
                2000
            } else {
                500
            }))
            .await;
        }
    }
}
