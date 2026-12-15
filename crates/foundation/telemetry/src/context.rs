use tracing::Span;
use uuid::Uuid;

/// Immutable context for an inbound request or an independent background job.
#[derive(Clone, Debug)]
pub struct TraceContext {
    trace_id: String,
    span_id: String,
    request_id: Option<String>,
}

fn identifier(input: Option<&str>, width: usize) -> String {
    if let Some(value) = input.filter(|s| {
        s.len() == width && s.bytes().all(|b| b.is_ascii_hexdigit()) && s.contains(|c| c != '0')
    }) {
        return value.to_ascii_lowercase();
    }
    // Both widths include UUID v4's non-zero version nibble.
    Uuid::new_v4().simple().to_string()[..width].to_owned()
}

impl Default for TraceContext {
    fn default() -> Self {
        Self::new()
    }
}

impl TraceContext {
    pub fn new() -> Self {
        Self {
            trace_id: identifier(None, 32),
            span_id: identifier(None, 16),
            request_id: None,
        }
    }

    /// Validate x-trace-id and x-cspanid independently. Only accept server-issued request IDs.
    pub fn inbound(trace: Option<&str>, span: Option<&str>, request_id: impl Into<String>) -> Self {
        Self {
            trace_id: identifier(trace, 32),
            span_id: identifier(span, 16),
            request_id: Some(request_id.into()),
        }
    }

    pub fn child(&self) -> Self {
        Self {
            span_id: identifier(None, 16),
            ..self.clone()
        }
    }

    pub fn trace_id(&self) -> &str {
        &self.trace_id
    }

    pub fn span_id(&self) -> &str {
        &self.span_id
    }

    pub fn headers(&self) -> [(&'static str, &str); 2] {
        [
            ("x-trace-id", self.trace_id()),
            ("x-cspanid", self.span_id()),
        ]
    }

    /// Attach with `tracing::Instrument` for async code. Never hold an enter guard across await.
    pub fn span(&self) -> Span {
        tracing::info_span!(
            target: "veriq.context",
            "diagnostic",
            traceid = self.trace_id(),
            spanid = self.span_id(),
            request_id = self.request_id.as_deref(),
        )
    }
}
