//! Entry point for one device profile. The runtime library owns profile locking, registration, recovery
//! and the intake loop. A desktop client controls that service over IPC rather than creating a second
//! owner when its renderer restarts.
//! Both online registration and signed offline execution reach this entry point. Mode selection belongs
//! to the runtime after it has acquired the profile lock. Keeping that decision there prevents two
//! invocations from using the same journal concurrently.
//! A successful process exit describes the agent lifecycle. Inspect the per-attempt evidence and server
//! receipts for the outcome of a test run. A service may exit cleanly with quarantined work still
//! awaiting a verified stop.
#[cfg(not(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(windows, target_arch = "x86_64"),
    all(
        target_os = "macos",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
)))]
// Unsupported targets still produce an executable with an explicit failure. Stop before opening the
// profile or reading any credentials because the platform cannot supply the required process and IPC
// guarantees.
fn main() -> std::process::ExitCode {
    // Keep this path independent of the platform runtime and its logger. Even an installation without a
    // supported credential provider must be able to report why it refused startup.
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
// Keep the supported platform pairs aligned with the native providers. A supported operating system
// does not imply that every architecture on that system has a usable supervisor.
#[tokio::main]
async fn main() -> std::process::ExitCode {
    veriq_telemetry::init();
    // Initialize telemetry before registration so a profile or journal failure remains diagnosable even
    // if the process never obtains a runtime identity. Error text reaches the service log here. Lower
    // layers must exclude bearer tokens, raw assignments and credential contents.
    if let Err(error) = veriq_runtime_agent::run().await {
        tracing::error!(target:"veriq.runtime",source="agent",event="agent.failed",errmsg=%error);
        return std::process::ExitCode::FAILURE;
    }
    // Return success only after the runtime has finished its shutdown path. A process manager can then
    // distinguish an orderly stop from a failure to acquire the profile or reconcile its journal.
    std::process::ExitCode::SUCCESS
}
