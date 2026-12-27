//! Bounded process-local series. Never attach account, request or workspace labels.
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::Duration;

static CLAIMS: AtomicU64 = AtomicU64::new(0);
static GRANTED_US: AtomicU64 = AtomicU64::new(0);
static EMPTY: AtomicU64 = AtomicU64::new(0);
static STREAMS: AtomicU64 = AtomicU64::new(0);
static INTERRUPTED: AtomicU64 = AtomicU64::new(0);

pub(super) fn claim(status: u16, elapsed: Duration) {
    match status {
        200 => {
            GRANTED_US.fetch_add(elapsed.as_micros() as u64, Relaxed);
            CLAIMS.fetch_add(1, Relaxed);
        }
        204 => {
            EMPTY.fetch_add(1, Relaxed);
        }
        _ => {}
    }
}

/// Held by the body, not the request handler. Finishing on the server (including
/// revocation) is distinct from a consumer dropping the stream prematurely.
pub(super) struct Stream {
    finished: bool,
}

impl Stream {
    pub(super) fn open() -> Self {
        STREAMS.fetch_add(1, Relaxed);
        Self { finished: false }
    }

    pub(super) fn finish(mut self) {
        self.finished = true;
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        STREAMS.fetch_sub(1, Relaxed);
        if !self.finished {
            INTERRUPTED.fetch_add(1, Relaxed);
        }
    }
}

pub(super) fn metrics() -> String {
    format!(
        "veriq_claim_seconds_count {}\nveriq_claim_seconds_sum {:.6}\nveriq_claim_empty_total \
                {}\nveriq_sse_active {}\nveriq_sse_disconnects_total {}\n",
        CLAIMS.load(Relaxed),
        GRANTED_US.load(Relaxed) as f64 / 1_000_000.0,
        EMPTY.load(Relaxed),
        STREAMS.load(Relaxed),
        INTERRUPTED.load(Relaxed)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn empty_polls_and_revoked_streams_do_not_inflate_grant_or_disconnect_metrics() {
        claim(200, Duration::from_millis(25));
        claim(204, Duration::from_secs(30));
        claim(403, Duration::from_secs(1));
        let interrupted = Stream::open();
        Stream::open().finish();
        assert_eq!(STREAMS.load(Relaxed), 1);
        drop(interrupted);
        assert_eq!(
            metrics(),
            "veriq_claim_seconds_count 1\nveriq_claim_seconds_sum 0.025000\nveriq_claim_empty_total \
                    1\nveriq_sse_active 0\nveriq_sse_disconnects_total 1\n"
        );
    }
}
