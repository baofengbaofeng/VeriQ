use std::{
    env, fmt,
    io::{self, Write},
};

use serde_json::Value;
use time::OffsetDateTime;
use tracing::{
    Event, Subscriber,
    field::{Field, Visit},
    span::{Attributes, Id},
};
use tracing_subscriber::{
    Layer,
    layer::{Context, SubscriberExt},
    registry::LookupSpan,
};

use crate::{
    logging::{LEVELS, level_name},
    render_log,
};

/// Preserve insertion order and repeated fields while moving from tracing values to the shared wire
/// renderer. A map would collapse duplicates or change truncation order.
type Fields = Vec<(&'static str, Value)>;

#[derive(Default, Clone)]
struct Collected(Fields);

impl Visit for Collected {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.0.push((field.name(), value.into()));
    }
    // Debug formatting occurs before field-level masking. Application instrumentation must avoid
    // handing the visitor complete request, credential or exception objects.
    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.record_str(field, &format!("{value:?}"));
    }
    fn record_f64(&mut self, field: &Field, value: f64) {
        self.0.push((field.name(), value.into()));
    }
    fn record_u64(&mut self, field: &Field, value: u64) {
        self.0.push((field.name(), value.into()));
    }
    fn record_i64(&mut self, field: &Field, value: i64) {
        self.0.push((field.name(), value.into()));
    }
    fn record_bool(&mut self, field: &Field, value: bool) {
        self.0.push((field.name(), value.into()));
    }
}

/// Collect context at span creation and render each accepted event once. An injected line writer lets
/// contract tests observe the same projection without replacing process stderr.
struct Diagnostics<W> {
    minimum: usize,
    write: W,
}

fn rank(level: &str) -> usize {
    LEVELS.iter().position(|&name| name == level).unwrap_or(2)
}

impl<S, W> Layer<S> for Diagnostics<W>
where
    S: Subscriber + for<'a> LookupSpan<'a>,
    W: Fn(&str) -> io::Result<()> + Send + Sync + 'static,
{
    // Copy only the correlation fields from designated context spans. A dependency span can carry
    // arbitrary request data that should never be inherited by a child event.
    fn on_new_span(&self, attrs: &Attributes<'_>, id: &Id, ctx: Context<'_, S>) {
        if attrs.metadata().target() == "veriq.context"
            && let Some(span) = ctx.span(id)
        {
            let mut fields = Collected::default();
            attrs.record(&mut fields);
            fields
                .0
                .retain(|(k, _)| matches!(*k, "traceid" | "spanid" | "request_id"));
            span.extensions_mut().insert(fields);
        }
    }

    fn on_event(&self, event: &Event<'_>, ctx: Context<'_, S>) {
        let meta = event.metadata();
        let target = meta.target();
        let runtime = target == "veriq.runtime";
        // Use the closest recorded context as a unit. Combining fields from several ancestors could
        // attach an unrelated request ID to a nested trace.
        let mut fields = ctx
            .event_scope(event)
            .and_then(|mut scope| {
                scope.find_map(|span| span.extensions().get::<Collected>().cloned())
            })
            .unwrap_or_default()
            .0;
        let mut level = level_name(meta.level().as_str());
        let mut tag = String::new();
        if target == "veriq" || runtime {
            let mut values = Collected::default();
            event.record(&mut values);
            // Promote the reserved fields in baseline order. Never allow an event to forge its parent.
            let mut details = Vec::new();
            let mut child = None;
            let mut name = None;
            let mut source = None;
            for (key, value) in values.0 {
                match key {
                    "traceid" | "spanid" | "request_id" => {}
                    "tag" => tag = value.as_str().unwrap_or_default().to_owned(),
                    "level" => level = level_name(value.as_str().unwrap_or_default()),
                    "cspanid" => child = Some(value),
                    "event" => name = Some(value),
                    "source" if runtime => source = Some(value),
                    // The runtime device code is sensitive even when it resembles an ordinary
                    // identifier. Suppress it before it reaches the shared field-name rules.
                    "deviceCode" if runtime => details.push((key, "***".into())),
                    "message" => details.push(("_msg", value)),
                    _ => details.push((key, value)),
                }
            }
            if let Some(source) = source {
                fields.push(("source", source));
            }
            if let Some(child) = child {
                fields.push(("cspanid", child));
            }
            if let Some(name) = name {
                fields.push(("event", name));
            }
            fields.extend(details);
        } else {
            // Third-party messages can contain complete wire payloads. Do not even format their args.
            fields.push(("source", target.into()));
            fields.push(("_msg", "dependency diagnostic".into()));
        }
        // Apply the threshold after reading an explicit application severity. Filtering on the tracing
        // metadata alone could discard an event promoted by the wire-level override.
        if rank(level) < self.minimum {
            return;
        }
        // Project only the basename from either Unix or Windows build paths. The renderer independently
        // checks whether the resulting location fits the wire grammar.
        let location = match (meta.file(), meta.line()) {
            (Some(file), Some(line)) => {
                format!("{}:{line}", file.rsplit(['/', '\\']).next().unwrap_or(""))
            }
            _ => String::new(),
        };
        let line = render_log(level, OffsetDateTime::now_utc(), &location, &tag, &fields);
        // Never log a failed write through this same subscriber.
        let _ = (self.write)(&line);
    }
}

/// Install the stderr sink once at process startup. LOG_LEVEL defaults to NOTICE.
/// Use the veriq or veriq.runtime tracing target for pre-filtered application fields.
/// An existing global subscriber remains in place. Use the configured wire-level names for filtering.
/// The renderer handles severity aliases on individual events separately.
pub fn init() {
    let configured = env::var("LOG_LEVEL").unwrap_or_default();
    let layer = Diagnostics {
        minimum: rank(&configured.trim().to_ascii_uppercase()),
        write: |line: &str| writeln!(io::stderr().lock(), "{line}"),
    };
    let _ = tracing::subscriber::set_global_default(tracing_subscriber::registry().with(layer));
}

#[cfg(test)]
mod tests;
