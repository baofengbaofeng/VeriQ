//! VeriQ single-line application diagnostics. Never pass raw requests, exceptions or evidence.
mod context;
#[cfg(feature = "control-http")]
mod control;
#[cfg(feature = "control-http")]
pub use control::control_request;
mod logging;
mod redaction;
mod tracing;

pub use context::TraceContext;
pub use logging::render_log;
pub use tracing::init;
