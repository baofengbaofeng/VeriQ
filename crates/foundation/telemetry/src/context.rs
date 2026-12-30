use tracing::Span;
use uuid::Uuid;

/// Immutable context for an inbound request or an independent background job.
#[derive(Clone, Debug)]
pub struct TraceContext {
    trace_id: String,
    span_id: String,
    request_id: Option<String>,
}

/// Accept exactly the requested number of hexadecimal characters and normalize case. Substitute a fresh
/// identifier for missing, malformed or all-zero input so unrelated requests cannot collapse into a
/// shared empty trace.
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
    /// Start a trace for independent work such as a scheduled job. No inbound request is implied, so the
    /// diagnostic span carries no server request identifier.
    pub fn new() -> Self {
        Self {
            trace_id: identifier(None, 32),
            span_id: identifier(None, 16),
            request_id: None,
        }
    }

    /// Validate x-trace-id and x-cspanid independently. Only accept server-issued request IDs.
    /// The caller supplies a trusted local request ID. This constructor only normalizes the two optional
    /// propagation fields and never uses either of them as a request ID.
    /// An invalid child span does not discard a valid trace supplied by the upstream service.
    /// ```
    /// use veriq_telemetry::TraceContext;
    /// let trace = "ABCDEF0123456789ABCDEF0123456789";
    /// let incoming = TraceContext::inbound(Some(trace), Some("0000000000000000"), "local-request");
    /// assert_eq!(incoming.trace_id(), "abcdef0123456789abcdef0123456789");
    /// assert_ne!(incoming.span_id(), "0000000000000000");
    /// let call = incoming.child();
    /// assert_eq!(call.headers(), [
    ///     ("x-trace-id", incoming.trace_id()),
    ///     ("x-cspanid", call.span_id()),
    /// ]);
    /// ```
    pub fn inbound(trace: Option<&str>, span: Option<&str>, request_id: impl Into<String>) -> Self {
        Self {
            trace_id: identifier(trace, 32),
            span_id: identifier(span, 16),
            request_id: Some(request_id.into()),
        }
    }

    /// Represent one outbound call within the same trace. Derive a child for each call, including
    /// retries, to keep concurrent operations distinguishable under the same parent.
    pub fn child(&self) -> Self {
        Self {
            span_id: identifier(None, 16),
            ..self.clone()
        }
    }

    /// Return the cross-process correlation value for this trace. It can originate with a remote caller
    /// and must never serve as proof of identity or an authorization grant.
    pub fn trace_id(&self) -> &str {
        &self.trace_id
    }

    /// Return the identifier of this operation within the trace. On the caller side a child identifier
    /// can be logged alongside the parent to correlate an outbound request with its receiver.
    pub fn span_id(&self) -> &str {
        &self.span_id
    }

    /// Propagate only the trace and current span. Use the child context for a downstream request so the
    /// receiver can log the same span without inheriting the local request identifier.
    pub fn headers(&self) -> [(&'static str, &str); 2] {
        [
            ("x-trace-id", self.trace_id()),
            ("x-cspanid", self.span_id()),
        ]
    }

    /// Attach with `tracing::Instrument` for async code. Never hold an enter guard across await.
    /// The diagnostics layer collects the correlation fields when this span is created. Instrument the
    /// future itself so each poll restores the proper context when tasks share a thread.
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
