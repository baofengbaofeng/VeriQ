//! Runtime and desktop outbound diagnostics. Never format a URL, request, body or transport error.
use crate::TraceContext;
use reqwest::{RequestBuilder, Response};
use std::time::Instant;

struct Pending<'a> {
    parent: &'a TraceContext,
    child: TraceContext,
    operation: &'static str,
    method: String,
    start: Instant,
    finished: bool,
}

impl Pending<'_> {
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
        if !self.finished {
            self.finish(Err("REQUEST_ABORTED"));
        }
    }
}

/// Match diagnosticFetch in the original Runtime, including cancellation when the caller
/// drops a future. The operation must be a static label, never a resource identifier.
pub async fn control_request(
    parent: &TraceContext,
    operation: &'static str,
    request: RequestBuilder,
) -> reqwest::Result<Response> {
    let (client, request) = request.build_split();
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
    pending.finish(match &response {
        Ok(res) => Ok(res.status().as_u16()),
        Err(error) if error.is_timeout() => Err("REQUEST_ABORTED"),
        Err(_) => Err("NETWORK_ERROR"),
    });
    response
}
