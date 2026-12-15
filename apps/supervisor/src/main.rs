#![forbid(unsafe_code)]
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod protocol;
#[cfg(target_os = "linux")]
mod sandbox;
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod supervisor;

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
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

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn main() {
    eprintln!("No supported process containment provider. Start denied.");
    std::process::exit(1);
}
