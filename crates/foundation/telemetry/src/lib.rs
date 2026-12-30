//! VeriQ single-line application diagnostics. Never pass raw requests, exceptions or evidence.
//! Use a fresh context for independent work and derive child spans for outbound calls. The trace
//! identifies related work across processes. A per-request ID belongs to the receiving server and must
//! stay out of the propagated headers.
mod context;
#[cfg(feature = "control-http")]
mod control;
#[cfg(feature = "control-http")]
pub use control::control_request;
// Keep field rendering independent of the tracing subscriber so direct callers and captured events use
// identical limits, severity names and masking rules.
mod logging;
mod redaction;
mod tracing;

pub use context::TraceContext;
pub use logging::render_log;
pub use tracing::init;
