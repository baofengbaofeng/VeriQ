use std::sync::{Arc, Mutex};

use tracing::{Instrument, info};

use super::*;
use crate::TraceContext;

#[tokio::test]
async fn interleaved_futures_restore_the_parent_after_yielding() {
    let lines = Arc::new(Mutex::new(Vec::new()));
    let sink = lines.clone();
    let subscriber = tracing_subscriber::registry().with(Diagnostics {
        minimum: rank("NOTICE"),
        write: move |line: &str| {
            sink.lock().unwrap().push(line.to_owned());
            Ok(())
        },
    });
    let _guard = tracing::subscriber::set_default(subscriber);
    let probe = |id: &'static str| {
        let trace = TraceContext::inbound(None, None, id);
        let span = trace.span();
        async move {
            tokio::task::yield_now().await;
            info!(target: "veriq", event="start", probe=id);
            let child = trace.child();
            async {
                tokio::task::yield_now().await;
                info!(target: "veriq", event="child", probe=id);
            }
            .instrument(child.span())
            .await;
            info!(target: "veriq", event="finish", probe=id);
            (trace, child)
        }
        .instrument(span)
    };
    let (a, b) = tokio::join!(probe("a"), probe("b"));
    info!(target: "veriq", event="done");
    let records = lines.lock().unwrap();
    assert_eq!(records.len(), 7);
    for (id, (trace, child)) in [("a", a), ("b", b)] {
        for (name, context) in [("start", &trace), ("child", &child), ("finish", &trace)] {
            let suffix = format!(
                "||traceid={}||spanid={}||request_id={id}||event={name}||probe={id}",
                trace.trace_id(),
                context.span_id()
            );
            assert!(
                records.iter().any(|line| line.ends_with(&suffix)),
                "{records:?}"
            );
        }
    }
    assert!(records[6].ends_with(" _undef||event=done"));
}

#[test]
fn extended_levels_and_broken_sink_do_not_recurse() {
    let lines = Arc::new(Mutex::new(Vec::new()));
    let sink = lines.clone();
    let subscriber = tracing_subscriber::registry().with(Diagnostics {
        minimum: rank("STRACE"),
        write: move |line: &str| {
            sink.lock().unwrap().push(line.to_owned());
            Err(io::ErrorKind::BrokenPipe.into())
        },
    });
    tracing::subscriber::with_default(subscriber, || {
        info!(target: "veriq", event="skip");
        info!(target: "veriq", level="STRACE", event="probe");
        tracing::error!(target: "veriq", level="FATAL", event="failed");
    });
    let records = lines.lock().unwrap();
    assert_eq!(records.len(), 2);
    assert!(records[0].starts_with("[STRACE]"));
    assert!(records[1].starts_with("[FATAL]"));
}
