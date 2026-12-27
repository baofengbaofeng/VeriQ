//! Installation-owned OpenAI-compatible streaming endpoints. No user URLs, tools or redirects.
use super::*;
use reqwest::{Client, Url, redirect::Policy};
use std::{collections::BTreeMap, time::Duration};

const MODEL: IntelligenceError = error(502, "MODEL_UNAVAILABLE");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Provider {
    pub model: String,
    pub endpoint: String,
    #[serde(default)]
    token: String,
}

pub(super) fn providers() -> Result<BTreeMap<String, Provider>> {
    let raw = std::env::var("VERIQ_AI_PROVIDERS").unwrap_or_else(|_| "{}".to_owned());
    parse_providers(&raw)
}
pub(super) fn parse_providers(raw: &str) -> Result<BTreeMap<String, Provider>> {
    let providers: BTreeMap<String, Provider> = serde_json::from_str(raw).map_err(|_| MODEL)?;
    for (name, p) in &providers {
        check(
            !name.is_empty()
                && name.len() <= 64
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'),
            MODEL,
        )?;
        text(&p.model, 120)?;
        let url = Url::parse(&p.endpoint).map_err(|_| MODEL)?;
        check(
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && url.host().is_some(),
            MODEL,
        )?;
    }
    Ok(providers)
}

pub(super) struct Call {
    // Acquired before a new reservation, never while waiting for a SQL connection.
    pub _permit: tokio::sync::SemaphorePermit<'static>,
    pub turn: i64,
    pub provider: Provider,
    pub messages: Vec<Value>,
    pub limit: i32,
}

#[derive(Default)]
struct Output {
    cursor: i32,
    usage: Option<i64>,
    finish: Option<&'static str>,
    bytes: usize,
}

/// Only a blank line commits an SSE event. A TCP close or an unfinished line never does.
#[derive(Default)]
struct Events {
    line: Vec<u8>,
    data: String,
    previous_cr: bool,
    started: bool,
}

impl Events {
    fn push(&mut self, byte: u8) -> Result<Option<String>> {
        const LIMIT: usize = 128 * 1024;
        let paired = self.previous_cr && byte == b'\n';
        self.previous_cr = byte == b'\r';
        if paired {
            return Ok(None);
        }
        if !matches!(byte, b'\r' | b'\n') {
            check(self.line.len() < LIMIT, MODEL)?;
            self.line.push(byte);
            return Ok(None);
        }
        let mut line = std::str::from_utf8(&self.line).map_err(|_| MODEL)?;
        if !self.started {
            line = line.strip_prefix('\u{feff}').unwrap_or(line);
            self.started = true;
        }
        let mut complete = None;
        if line.is_empty() {
            if self.data.pop().is_some() {
                complete = Some(std::mem::take(&mut self.data));
            }
        } else {
            let (key, value) = line.split_once(':').unwrap_or((line, ""));
            if key == "data" {
                let field = value.strip_prefix(' ').unwrap_or(value);
                check(self.data.len() + field.len() < LIMIT, MODEL)?;
                self.data.push_str(field);
                self.data.push('\n');
            }
        }
        self.line.clear();
        Ok(complete)
    }
}

impl Call {
    pub async fn execute(self, pool: &MySqlPool, a: Actor, token: &[u8]) -> Result<()> {
        let mut output = Output::default();
        let state = match self.authorized(pool, a, token).await {
            Ok(()) => match self.stream(pool, a, &mut output).await {
                Ok(()) => output.finish.unwrap_or("INCOMPLETE"),
                Err(_) if output.cursor > 0 => "INCOMPLETE",
                Err(_) => "FAILED",
            },
            Err(_) => {
                output.usage = Some(0);
                "FAILED"
            }
        };
        let mut tx = pool.begin().await?;
        query("SELECT id FROM veriq_ai_budgets WHERE workspace_id=? FOR UPDATE")
            .bind(a.w)
            .fetch_one(&mut *tx)
            .await?;
        let state = if veriq_settings::lock_current(&mut tx).await {
            state
        } else {
            "FAILED"
        };
        turns::settle(&mut tx, a.w, self.turn, state, output.usage).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn authorized(&self, pool: &MySqlPool, a: Actor, token: &[u8]) -> Result<()> {
        let mut tx = pool.begin().await?;
        check(
            authorize(&mut tx, token, a.w, a.user).await?.revision == a.revision,
            FORBIDDEN,
        )?;
        query("SELECT id FROM veriq_turns WHERE id=? AND state='RUNNING' AND deadline>UTC_TIMESTAMP(6) FOR SHARE")
            .bind(self.turn).fetch_one(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn stream(&self, pool: &MySqlPool, a: Actor, out: &mut Output) -> Result<()> {
        // Credentials belong to the request. No default headers or cookie jar.
        static CLIENT: tokio::sync::OnceCell<Client> = tokio::sync::OnceCell::const_new();
        let client = CLIENT
            .get_or_try_init(|| async {
                Client::builder()
                    .pool_idle_timeout(Duration::from_secs(60))
                    .pool_max_idle_per_host(4)
                    .retry(reqwest::retry::never())
                    .redirect(Policy::none())
                    .no_proxy()
                    .timeout(Duration::from_secs(120))
                    .connect_timeout(Duration::from_secs(10))
                    .build()
            })
            .await
            .map_err(|_| MODEL)?;
        check(veriq_settings::current().await, MODEL)?;
        let mut request=client.post(&self.provider.endpoint).json(&json!({
            "model":self.provider.model,"messages":self.messages,"max_tokens":self.limit,"stream":true,
            "stream_options":{"include_usage":true}
        }));
        if !self.provider.token.is_empty() {
            request = request.bearer_auth(&self.provider.token);
        }
        let mut response = request.send().await.map_err(|_| MODEL)?;
        check(response.status().is_success(), MODEL)?;
        let mut events = Events::default();
        let mut received = 0;
        while let Some(chunk) = response.chunk().await.map_err(|_| MODEL)? {
            received += chunk.len();
            check(received <= 8 * 1024 * 1024, MODEL)?;
            for byte in chunk {
                if let Some(event_data) = events.push(byte)? {
                    let data = event_data.trim();
                    if data.is_empty() {
                        continue;
                    }
                    if data == "[DONE]" {
                        return Ok(());
                    }
                    let event: Value = serde_json::from_str(data).map_err(|_| MODEL)?;
                    if let Some(actual) =
                        event["usage"]["total_tokens"].as_i64().filter(|u| *u >= 0)
                    {
                        out.usage = Some(actual);
                    }
                    let choice = &event["choices"][0];
                    if let Some(delta) = choice["delta"]["content"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                    {
                        out.bytes += delta.len();
                        out.cursor += 1;
                        check(
                            out.bytes <= 1024 * 1024 && delta.len() < 65536 && out.cursor <= 32768,
                            MODEL,
                        )?;
                        let saved=query("INSERT INTO veriq_turn_events(workspace_id,turn_id,ordinal,content,\
                                created_by,updated_by)
                            SELECT workspace_id,id,?,?,?,? FROM veriq_turns WHERE id=? AND state='RUNNING' AND \
                                deadline>UTC_TIMESTAMP(6)")
                            .bind(out
                                .cursor)
                            .bind(delta)
                            .bind(a
                                .user)
                            .bind(a
                                .user)
                            .bind(self
                                .turn)
                            .execute(pool).await?;
                        check(saved.rows_affected() == 1, STALE)?;
                    }
                    if let Some(reason) = choice["finish_reason"].as_str() {
                        out.finish = Some(if reason == "stop" && out.cursor > 0 {
                            "COMPLETED"
                        } else {
                            "INCOMPLETE"
                        });
                    }
                }
            }
        }
        Err(MODEL)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatches_only_complete_events_across_utf8_and_crlf_boundaries() {
        let mut stream = Events::default();
        let wire = "\u{feff}: ping\r\nevent: message\r\ndata: {\r\ndata:  \
                \"key\":\"测试\"}\r\n\r\ndata:last\r\rdata: unfinished\n";
        let received: Vec<_> = wire
            .bytes()
            .filter_map(|byte| stream.push(byte).unwrap())
            .collect();
        assert_eq!(received, ["{\n \"key\":\"测试\"}", "last"]);
    }

    #[test]
    fn bounds_combined_fields_and_rejects_invalid_text() {
        let mut stream = Events::default();
        for _ in 0..128 {
            for byte in format!("data:{}\n", "a".repeat(1023)).bytes() {
                assert_eq!(stream.push(byte).unwrap(), None);
            }
        }
        assert!("data:x\n".bytes().any(|b| stream.push(b).is_err()));
        let mut stream = Events::default();
        assert!(stream.push(0xff).is_ok());
        assert!(stream.push(b'\n').is_err());
    }
}
