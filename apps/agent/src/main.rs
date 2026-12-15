#[cfg(not(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(windows, target_arch = "x86_64"),
    all(
        target_os = "macos",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
)))]
fn main() -> std::process::ExitCode {
    eprintln!("Agent requires supported process, credential and IPC providers. Start denied.");
    std::process::ExitCode::FAILURE
}

#[cfg(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(windows, target_arch = "x86_64"),
    all(
        target_os = "macos",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
#[tokio::main]
async fn main() -> std::process::ExitCode {
    veriq_telemetry::init();
    if let Err(error) = veriq_runtime_agent::run().await {
        tracing::error!(target:"veriq.runtime",source="agent",event="agent.failed",errmsg=%error);
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}
