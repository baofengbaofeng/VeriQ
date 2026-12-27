//! Keep these expressions in sync with packages/contracts/src/log-format.ts and the server baseline.
use std::sync::LazyLock;

use regex::{Captures, Regex};

const SECRET: &str = concat!(
    "password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|credentials?|",
    "authorization|cookie|session(?:[_-]?id)?|phone|id[_-]?card|email|dsn|(?:db|database)[_-]?url"
);
const MASK: &str = "***";

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("static redaction regex")
}

fn sensitive(key: &str) -> bool {
    static CAMEL: LazyLock<Regex> = LazyLock::new(|| pattern(r"([a-z0-9])([A-Z])"));
    static SEPARATOR: LazyLock<Regex> = LazyLock::new(|| pattern(r"[\s\u{feff}.-]+"));
    static SIZE: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"(?i)_(?:count|total|length|size|bytes)$"));
    static KEY: LazyLock<Regex> =
        LazyLock::new(|| pattern(&format!(r"(?i)(?:^|_)(?:{SECRET})(?:_|$)")));

    let key = CAMEL.replace_all(key, "${1}_${2}");
    let key = SEPARATOR.replace_all(&key, "_");
    !SIZE.is_match(&key) && KEY.is_match(&key)
}

fn replace(text: &mut String, re: &Regex, replacement: &str) {
    if let std::borrow::Cow::Owned(masked) = re.replace_all(text, replacement) {
        *text = masked;
    }
}

pub(crate) fn redact(key: &str, mut text: String) -> String {
    static STACK: LazyLock<Regex> = LazyLock::new(|| pattern(r"[\r\n]+"));
    static PERSONAL: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r"(?i)(^|[^a-z0-9])(?:[1-9][0-9]{5}(?:18|19|20)[0-9]{9}[0-9X]|(?:\+86[ -]?)?1[3-9][0-9]{9})",
        )
    });
    static DSN: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            "(?i)(?-u:\\b)(?:mysql|mariadb|postgres(?:ql)?|mongodb|redis|mssql)(?:[+-][a-z0-9_-]{1,\
                    32})?://[^\\s\\u{feff}\"'<>]+",
        )
    });
    static URL: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"(?i)(?-u:\b)([a-z][a-z0-9+.-]{0,31}://)[^\s\u{feff}/?#]+@"));
    // The server also accepts ApiKey credentials alongside Basic and Bearer.
    static AUTH: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"(?i)(?-u:\b)(?:Bearer|Basic|ApiKey)[\s\u{feff}]+[a-z0-9._~+/=-]+")
    });
    static ASSIGNMENT: LazyLock<Regex> = LazyLock::new(|| {
        pattern(&concat!(
        r#"(?i)((?-u:\b)[a-z0-9_-]{0,128}?(?:SECRET)["']?[\s\u{feff}]*[:=][\s\u{feff}]*)"#,
        r#"(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|[^\s\u{feff},;&|"'<>]+)"#
    ).replace("SECRET", SECRET))
    });
    static JWT: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"(^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.(?:[A-Za-z0-9_-]*\.){1,3}[A-Za-z0-9_-]*")
    });
    static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"(?i)[a-z0-9.!#$%&'*+/=?^_\x60{|}~-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}")
    });

    if sensitive(key) {
        return MASK.to_owned();
    }
    if key == "_stack" {
        replace(&mut text, &STACK, " ");
    }
    if matches!(key, "_msg" | "_stack" | "errmsg") {
        // Test the trailing boundary without consuming it so adjacent numbers both match.
        text = PERSONAL
            .replace_all(&text, |captures: &Captures| {
                let token = captures.get(0).unwrap();
                if text
                    .as_bytes()
                    .get(token.end())
                    .is_some_and(u8::is_ascii_alphanumeric)
                {
                    token.as_str().to_owned()
                } else {
                    format!("{}{MASK}", &captures[1])
                }
            })
            .into_owned();
    }
    if text.contains("://") {
        replace(&mut text, &DSN, MASK);
    }
    if text.contains('@') {
        replace(&mut text, &URL, "$1");
    }
    replace(&mut text, &AUTH, MASK);
    if text.contains([':', '=']) {
        replace(&mut text, &ASSIGNMENT, "$1***");
    }
    if text.contains("eyJ") {
        replace(&mut text, &JWT, "$1***");
    }
    if text.contains('@') {
        replace(&mut text, &EMAIL, MASK);
    }
    text
}
