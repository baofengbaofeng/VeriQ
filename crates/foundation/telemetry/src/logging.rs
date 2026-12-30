use std::{fmt::Write, sync::LazyLock};

use regex::Regex;
use serde_json::Value;
use time::OffsetDateTime;

use crate::redaction::redact;

/// Limit the complete encoded record before its terminating newline. The budget counts UTF-8 bytes after
/// escaping and includes the header, delimiters and any truncation marker.
const MAX_BYTES: usize = 4096;
const ELLIPSIS: &str = "…";
/// Reserve space for one complete ellipsis even when the final value ends in a multibyte character or an
/// escaped control code.
const LIMIT: usize = MAX_BYTES - ELLIPSIS.len();
/// Only protocol tags can appear in the unescaped header. Unknown values fall back to a fixed label so
/// arbitrary event text stays outside the header grammar.
const TAGS: &[&str] = &[
    "_com_request_in",
    "_com_request_out",
    "_com_http_success",
    "_com_http_failure",
    "_com_mysql_success",
    "_com_mysql_failure",
    "_com_smtp_success",
    "_com_smtp_failure",
];
/// Wire severity order also determines the subscriber threshold. Keep NOTICE at the fallback rank when
/// changing this list.
pub(crate) const LEVELS: [&str; 7] = [
    "DEBUG", "TRACE", "NOTICE", "STRACE", "WARNING", "ERROR", "FATAL",
];

/// Normalize application severity aliases to the shared wire vocabulary. A tracing level without a
/// direct mapping, including INFO, uses NOTICE.
pub(crate) fn level_name(level: &str) -> &'static str {
    match level.to_ascii_uppercase().as_str() {
        "WARN" => "WARNING",
        "CRITICAL" => "FATAL",
        other => LEVELS
            .into_iter()
            .find(|name| *name == other)
            .unwrap_or("NOTICE"),
    }
}

// Stop only between complete code points or escapes. A failed key is rolled back as a unit.
fn append(line: &mut String, text: &str) -> bool {
    for c in text.chars() {
        // Record the byte position before expanding this character. A rollback must remove the entire
        // escape sequence to avoid changing how the next delimiter is interpreted.
        let before = line.len();
        match c {
            '\\' => line.push_str("\\\\"),
            '|' => line.push_str("\\|"),
            '=' => line.push_str("\\="),
            '\r' => line.push_str("\\r"),
            '\n' => line.push_str("\\n"),
            '\t' => line.push_str("\\t"),
            '\0'..='\x1f' | '\x7f' | '\u{85}' | '\u{2028}' | '\u{2029}' => {
                write!(line, "\\u{:04x}", c as u32).unwrap();
            }
            _ => line.push(c),
        }
        if line.len() > LIMIT {
            line.truncate(before);
            return false;
        }
    }
    true
}

/// Render a diagnostic without its final newline. Supply fields in their original insertion order.
/// Use a basename and line number for the location and a protocol tag for the header. Only scalar fields
/// are emitted. Keys are visible even when their values are masked, so use fixed field names and choose
/// safe values before calling this function.
/// Mask sensitive fields before escaping the visible values. Nested objects are omitted entirely.
/// ```
/// use serde_json::json;
/// use time::OffsetDateTime;
/// use veriq_telemetry::render_log;
/// let line = render_log("warn", OffsetDateTime::UNIX_EPOCH, "sync.rs:8", "_com_http_failure", &[
///     ("status", json!("a|b=c")),
///     ("apiKey", json!("example-value")),
///     ("detail", json!({"ignored": true})),
/// ]);
/// assert!(line.starts_with("[WARNING][1970-01-01T00:00:00.000+0000]"));
/// assert!(line.ends_with(r"||status=a\|b\=c||apiKey=***"));
/// assert!(!line.contains("example-value"));
/// ```
pub fn render_log(
    level: &str,
    timestamp: OffsetDateTime,
    location: &str,
    tag: &str,
    fields: &[(&str, Value)],
) -> String {
    static LOCATION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[^\s\u{feff}\[\]:/\\\x00-\x1f\x7f]{1,255}:[0-9]{1,10}$").unwrap()
    });
    // The wire format has a four-digit year and always reports UTC. An offset conversion at the
    // calendar boundary can leave that range, in which case use the current UTC time.
    let timestamp = timestamp
        .checked_to_offset(time::UtcOffset::UTC)
        .filter(|t| (1..=9999).contains(&t.year()))
        .unwrap_or_else(OffsetDateTime::now_utc);
    // Reject malformed locations in full. Truncating a path into the header could expose a workstation
    // directory or introduce a second bracketed field.
    let location = if LOCATION.is_match(location) {
        location
    } else {
        ""
    };
    let tag = if TAGS.contains(&tag) { tag } else { "_undef" };
    let mut line = format!(
        "[{}][{}][{location}] {tag}",
        level_name(level),
        timestamp
            .format(time::macros::format_description!(
                "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]+0000"
            ))
            .expect("LOG timestamp")
    );
    let prefix_len = line.len();
    for &(key, ref raw) in fields {
        if key.is_empty() || matches!(raw, Value::Null | Value::Array(_) | Value::Object(_)) {
            continue;
        }
        // Commit a key only when there is room for its separator as well. A failed key must leave
        // neither an orphaned delimiter nor a partial field name.
        let start = line.len();
        line.push_str("||");
        if !append(&mut line, key) || line.len() >= LIMIT {
            line.truncate(start);
            break;
        }
        line.push('=');
        let value = match raw {
            Value::String(s) => s.clone(),
            // Match the JavaScript renderer for floating-point values. Preserve integral JSON numbers
            // through their own serializer to avoid rounding large counters through a double.
            Value::Number(n) if n.is_f64() => ryu_js::Buffer::new()
                .format_finite(n.as_f64().unwrap())
                .to_owned(),
            _ => raw.to_string(),
        };
        // Mask the complete value before applying the output budget. A truncated secret could lose the
        // suffix required for a redaction pattern to recognize it.
        if !append(&mut line, &redact(key, value)) {
            line.push_str(ELLIPSIS);
            return line;
        }
    }
    // Keep the header terminator even when every supplied value was skipped. Readers can use the same
    // boundary for records with and without scalar fields.
    if line.len() == prefix_len {
        line.push_str("||");
    }
    line
}
