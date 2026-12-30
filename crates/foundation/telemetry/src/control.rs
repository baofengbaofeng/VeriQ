//! Runtime and desktop outbound diagnostics. Never format a URL, request, body or transport error.
use crate::TraceContext;
use reqwest::{RequestBuilder, Response};
use std::time::Instant;

/// Track one built request from dispatch to response headers or cancellation. The parent identifies the
/// local operation and the child provides the span sent to the remote service.
struct Pending<'a> {
    parent: &'a TraceContext,
    child: TraceContext,
    operation: &'static str,
    method: String,
    start: Instant,
    finished: bool,
}

impl Pending<'_> {
    /// Emit exactly one terminal diagnostic in the parent span. A non-success status is a completed HTTP
    /// exchange and keeps its numeric status, while a failed transport has only a stable failure
    /// category.
    fn finish(&mut self, result: Result<u16, &'static str>) {
        self.finished = true;
        let cspanid = self.child.span_id();
        let uri = self.operation;
        let method = self.method.as_str();
        let proc_time = self.start.elapsed().as_secs_f64();
        self.parent.span().in_scope(|| match result {
            Ok(200..=299) => tracing::info!(target:"veriq.runtime", tag="_com_http_success",
                cspanid, uri, method, proc_time),
            Ok(errno) => tracing::error!(target:"veriq.runtime", tag="_com_http_failure",
                cspanid, uri, method, proc_time, errno, errmsg="Control endpoint returned an error status"),
            Err(errno) => tracing::error!(target:"veriq.runtime", tag="_com_http_failure",
                cspanid, uri, method, proc_time, errno, errmsg="Control request failed before response"),
        });
    }
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        // An in-flight future may be dropped by a timeout or a competing shutdown branch. Report that
        // cancellation even when execution never resumes after the await.
        if !self.finished {
            self.finish(Err("REQUEST_ABORTED"));
        }
    }
}

/// Match diagnosticFetch in the original Runtime, including cancellation when the caller
/// drops a future. The operation must be a static label, never a resource identifier.
/// Replace any existing propagation headers on a successfully built request. Return the original
/// response or transport error to the caller. A non-2xx diagnostic does not convert a response into a
/// Rust error, and timing ends before the caller reads the body.
pub async fn control_request(
    parent: &TraceContext,
    operation: &'static str,
    request: RequestBuilder,
) -> reqwest::Result<Response> {
    let (client, request) = request.build_split();
    // A builder error precedes dispatch. Create the cancellation guard only after this step so a
    // malformed local request cannot be misreported as an aborted network operation.
    let mut request = request?;
    let mut pending = Pending {
        parent,
        child: parent.child(),
        operation,
        method: request.method().as_str().to_owned(),
        start: Instant::now(),
        finished: false,
    };
    for (name, value) in pending.child.headers() {
        // Both IDs are generated or validated hexadecimal strings.
        request
            .headers_mut()
            .insert(name, value.parse().expect("hex trace ID"));
    }
    let response = client.execute(request).await;
    // Classify by status or a stable transport category. The request URL can appear in the underlying
    // error, so avoid rendering it even on timeout.
    pending.finish(match &response {
        Ok(res) => Ok(res.status().as_u16()),
        Err(error) if error.is_timeout() => Err("REQUEST_ABORTED"),
        Err(_) => Err("NETWORK_ERROR"),
    });
    response
}
