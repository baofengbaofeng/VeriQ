//! Run exactly one supervised attempt or an explicit Linux isolation probe. A successful process exit
//! can carry a failed test outcome. The Agent needs the terminal message and its proof to decide whether
//! the attempt can be closed.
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
        // The normal terminal path can itself fail while storing or publishing proof. Do not construct
        // a second success or cancellation message from this outer error handler.
        Err(error) => {
            tracing::error!(target:"veriq.runtime", source="supervisor",event="task.unconfirmed", reason=%error);
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
// Fail before consuming an attempt when there is no implementation capable of containing and draining
// the Worker on this platform.
fn main() {
    eprintln!("No supported process containment provider. Start denied.");
    std::process::exit(1);
}
