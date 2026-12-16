use std::{fmt::Write, sync::LazyLock};

use regex::Regex;
use serde_json::Value;
use time::OffsetDateTime;

use crate::redaction::redact;

const MAX_BYTES: usize = 4096;
const ELLIPSIS: &str = "…";
const LIMIT: usize = MAX_BYTES - ELLIPSIS.len();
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
pub(crate) const LEVELS: [&str; 7] = [
    "DEBUG", "TRACE", "NOTICE", "STRACE", "WARNING", "ERROR", "FATAL",
];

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
    let timestamp = timestamp
        .checked_to_offset(time::UtcOffset::UTC)
        .filter(|t| (1..=9999).contains(&t.year()))
        .unwrap_or_else(OffsetDateTime::now_utc);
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
        let start = line.len();
        line.push_str("||");
        if !append(&mut line, key) || line.len() >= LIMIT {
            line.truncate(start);
            break;
        }
        line.push('=');
        let value = match raw {
            Value::String(s) => s.clone(),
            Value::Number(n) if n.is_f64() => ryu_js::Buffer::new()
                .format_finite(n.as_f64().unwrap())
                .to_owned(),
            _ => raw.to_string(),
        };
        if !append(&mut line, &redact(key, value)) {
            line.push_str(ELLIPSIS);
            return line;
        }
    }
    if line.len() == prefix_len {
        line.push_str("||");
    }
    line
}
