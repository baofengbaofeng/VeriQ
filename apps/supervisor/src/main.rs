#![forbid(unsafe_code)]
#[cfg(target_os = "linux")]
mod protocol;
#[cfg(target_os = "linux")]
mod supervisor;

#[cfg(target_os = "linux")]
fn main() -> std::process::ExitCode {
    veriq_telemetry::init();
    match supervisor::run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!(target:"veriq.runtime", source="supervisor",event="task.unconfirmed", reason=%error);
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("No supported process containment provider. Start denied.");
    std::process::exit(1);
}
