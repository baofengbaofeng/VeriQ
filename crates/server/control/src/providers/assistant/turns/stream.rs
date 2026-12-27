//! Decode provider frames, keeping opaque continuation data separate from public content.
use super::*;
use std::collections::BTreeMap;
use tools::Invocation;

#[derive(Default)]
pub(super) struct Round {
    pub text: String,
    pub summary: String,
    pub calls: BTreeMap<u64, Invocation>,
    pub input: Option<i64>,
    pub output: Option<i64>,
    pub done: bool,
    pub summary_shown: bool,
    // Returned only to the same provider for this tool continuation, never to a client or storage.
    pub continuation: String,
}

impl Round {
    fn tool(&mut self, index: u64) -> ModelResult<&mut Invocation> {
        if index >= 64 || (!self.calls.contains_key(&index) && self.calls.len() >= 8) {
            return Err("AGENT_TOOL_LIMIT");
        }
        Ok(self.calls.entry(index).or_default())
    }
    fn openai(&mut self, v: &Value, live: bool) -> ModelResult<()> {
        let usage = &v["usage"];
        if !usage.is_null() {
            self.input = usage["prompt_tokens"].as_i64();
            self.output = usage["completion_tokens"].as_i64();
        }
        let choice = &v["choices"][0];
        match choice["finish_reason"].as_str() {
            Some("length") => return Err(rejected("provider", "length", "AI_OUTPUT_TOKEN_LIMIT")),
            Some("content_filter") => {
                return Err(rejected(
                    "provider",
                    "content_filter",
                    "AI_PROVIDER_FILTERED",
                ));
            }
            _ => {}
        }
        let msg = &choice[if live { "delta" } else { "message" }];
        if (!msg["content"].is_null() && !msg["content"].is_string())
            || (!live && !msg.is_object())
            || (!msg.is_null() && !msg.is_object())
            || (!v["choices"].is_null() && !v["choices"].is_array())
        {
            return Err(rejected("provider", "message_shape", "AI_OUTPUT_FORMAT"));
        }
        if !msg["tool_calls"].is_null() && !msg["tool_calls"].is_array() {
            return Err(rejected("tool", "calls_shape", "AI_TOOL_FORMAT"));
        }
        self.text
            .push_str(msg["content"].as_str().unwrap_or_default());
        self.summary
            .push_str(msg["reasoning_summary"].as_str().unwrap_or_default());
        self.continuation
            .push_str(msg["reasoning_content"].as_str().unwrap_or_default());
        if let Some(items) = msg["tool_calls"].as_array() {
            for (i, item) in items.iter().enumerate() {
                let index = item["index"].as_u64().unwrap_or(i as u64);
                let call = self.tool(index)?;
                call.id.push_str(item["id"].as_str().unwrap_or_default());
                call.name
                    .push_str(item["function"]["name"].as_str().unwrap_or_default());
                call.args
                    .push_str(item["function"]["arguments"].as_str().unwrap_or_default());
            }
        }
        Ok(())
    }
    fn block(&mut self, i: u64, b: &Value, live: bool) -> ModelResult<()> {
        match b["type"].as_str() {
            None if !live && b["text"].is_string() => {
                self.text.push_str(b["text"].as_str().unwrap_or_default())
            }
            Some("text" | "text_delta") => self.text.push_str(
                b["text"]
                    .as_str()
                    .ok_or_else(|| rejected("provider", "text_block", "AI_OUTPUT_FORMAT"))?,
            ),
            Some("summary_text" | "summary_text_delta") => self.summary.push_str(
                b["text"]
                    .as_str()
                    .ok_or_else(|| rejected("provider", "summary_block", "AI_OUTPUT_FORMAT"))?,
            ),
            Some("tool_use") => {
                let call = self.tool(i)?;
                call.id = b["id"].as_str().unwrap_or_default().to_owned();
                call.name = b["name"].as_str().unwrap_or_default().to_owned();
                if !live || (!b["input"].is_null() && b["input"] != json!({})) {
                    call.args = b["input"].to_string();
                }
            }
            Some("input_json_delta") => self.tool(i)?.args.push_str(
                b["partial_json"]
                    .as_str()
                    .ok_or_else(|| rejected("tool", "partial_json", "AI_TOOL_FORMAT"))?,
            ),
            _ => {}
        }
        Ok(())
    }
    fn anthropic(&mut self, v: &Value, live: bool) -> ModelResult<()> {
        let msg = if v["type"] == "message_start" {
            &v["message"]
        } else {
            v
        };
        if msg["stop_reason"] == "max_tokens" || msg["delta"]["stop_reason"] == "max_tokens" {
            return Err(rejected("provider", "max_tokens", "AI_OUTPUT_TOKEN_LIMIT"));
        }
        if let Some(n) = msg["usage"]["input_tokens"].as_i64() {
            self.input = Some(n);
        }
        if let Some(n) = msg["usage"]["output_tokens"].as_i64() {
            self.output = Some(n);
        }
        if (!live || !msg["content"].is_null()) && !msg["content"].is_array() {
            return Err(rejected("provider", "content_blocks", "AI_OUTPUT_FORMAT"));
        }
        if let Some(items) = msg["content"].as_array() {
            for (i, item) in items.iter().enumerate() {
                self.block(i as u64, item, live)?;
            }
        }
        let index = v["index"].as_u64().unwrap_or_default();
        match v["type"].as_str() {
            Some("content_block_start") => self.block(index, &v["content_block"], true)?,
            Some("content_block_delta") => self.block(index, &v["delta"], true)?,
            Some("content_block_stop") => {
                if let Some(call) = self.calls.get_mut(&index)
                    && call.args.is_empty()
                {
                    call.args = "{}".into();
                }
            }
            Some("message_stop") => self.done = true,
            _ => {}
        }
        Ok(())
    }
    pub(super) fn parse(&mut self, raw: &str, anthropic: bool, live: bool) -> ModelResult<()> {
        if !anthropic && live && raw.trim() == "[DONE]" {
            self.done = true;
            return Ok(());
        }
        let v: Value = serde_json::from_str(raw)
            .map_err(|_| rejected("provider", "invalid_json", "AI_OUTPUT_FORMAT"))?;
        if !v.is_object() {
            return Err(rejected("provider", "frame_shape", "AI_OUTPUT_FORMAT"));
        }
        if v["type"] == "error" || !v["error"].is_null() {
            return Err(match v["error"]["type"].as_str() {
                Some("overloaded_error" | "api_error") => "AI_PROVIDER_UNAVAILABLE",
                Some("rate_limit_error") => "AI_PROVIDER_RATE_LIMIT",
                Some("authentication_error") => "AI_PROVIDER_AUTH",
                _ => "AI_PROVIDER_REJECTED",
            });
        }
        if anthropic {
            self.anthropic(&v, live)?;
        } else {
            self.openai(&v, live)?;
        }
        if self.text.len() > 96000 {
            return Err(rejected("provider", "text_bytes", "AI_OUTPUT_TOO_LONG"));
        }
        if self.summary.len() > 4 * output::SUMMARY_LIMIT {
            return Err(rejected("provider", "summary_bytes", "AI_SUMMARY_TOO_LONG"));
        }
        Ok(())
    }
}

// Frame bytes before decoding UTF-8. HTTP chunk boundaries need not align with lines or characters.
#[derive(Default)]
pub(super) struct Decoder {
    line: Vec<u8>,
    data: String,
    total: usize,
}
impl Decoder {
    pub fn push(&mut self, bytes: &[u8], live: bool) -> ModelResult<Vec<String>> {
        self.total += bytes.len();
        if self.total > 1048576 {
            return Err(rejected("provider", "response_bytes", "AI_RESPONSE_LIMIT"));
        }
        let mut frames = Vec::new();
        for &b in bytes {
            if !live || b != b'\n' {
                self.line.push(b);
                continue;
            }
            let line = std::str::from_utf8(&self.line)
                .map_err(|_| rejected("provider", "invalid_utf8", "AI_OUTPUT_FORMAT"))?
                .trim_end_matches('\r');
            if line.is_empty() && !self.data.is_empty() {
                frames.push(std::mem::take(&mut self.data));
            } else if let Some(data) = line.strip_prefix("data:") {
                if !self.data.is_empty() {
                    self.data.push('\n');
                }
                self.data.push_str(data.strip_prefix(' ').unwrap_or(data));
            }
            self.line.clear();
        }
        Ok(frames)
    }
    pub fn json(self) -> ModelResult<String> {
        String::from_utf8(self.line)
            .map_err(|_| rejected("provider", "invalid_utf8", "AI_OUTPUT_FORMAT"))
    }
}

const OPEN: &str = "<summary>";
impl Round {
    // Keep the entire header private until its closing tag and the redaction check.
    pub fn public(&self, finished: bool) -> ModelResult<(&str, &str)> {
        let text = self.text.trim_start();
        let (summary, answer) = if let Some(rest) = text.strip_prefix(OPEN) {
            match rest.split_once("</summary>") {
                Some((s, a)) => (s.trim(), a.trim_start()),
                None if !finished => {
                    // Allow a partially received closing tag after a full-length summary.
                    if rest.chars().count() > output::SUMMARY_LIMIT + "</summary>".len() {
                        return Err(rejected(
                            "summary",
                            "character_limit",
                            "AI_SUMMARY_TOO_LONG",
                        ));
                    }
                    return Ok(("", ""));
                }
                None => return Err(rejected("summary", "unclosed_tag", "AI_OUTPUT_TAG")),
            }
        } else if !finished && OPEN.starts_with(text) {
            return Ok(("", ""));
        } else {
            (
                if finished { self.summary.trim() } else { "" },
                self.text.as_str(),
            )
        };
        output::check_text(summary, true)?;
        output::check_text(answer, false)?;
        Ok((summary, answer))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragmented_utf8_crlf_and_private_fields_are_separated() {
        let wire = concat!(
            ": heartbeat\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"private\",\"content\":\"<sum\"}}]}\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"mary>依据</summary>回答\"}}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":8}}\n\n",
            "data: [DONE]\n\n"
        );
        let mut decoder = Decoder::default();
        let mut round = Round::default();
        for byte in wire.as_bytes() {
            for frame in decoder.push(&[*byte], true).unwrap() {
                round.parse(&frame, false, true).unwrap();
                if round.text == "<sum" {
                    assert_eq!(round.public(false).unwrap(), ("", ""));
                }
            }
        }
        assert!(round.done);
        assert_eq!(round.public(true).unwrap(), ("依据", "回答"));
        assert_eq!((round.input, round.output), (Some(12), Some(8)));
        assert_eq!(round.continuation, "private");
    }

    #[test]
    fn never_publish_a_credential_split_across_frames() {
        for value in [
            "Bearer opaque",
            "Bearer token-private",
            "Bearer token.private",
            "Authorization: Bearer ${API_KEY}suffix",
            "Authorization: Bearer {{access_token}}suffix",
            "Basic authentication123",
            "Authorization: Bearer <token>suffix",
            "password=abc",
            "api_key=abc",
            "token=${TOKEN}suffix",
            "authorization: hidden",
            "token=abc",
            "example-key",
            "<think>private",
            "<analysis>hidden",
        ] {
            for i in 1..value.len() {
                let text = format!("前文{}", &value[..i]);
                assert!(matches!(
                    output::safe_prefix(&text, "example-key", false, "stream"),
                    Ok("前文") | Err("AI_OUTPUT_PROTECTED" | "AI_OUTPUT_TAG")
                ));
            }
            assert!(output::safe_prefix(value, "example-key", true, "final").is_err());
        }
        assert_eq!(
            output::safe_prefix("ok!", "example-key", false, "stream"),
            Ok("ok!")
        );
        let pending = Round {
            text: "<summary>unfinished".into(),
            ..Round::default()
        };
        assert_eq!(pending.public(true), Err("AI_OUTPUT_TAG"));
    }

    #[test]
    fn anthropic_blocks_only_expose_public_text_and_bounded_tools() {
        let mut round = Round::default();
        for v in [
            json!({"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"private"}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"ok"}}),
            json!({
                "type": "content_block_start",
                "index": 2,
                "content_block": {
                    "type": "tool_use",
                    "name": "get_run_report_v1",
                    "id": "call",
                    "input": {}
                }
            }),
            json!({"type":"content_block_stop","index":2}),
            json!({"type":"message_delta","usage":{"output_tokens":23}}),
            json!({"type":"message_stop"}),
        ] {
            round.parse(&v.to_string(), true, true).unwrap();
        }
        assert_eq!(round.public(true).unwrap(), ("", "ok"));
        assert!(round.done);
        assert_eq!((round.input, round.output), (Some(10), Some(23)));
        assert_eq!(round.calls[&2].args, "{}");
        assert!(round.tool(u64::MAX).is_err());
    }

    #[test]
    fn provider_stops_and_malformed_frames_have_specific_codes() {
        for (raw, anthropic, code) in [
            (
                r#"{"choices":[{"finish_reason":"content_filter"}]}"#,
                false,
                "AI_PROVIDER_FILTERED",
            ),
            (
                r#"{"type":"message_delta","delta":{"stop_reason":"max_tokens"}}"#,
                true,
                "AI_OUTPUT_TOKEN_LIMIT",
            ),
            (
                r#"{"choices":[{"delta":{"tool_calls":{}}}]}"#,
                false,
                "AI_TOOL_FORMAT",
            ),
            (
                r#"{"type":"content_block_delta","delta":{"type":"input_json_delta"}}"#,
                true,
                "AI_TOOL_FORMAT",
            ),
            (
                r#"{"choices":[{"delta":{"content":42}}]}"#,
                false,
                "AI_OUTPUT_FORMAT",
            ),
            (
                r#"{"type":"content_block_delta","delta":{"type":"text_delta","text":42}}"#,
                true,
                "AI_OUTPUT_FORMAT",
            ),
            ("{", false, "AI_OUTPUT_FORMAT"),
        ] {
            assert_eq!(Round::default().parse(raw, anthropic, true), Err(code));
        }
    }

    #[test]
    fn fallback_json_and_error_frames_do_not_forward_raw_metadata() {
        let mut round = Round::default();
        round
            .parse(
                "{\"choices\":[{\"message\":{\"content\":\"ok\",\"reasoning_content\":\"private\",\
                \"reasoning_summary\":\"public\"}}]}",
                false,
                false,
            )
            .unwrap();
        assert_eq!(round.public(true).unwrap(), ("public", "ok"));
        assert_eq!(
            round.parse(
                r#"{"error":{"type":"rate_limit_error","message":"private"}}"#,
                false,
                true
            ),
            Err("AI_PROVIDER_RATE_LIMIT")
        );
        assert_eq!(
            round.parse(r#"{"choices":[{"finish_reason":"length"}]}"#, false, true),
            Err("AI_OUTPUT_TOKEN_LIMIT")
        );
        let mut fallback = Round::default();
        fallback
            .parse(
                r#"{"content":[{"text":"ok"}],"usage":{"input_tokens":12,"output_tokens":5}}"#,
                true,
                false,
            )
            .unwrap();
        assert_eq!(fallback.public(true).unwrap(), ("", "ok"));
    }
}
