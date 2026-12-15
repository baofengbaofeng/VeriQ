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
    let providers: BTreeMap<String, Provider> = serde_json::from_str(&raw).map_err(|_| MODEL)?;
    for (name, p) in &providers {
        check(
            !name.is_empty()
                && name.len() <= 64
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'),
            MODEL,
        )?;
        text(&p.model, 120)?;
        let url = Url::parse(&p.endpoint).map_err(|_| MODEL)?;
        let local =
            url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && p.token.is_empty();
        check(
            (url.scheme() == "https" || local)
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
        query("SELECT id FROM ai_budgets WHERE workspace_id=? FOR UPDATE")
            .bind(a.w)
            .fetch_one(&mut *tx)
            .await?;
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
        query("SELECT id FROM turns WHERE id=? AND state='RUNNING' AND deadline>UTC_TIMESTAMP(6) FOR SHARE")
            .bind(self.turn).fetch_one(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn stream(&self, pool: &MySqlPool, a: Actor, out: &mut Output) -> Result<()> {
        let client = Client::builder()
            .redirect(Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(120))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| MODEL)?;
        let mut request=client.post(&self.provider.endpoint).json(&json!({
            "model":self.provider.model,"messages":self.messages,"max_tokens":self.limit,"stream":true,
            "stream_options":{"include_usage":true}
        }));
        if !self.provider.token.is_empty() {
            request = request.bearer_auth(&self.provider.token);
        }
        let mut response = request.send().await.map_err(|_| MODEL)?;
        check(response.status().is_success(), MODEL)?;
        let mut buffer = Vec::new();
        let mut received = 0;
        while let Some(chunk) = response.chunk().await.map_err(|_| MODEL)? {
            received += chunk.len();
            check(received <= 8 * 1024 * 1024, MODEL)?;
            for byte in chunk {
                if byte != b'\n' {
                    check(buffer.len() < 128 * 1024, MODEL)?;
                    buffer.push(byte);
                    continue;
                }
                let line = std::str::from_utf8(&buffer).map_err(|_| MODEL)?;
                if let Some(data) = line.strip_prefix("data:").map(str::trim) {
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
                        let saved=query("INSERT INTO turn_events(workspace_id,turn_id,ordinal,content,created_by,updated_by)
                            SELECT workspace_id,id,?,?,?,? FROM turns WHERE id=? AND state='RUNNING' AND deadline>UTC_TIMESTAMP(6)")
                            .bind(out.cursor).bind(delta).bind(a.user).bind(a.user).bind(self.turn).execute(pool).await?;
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
                buffer.clear();
            }
        }
        Err(MODEL)
    }
}
