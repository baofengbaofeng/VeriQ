//! Validate only public Agent output. Prompt, tool and proposal redaction remain conservative.
use super::*;

pub(super) const ANSWER_LIMIT: usize = 12_000;
pub(super) const SUMMARY_LIMIT: usize = 6_000;

// Only fixed identifiers reach telemetry. Never log model data, matching substrings or keys.
pub(super) fn rejected(
    stage: &'static str,
    rule: &'static str,
    code: &'static str,
) -> &'static str {
    tracing::warn!(target: "veriq", event = "agent.output_rejected", stage, rule, code);
    code
}

pub(super) fn check_text(text: &str, summary: bool) -> ModelResult<()> {
    let stage = if summary { "summary" } else { "answer" };
    if text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
    {
        return Err(rejected(stage, "control_character", "AI_OUTPUT_CONTROL"));
    }
    if summary && text.chars().count() > SUMMARY_LIMIT {
        return Err(rejected(stage, "character_limit", "AI_SUMMARY_TOO_LONG"));
    }
    if !summary && text.chars().count() > ANSWER_LIMIT {
        return Err(rejected(stage, "character_limit", "AI_OUTPUT_TOO_LONG"));
    }
    Ok(())
}

// A complete placeholder or a technical term must end at a delimiter. Never exempt an
// entire line, Markdown code block, or a token that merely starts like a placeholder.
fn example(marker: &str, tail: &str, finished: bool) -> Option<bool> {
    const BASIC: &[&str] = &[
        "<credentials>",
        "<base64_credentials>",
        "<base64(username:password)>",
        "${credentials}",
    ];
    const BEARER: &[&str] = &[
        "<token>",
        "<access_token>",
        "<api_key>",
        "<your_token>",
        "<your_api_key>",
        "<your_access_token>",
        "${token}",
        "${access_token}",
        "${api_key}",
        "{{token}}",
        "{{access_token}}",
        "{{api_key}}",
        "<令牌>",
        "<访问令牌>",
        "<你的令牌>",
    ];
    let tail = tail.trim_start_matches([' ', '\t']);
    let (tail, terms, placeholders): (&str, &[&str], &[&str]) = match marker {
        "basic " => (
            tail,
            &[
                "auth",
                "authentication",
                "usage",
                "information",
                "example",
                "认证",
                "鉴权",
                "身份验证",
                "身份认证",
            ],
            BASIC,
        ),
        "bearer " => (
            tail,
            &["token", "tokens", "authentication", "认证", "令牌", "鉴权"],
            BEARER,
        ),
        // A header needs a literal placeholder. A standalone term such as
        // "Bearer token" is only valid in descriptive prose.
        "authorization:" => {
            if !finished && ("bearer ".starts_with(tail) || "basic ".starts_with(tail)) {
                return None;
            }
            if let Some(value) = tail.strip_prefix("bearer ") {
                (value.trim_start_matches([' ', '\t']), &[], BEARER)
            } else if let Some(value) = tail.strip_prefix("basic ") {
                (value.trim_start_matches([' ', '\t']), &[], BASIC)
            } else {
                return Some(tail.is_empty());
            }
        }
        "password=" => (tail, &[], &["<password>", "${password}"]),
        "token=" => (tail, &[], &["<token>", "${token}"]),
        "api_key=" | "apikey=" => (tail, &[], &["<api_key>", "${api_key}"]),
        "signature=" => (tail, &[], &["<signature>", "${signature}"]),
        _ => return Some(false),
    };
    if tail.is_empty() {
        return finished.then_some(marker != "authorization:");
    }
    for term in terms.iter().chain(placeholders) {
        if !finished && term.starts_with(tail) {
            return None;
        }
        let Some(rest) = tail.strip_prefix(term) else {
            continue;
        };
        if rest == "." {
            return finished.then_some(true);
        }
        if rest.is_empty()
            || rest
                .strip_prefix('.')
                .is_some_and(|s| s.starts_with(char::is_whitespace))
            || (!terms.is_empty()
                && (rest.starts_with(['*', '|', '（', '(', ':', '？', '！', '；'])
                    || rest.starts_with(|c: char| ('一'..='鿿').contains(&c))))
            || rest.starts_with([
                ' ', '\t', '\r', '\n', '`', '"', '\'', ')', ']', ',', ';', '，', '。', '、', '）',
                '：',
            ])
        {
            return Some(true);
        }
    }
    Some(false)
}

/// Hold partial markers and undecided values across transport frames and tool continuations.
pub(super) fn safe_prefix<'a>(
    text: &'a str,
    key: &str,
    finished: bool,
    stage: &'static str,
) -> ModelResult<&'a str> {
    let lower = text.to_ascii_lowercase();
    let mut end = text.len();
    let private = ["<think", "<reasoning", "<analysis", "<summary", "</summary"];
    for (marker, haystack, is_key) in context::SENSITIVE_MARKERS
        .iter()
        .copied()
        .chain(private)
        .map(|m| (m, lower.as_str(), false))
        .chain([(key, text, true)])
    {
        for (offset, _) in haystack.match_indices(marker) {
            if is_key {
                return Err(rejected(stage, "provider_key", "AI_OUTPUT_PROTECTED"));
            }
            if private.contains(&marker) {
                return Err(rejected(stage, "private_tag", "AI_OUTPUT_TAG"));
            }
            let tail = &haystack[offset + marker.len()..];
            if (marker.ends_with('=')
                || marker == "authorization:"
                || marker == "basic "
                || marker == "bearer ")
                && haystack[..offset].ends_with('`')
                && tail.starts_with('`')
            {
                continue;
            }
            match example(marker, tail, finished) {
                Some(true) => {}
                None => end = end.min(offset),
                Some(false) => {
                    let rule = match marker {
                        "authorization:" => "authorization_header",
                        "basic " => "basic_auth",
                        "bearer " => "bearer_auth",
                        "secretref" | "{{secret" => "secret_reference",
                        "-----begin " => "key_material",
                        _ => "credential_assignment",
                    };
                    return Err(rejected(stage, rule, "AI_OUTPUT_PROTECTED"));
                }
            }
        }
        if !finished {
            let start = haystack
                .len()
                .saturating_sub(marker.len().saturating_sub(1));
            for (i, _) in haystack.char_indices().rev() {
                if i < start {
                    break;
                }
                if marker.starts_with(&haystack[i..]) {
                    end = end.min(i);
                }
            }
        }
    }
    Ok(&text[..end])
}

// Validate structured replies after JSON unescaping as well, before dropping the provider key.
pub(super) async fn prepare(text: &mut String, key: &str) -> ModelResult<Option<Value>> {
    safe_prefix(text, key, true, "final")?;
    let proposal = approval::extract(text, key).await.map_err(|e| match e.1 {
        "AI_OUTPUT_PROTECTED" => rejected("proposal", "redaction", "AI_OUTPUT_PROTECTED"),
        _ => rejected("proposal", "schema", "AI_OUTPUT_FORMAT"),
    })?;
    if let Some((answer, action)) = proposal {
        *text = answer;
        check_answer(text, key)?;
        return Ok(Some(action));
    }
    if text.trim_start().starts_with('{')
        && let Ok(obj) = serde_json::from_str::<Value>(text)
        && obj.get("workspaceForm").is_some()
        && let Some(answer) = obj["reply"].as_str()
    {
        check_answer(answer, key)?;
    }
    Ok(None)
}

fn check_answer(text: &str, key: &str) -> ModelResult<()> {
    if text.trim().is_empty() {
        return Err(rejected("structured_reply", "empty", "AI_OUTPUT_EMPTY"));
    }
    check_text(text, false)?;
    safe_prefix(text, key, true, "structured_reply").map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn examples_survive_every_split_and_settlement() {
        for value in [
            "使用 Basic authentication 或 Bearer token。",
            "Bearer token. Basic auth.",
            "字段 `Basic ` 和 `Bearer `",
            "Authorization: Bearer <token>",
            "Authorization: Basic <credentials>",
            "Authorization: Bearer {{access_token}}",
            "Authorization: Bearer ${API_KEY}",
            "Authorization: Bearer <YOUR_API_KEY>",
            "**Bearer Token**（示例）与 Basic Auth认证",
            "| Basic Auth | Bearer Token |",
            "token=${TOKEN} password=<password> api_key=<api_key>",
            "字段 `token=` 和 `Authorization:`",
        ] {
            let mut shown = "";
            for (i, _) in value.char_indices() {
                let prefix = safe_prefix(&value[..i], "example-key", false, "stream").unwrap();
                assert!(prefix.starts_with(shown));
                shown = prefix;
            }
            let mut answer = value.to_owned();
            assert_eq!(prepare(&mut answer, "example-key").await, Ok(None));
            assert_eq!(answer, value);
        }
    }

    #[tokio::test]
    async fn guarded_values_and_decoded_replies_do_not_reach_history() {
        for value in [
            "Basic authentication, token=abc",
            "Bearer token and Bearer secret",
            "Authorization: Bearer token",
            "password=`abc`",
            "Bearer token example-key",
            r#"{"workspaceForm":"x","reply":"token\u003dabc"}"#,
            r#"{"proposal":{"secret":"abc"},"reply":"test"}"#,
        ] {
            assert_eq!(
                prepare(&mut value.to_owned(), "example-key").await,
                Err("AI_OUTPUT_PROTECTED")
            );
        }
        assert_eq!(
            prepare(&mut r#"{"proposal":null}"#.to_owned(), "example-key").await,
            Err("AI_OUTPUT_FORMAT")
        );
        assert_eq!(
            prepare(
                &mut r#"{"workspaceForm":"x","reply":"\u003cthink>"}"#.to_owned(),
                "example-key"
            )
            .await,
            Err("AI_OUTPUT_TAG")
        );
    }

    #[test]
    fn distinct_character_limits_and_control_errors() {
        assert_eq!(check_text(&"文".repeat(ANSWER_LIMIT), false), Ok(()));
        assert_eq!(
            check_text(&"文".repeat(ANSWER_LIMIT + 1), false),
            Err("AI_OUTPUT_TOO_LONG")
        );
        assert_eq!(check_text(&"文".repeat(SUMMARY_LIMIT), true), Ok(()));
        assert_eq!(
            check_text(&"文".repeat(SUMMARY_LIMIT + 1), true),
            Err("AI_SUMMARY_TOO_LONG")
        );
        assert_eq!(check_text("a\0b", false), Err("AI_OUTPUT_CONTROL"));
        assert_eq!(check_text("\t\r\n", false), Ok(()));
    }
}
