//! One charged turn may span several provider requests. Never hold SQL locks
//! while waiting for a provider or a slow/disconnected event consumer.
use super::*;
use output::safe_prefix;
use stream::{Decoder, Round};
use tokio::sync::mpsc::Sender;
use tokio::time::{Duration, Instant};

pub(super) struct Progress {
    sender: Option<Sender<(&'static str, Value)>>,
    pub summary: String,
    pub steps: Vec<Value>,
    sent: usize,
    prior: String,
    pub usage: Option<(i64, i64)>,
}
impl Progress {
    pub fn new(sender: Option<Sender<(&'static str, Value)>>) -> Self {
        Self {
            sender,
            summary: String::new(),
            steps: vec![],
            sent: 0,
            prior: String::new(),
            usage: None,
        }
    }
    pub async fn emit(
        &mut self,
        call: &Call,
        r: &Request<'_>,
        kind: &'static str,
        data: Value,
    ) -> ModelResult<()> {
        let Some(sender) = &self.sender else {
            return Ok(());
        };
        call.check(r).await?;
        // Continue settlement on disconnect. A lagging client receives the authoritative done event.
        if sender.try_send((kind, data)).is_err() {
            self.sender = None;
        }
        Ok(())
    }
    async fn publish(
        &mut self,
        call: &Call,
        r: &Request<'_>,
        round: &Round,
        key: &str,
        finished: bool,
        shown: &mut bool,
    ) -> ModelResult<()> {
        let (summary, text) = round.public(finished)?;
        if !*shown && !summary.is_empty() {
            safe_prefix(summary, key, true, "summary")?;
            if self.summary.chars().count()
                + usize::from(!self.summary.is_empty())
                + summary.chars().count()
                > output::SUMMARY_LIMIT
            {
                return Err(rejected("summary", "combined_limit", "AI_SUMMARY_TOO_LONG"));
            }
            let summary = if self.summary.is_empty() {
                summary.to_owned()
            } else {
                format!("\n{summary}")
            };
            self.emit(call, r, "thinking", json!({"text":summary}))
                .await?;
            self.summary.push_str(&summary);
            *shown = true;
        }
        if text.trim_start().starts_with('{') || text.trim().is_empty() {
            return Ok(());
        }
        let joined = format!("{}{text}", self.prior);
        if joined.chars().count() > output::ANSWER_LIMIT {
            return Err(rejected("stream", "combined_limit", "AI_OUTPUT_TOO_LONG"));
        }
        let prefix = safe_prefix(&joined, key, finished && round.calls.is_empty(), "stream")?;
        if prefix.len() > self.sent {
            self.emit(call, r, "delta", json!({"text":&prefix[self.sent..]}))
                .await?;
            self.sent = prefix.len();
        }
        Ok(())
    }
}

impl Call {
    async fn check(&self, r: &Request<'_>) -> ModelResult<()> {
        r.recheck().await.map_err(|_| "AI_OUTPUT_WITHHELD")?;
        let mut tx = r.app.pool.begin().await.map_err(|_| "UNAVAILABLE")?;
        self.gate(r, &mut tx)
            .await
            .map_err(|_| "AI_OUTPUT_WITHHELD")?;
        tx.commit().await.map_err(|_| "UNAVAILABLE")
    }

    async fn receive(
        &self,
        r: &Request<'_>,
        mut res: reqwest::Response,
        key: &str,
        progress: &mut Progress,
    ) -> ModelResult<Round> {
        let anthropic = self.cfg["adapter"] == "ANTHROPIC";
        let live = res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| {
                v.split(';')
                    .next()
                    .is_some_and(|s| s.trim().eq_ignore_ascii_case("text/event-stream"))
            });
        let mut decoder = Decoder::default();
        let mut round = Round::default();
        let mut shown = false;
        // Coalesce bursts without trapping a partial answer behind a stalled network read.
        let mut next = Instant::now();
        let mut dirty = false;
        loop {
            let chunk = tokio::select! {
                biased;
                _=tokio::time::sleep_until(next), if dirty=>{
                    progress.publish(self,r,&round,key,false,&mut shown).await?;
                    dirty=false;
                    next=Instant::now()+Duration::from_millis(60);
                    continue;
                }
                chunk=res.chunk()=>chunk.map_err(|e|transport::request_failure(&e))?,
            };
            let Some(chunk) = chunk else {
                break;
            };
            let before = round.text.len();
            for frame in decoder.push(&chunk, live)? {
                round.parse(&frame, anthropic, true)?;
                if round.done {
                    break;
                }
            }
            if round.done {
                break;
            }
            dirty |= live && progress.sender.is_some() && round.text.len() > before;
        }
        if live && !round.done {
            return Err(rejected("stream", "missing_end", "AI_INCOMPLETE_OUTPUT"));
        }
        if !live {
            round.parse(&decoder.json()?, anthropic, false)?;
        }
        round.summary_shown = shown;
        Ok(round)
    }

    pub(super) async fn run(
        &mut self,
        r: &Request<'_>,
        lease: &transport::Lease,
        mut body: Value,
        key: &str,
        progress: &mut Progress,
    ) -> ModelResult<transport::Reply> {
        let mut reply = transport::Reply {
            text: String::new(),
            input: 0,
            output: 0,
        };
        let anthropic = self.cfg["adapter"] == "ANTHROPIC";
        self.check(r).await?;
        for index in 0..=3 {
            if index > 0 {
                body["max_tokens"] = json!(self.output - reply.output);
                self.reserve_next(r, reply.input + body.to_string().len() as i64 + 1024)
                    .await
                    .map_err(|e| e.1)?;
            }
            // A failed connection on a continuation does not erase earlier billed rounds.
            // Clear usage before awaiting I/O so an interrupted send stays unconfirmed.
            progress.usage = None;
            let response = lease.send(key, &body, true).await.inspect_err(|code| {
                if transport::unsent(code) {
                    progress.usage = Some((reply.input, reply.output));
                }
            })?;
            let round = self.receive(r, response, key, progress).await?;
            let valid = |n: Option<i64>, limit| {
                n.filter(|n| (0..=limit).contains(n))
                    .ok_or("AI_PROVIDER_USAGE")
            };
            reply.input += valid(round.input, self.input)?;
            reply.output += valid(round.output, self.output)?;
            if reply.input > self.input || reply.output > self.output {
                return Err("AI_PROVIDER_USAGE");
            }
            progress.usage = Some((reply.input, reply.output));
            let mut shown = round.summary_shown;
            progress
                .publish(self, r, &round, key, true, &mut shown)
                .await?;
            let (_, text) = round.public(true)?;
            if text.trim_start().starts_with('{') {
                if !round.calls.is_empty() {
                    return Err(rejected("tool", "mixed_structured_reply", "AI_TOOL_FORMAT"));
                }
                reply.text = text.to_owned();
            } else if !text.trim().is_empty() {
                reply.text.push_str(text);
            }
            if reply.text.chars().count() > output::ANSWER_LIMIT {
                return Err(rejected("answer", "combined_limit", "AI_OUTPUT_TOO_LONG"));
            }
            if round.calls.is_empty() {
                if text.trim().is_empty() {
                    return Err(rejected("answer", "empty", "AI_OUTPUT_EMPTY"));
                }
                return Ok(reply);
            }
            if index == 3 || progress.steps.len() + round.calls.len() > 8 {
                return Err("AGENT_TOOL_LIMIT");
            }
            if reply.output >= self.output {
                return Err(rejected("tool", "token_limit", "AI_OUTPUT_TOKEN_LIMIT"));
            }
            progress.prior = reply.text.clone();
            let messages = body["messages"]
                .as_array_mut()
                .ok_or_else(|| rejected("tool", "messages", "AI_TOOL_FORMAT"))?;
            let mut blocks = vec![];
            let mut results = vec![];
            let mut ids = std::collections::BTreeSet::new();
            for call in round.calls.values() {
                if call.id.is_empty()
                    || call.id.len() > 256
                    || !ids.insert(&call.id)
                    || call.name.is_empty()
                    || call.name.len() > 64
                    || call.args.len() > 8192
                {
                    return Err(rejected("tool", "invocation", "AI_TOOL_FORMAT"));
                }
                let result = call.execute(self, r, progress, key).await?;
                if anthropic {
                    let input = if call.args.is_empty() {
                        json!({})
                    } else {
                        serde_json::from_str(&call.args)
                            .map_err(|_| rejected("tool", "input_json", "AI_TOOL_FORMAT"))?
                    };
                    blocks.push(
                        json!({"type":"tool_use","id":call.id,"name":call.name,"input":input}),
                    );
                    results.push(json!({
                        "type": "tool_result",
                        "tool_use_id": call.id,
                        "content": result.to_string(),
                        "is_error": result.get("errorCode").is_some()
                    }));
                } else {
                    blocks.push(json!({
                        "type": "function",
                        "id": call.id,
                        "function": {"name":call.name,"arguments":call.args}
                    }));
                    results.push(
                        json!({"role":"tool","tool_call_id":call.id,"content":result.to_string()}),
                    );
                }
            }
            if anthropic {
                if !round.text.is_empty() {
                    blocks.insert(0, json!({"type":"text","text":round.text}));
                }
                messages.push(json!({"role":"assistant","content":blocks}));
                messages.push(json!({"role":"user","content":results}));
            } else {
                let mut assistant =
                    json!({"role":"assistant","content":round.text,"tool_calls":blocks});
                if !round.continuation.is_empty() {
                    assistant["reasoning_content"] = json!(round.continuation);
                }
                messages.push(assistant);
                messages.extend(results);
            }
        }
        Err("AGENT_TOOL_LIMIT")
    }
}
