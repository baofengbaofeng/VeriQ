use crate::protocol::{self, Command, Event, Frame, Outcome};
use anyhow::{Context, Result, bail, ensure};
use platform::boot_ms;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{self, Stdio},
    sync::mpsc::{Receiver, RecvTimeoutError, TryRecvError},
    thread,
    time::Duration,
};
use veriq_platform_native as platform;

const MAX_GRANT: u64 = 60_000;

fn publish(message: &Value) -> Result<()> {
    writeln!(io::stdout().lock(), "{message}")?;
    Ok(())
}

fn persist(dir: &Path, name: &str, value: &Value) -> Result<()> {
    let temp = dir.join(format!(".{name}.tmp"));
    let mut file = File::create_new(&temp)?;
    writeln!(file, "{value}")?;
    file.sync_all()?;
    platform::rename(&temp, &dir.join(name))?;
    platform::sync_dir(dir)?;
    Ok(())
}

// A Worker can exit before READY or the Agent can lose its first journal write.
// Persist the guest binding with the process identity before exchanging any frames.
fn prepare_identity(mut identity: Value, guest: Option<Value>) -> Value {
    if let Some(sandbox) = guest {
        identity["sandbox"] = sandbox;
    }
    identity
}

fn capture(input: impl Read + Send + 'static, mut output: File) {
    thread::spawn(move || {
        let mut input = input;
        let _ = io::copy(&mut input.by_ref().take(protocol::MAX as u64), &mut output);
        let _ = io::copy(&mut input, &mut io::sink());
    });
}

fn spawn(dir: &Path) -> Result<(process::Child, platform::Channel, platform::Guard)> {
    let bundle = platform::installation::engines();
    let worker = bundle
        .as_ref()
        .map(|b| b.worker.clone())
        .or_else(|| env::var_os("VERIQ_WORKER").map(PathBuf::from))
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/runner-worker/src/main.ts")
        });
    let mut command = process::Command::new(
        bundle
            .as_ref()
            .map_or(Path::new("node"), |b| b.node.as_path()),
    );
    command
        .arg("--max-old-space-size=384")
        .arg(worker.canonicalize()?)
        .env_clear()
        .env("HOME", dir)
        .env("TMPDIR", dir.join("tmp"))
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    command
        .env("USERPROFILE", dir)
        .env("TEMP", dir.join("tmp"))
        .env("TMP", dir.join("tmp"))
        .env("LOCALAPPDATA", dir)
        .env("APPDATA", dir);
    for key in [
        "SystemRoot",
        "PATH",
        "VERIQ_TRUSTED_TESTS",
        "VERIQ_HEADLESS",
        "VERIQ_RECORD_VIDEO",
        "VERIQ_RECORD_DOWNLOADS",
        "PLAYWRIGHT_BROWSERS_PATH",
    ] {
        if let Some(value) = env::var_os(key) {
            command.env(key, value);
        }
    }
    if env::var("VERIQ_HEADLESS").as_deref() == Ok("0") {
        for key in [
            "DISPLAY",
            "WAYLAND_DISPLAY",
            "XDG_RUNTIME_DIR",
            "XAUTHORITY",
        ] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
    }
    // Resolve the pinned cache from the supervisor's environment, before the
    // worker gets its isolated per-attempt profile. Playwright on Windows
    // uses LOCALAPPDATA even when HOME points to a different shell profile.
    if let Some(bundle) = bundle {
        command.env("PLAYWRIGHT_BROWSERS_PATH", bundle.browsers);
    } else if env::var_os("PLAYWRIGHT_BROWSERS_PATH").is_none()
        && let Some(home) = env::var_os(if cfg!(windows) {
            "LOCALAPPDATA"
        } else {
            "HOME"
        })
    {
        let cache = match env::consts::OS {
            "macos" => Path::new(&home).join("Library/Caches/ms-playwright"),
            "windows" => Path::new(&home).join("ms-playwright"),
            _ => Path::new(&home).join(".cache/ms-playwright"),
        };
        command.env("PLAYWRIGHT_BROWSERS_PATH", cache);
    }
    let out = File::create_new(dir.join("logs/stdout.log"))?;
    let err = File::create_new(dir.join("logs/stderr.log"))?;
    let (mut child, channel, guard) = platform::spawn(command)?;
    if let Some(pipe) = child.stdout.take() {
        capture(pipe, out)
    }
    if let Some(pipe) = child.stderr.take() {
        capture(pipe, err)
    }
    Ok((child, channel, guard))
}

fn identifier(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

/// Own one attempt from exclusive preparation through drain and durable stop.
pub fn run() -> Result<()> {
    #[cfg(target_os = "linux")]
    let mut sandbox = crate::sandbox::Sandbox::configured()?;
    #[cfg(target_os = "linux")]
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--probe-isolation")) {
        let provider = sandbox.as_ref().context("missing sandbox")?;
        publish(&json!({"isolation":provider.probe()?}))?;
        return Ok(());
    }
    platform::prepare()?;
    let commands = protocol::commands();
    let Command::Prepare {
        attempt_id,
        device_id,
        nonce,
        fence,
        dir,
        script,
        data,
    } = commands.recv_timeout(Duration::from_secs(10))?
    else {
        bail!("expected PREPARE");
    };
    ensure!(
        identifier(&attempt_id)
            && identifier(&device_id)
            && identifier(&nonce)
            && nonce.len() >= 16
            && fence > 0,
        "invalid binding"
    );
    ensure!(
        dir.is_absolute() && !script.trim().is_empty(),
        "invalid attempt directory or script"
    );
    // This exclusive mkdir is the persistent single-use gate, including after crashes.
    platform::directory(&dir)?;
    platform::sync_dir(dir.parent().context("invalid attempt root")?)?;
    for name in ["workspace", "tmp", "downloads", "evidence", "logs"] {
        platform::directory(&dir.join(name))?;
    }
    // Keep the protected plan and dataset out of the writable workspace.
    let managed = script
        .strip_prefix("VERIQ_EDITOR_V1\n")
        .map(serde_json::from_str::<Value>)
        .transpose()?;
    if managed.is_none() {
        fs::write(dir.join("workspace/test.mjs"), script)?;
    }
    let events = File::create_new(dir.join("events.jsonl"))?;
    let supervisor_start = platform::start_ticks(process::id())?;
    let boot_id = platform::boot_id()?;
    #[cfg(target_os = "linux")]
    let (mut worker, mut channel, guard) = match &mut sandbox {
        Some(provider) => provider.start(&dir)?,
        None => spawn(&dir)?,
    };
    #[cfg(not(target_os = "linux"))]
    let (mut worker, mut channel, guard) = spawn(&dir)?;
    #[cfg(target_os = "linux")]
    let guest = sandbox.as_ref().map(|s| s.record(false));
    #[cfg(not(target_os = "linux"))]
    let guest = None;
    let mut state = Attempt {
        guard,
        dir: &dir,
        id: &attempt_id,
        binding: uuid::Uuid::new_v4().to_string(),
        worker: worker.id(),
        events,
        seq: 0,
        started: false,
        observed: None,
        artifacts: vec![],
        identity: Value::Null,
    };
    // Every post-spawn path goes through drain, even a broken pipe or disk error.
    let result = (|| {
        state.identity = prepare_identity(
            json!({
                "supervisor_pid":process::id(),"supervisor_start":supervisor_start,
                "worker_pid":worker.id(),"worker_start":platform::start_ticks(worker.id())?,
                "boot_id":boot_id.trim(),"device_id":device_id,"attempt_id":attempt_id,"nonce":nonce,"fence":fence
            }),
            guest,
        );
        persist(&dir, "prepared.json", &state.identity)?;
        state.execute(&mut channel, commands, data, managed, fence)
    })();
    // Signal EOF to the stdin writer even while a cloned event reader is
    // blocked. The transport can otherwise retain a pipe during local drain.
    #[cfg(target_os = "linux")]
    if sandbox.is_some() {
        let _ = channel.shutdown(std::net::Shutdown::Both);
    }
    drop(channel);
    let drained = state
        .guard
        .drain(&mut worker, state.started, Duration::from_secs(3))
        .is_ok();
    let (mut outcome, reason) = match result {
        Ok(value) => value,
        Err(error) => {
            tracing::warn!(target:"veriq.runtime",source="supervisor",event="task.interrupted",reason=%error);
            (Outcome::Error, "WORKER_OR_PROTOCOL_FAILURE")
        }
    };
    if state.observed == Some(Outcome::Failed) {
        outcome = Outcome::Failed;
    }
    #[cfg(target_os = "linux")]
    let destruction = sandbox.as_mut().map(|s| s.destroy()).transpose()?;
    let mut proof = Value::Null;
    if drained && !state.identity.is_null() {
        proof = state.identity.take();
        #[cfg(target_os = "linux")]
        if let Some(record) = destruction {
            proof["sandbox"] = record;
        }
        proof["scope"] = json!(platform::SCOPE);
        proof["sequence"] = json!(state.seq + 1);
        proof["gate_closed"] = json!(true);
        proof["drained"] = json!(true);
    }
    let terminal = json!({"type":"STOPPED","proof":proof,"outcome":outcome,"reason":reason,
        "artifacts":state.manifest(),"started":state.started});
    persist(&dir, "stopped.json", &terminal)?;
    publish(&terminal)?;
    tracing::info!(target:"veriq.runtime",source="supervisor",event="task.stopped",drained,reason);
    Ok(())
}

struct Attempt<'a> {
    guard: platform::Guard,
    dir: &'a Path,
    id: &'a str,
    binding: String,
    worker: u32,
    events: File,
    seq: u64,
    started: bool,
    observed: Option<Outcome>,
    artifacts: Vec<String>,
    identity: Value,
}

impl Attempt<'_> {
    fn execute(
        &mut self,
        channel: &mut platform::Channel,
        commands: Receiver<Command>,
        mut data: Value,
        managed: Option<Value>,
        fence: u64,
    ) -> Result<(Outcome, &'static str)> {
        channel.set_write_timeout(Some(Duration::from_millis(250)))?;
        let frames = protocol::events(channel.try_clone()?);
        protocol::send(channel, 1, self.id, &self.binding, json!({"type":"HELLO"}))?;
        let mut deadline = boot_ms()? + 10_000;
        let mut ready = false;
        let mut step = false;
        let mut reported = false;
        let mut next_command = 3u64;
        let mut pending = None;
        let mut reads = 0;
        let mut parts = 0;
        loop {
            let now = boot_ms()?;
            if now >= deadline {
                return Ok((Outcome::Error, "DEADLINE_EXCEEDED"));
            }
            if platform::stopping() {
                return Ok((Outcome::Incomplete, "TERMINATED"));
            }
            match commands.try_recv() {
                Ok(Command::Start {
                    editor_secret,
                    location_version,
                    budget_ms,
                    deadline_boot_ms,
                }) if ready && !self.started && (1..=MAX_GRANT).contains(&budget_ms) => {
                    deadline = (now + budget_ms).min(deadline_boot_ms.unwrap_or(u64::MAX));
                    persist(
                        self.dir,
                        "activation.json",
                        &json!({"deadline_boot_ms":deadline,"identity":self.identity}),
                    )?;
                    ensure!(boot_ms()? < deadline, "expired activation");
                    self.started = true;
                    let command = match (&managed, editor_secret) {
                        (Some(artifact), Some(secret)) => {
                            ensure!(data["execution"].is_object(), "missing protected context");
                            data["execution"]["attemptNo"] = json!(fence);
                            let mut input =
                                json!({"artifact":artifact,"secret":secret,"context":data});
                            if location_version == Some(1) {
                                input["locationVersion"] = json!(1);
                            }
                            json!({"type":"START","managed":true,"data":input})
                        }
                        (None, None) => json!({"type":"START","data":data}),
                        _ => bail!("invalid protected execution"),
                    };
                    protocol::send(channel, 2, self.id, &self.binding, command)?;
                    tracing::info!(target:"veriq.runtime",source="supervisor",event="task.started");
                }
                Ok(Command::Renew {
                    budget_ms,
                    deadline_boot_ms,
                }) if self.started && (1..=MAX_GRANT).contains(&budget_ms) => {
                    deadline = (now + budget_ms).min(deadline_boot_ms.unwrap_or(u64::MAX));
                }
                Ok(Command::DatasetResult { id, result })
                    if self.started && managed.is_some() && pending == Some(id) =>
                {
                    pending = None;
                    protocol::send(
                        channel,
                        next_command,
                        self.id,
                        &self.binding,
                        json!({"type":"DATASET_RESULT","id":id,"result":result}),
                    )?;
                    next_command += 1;
                }
                Ok(Command::Cancel {}) => {
                    if self.started {
                        let _ = protocol::send(
                            channel,
                            next_command,
                            self.id,
                            &self.binding,
                            json!({"type":"CANCEL"}),
                        );
                        // Acknowledgement is advisory. Only drain proves termination.
                        if let Ok(frame) = frames.recv_timeout(Duration::from_millis(100)) {
                            let event = self.record(frame)?;
                            if let Event::StepFinished {
                                outcome: Outcome::Failed,
                            } = event
                            {
                                self.observed = Some(Outcome::Failed);
                            }
                        }
                    }
                    return Ok((Outcome::Cancelled, "CANCELLED"));
                }
                Ok(_) => bail!("invalid command order"),
                Err(TryRecvError::Disconnected) => {
                    return Ok((Outcome::Incomplete, "AGENT_DISCONNECTED"));
                }
                Err(TryRecvError::Empty) => {}
            }
            let frame = match frames.recv_timeout(Duration::from_millis(10)) {
                Ok(frame) => frame,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => bail!("worker channel lost"),
            };
            let event = self.record(frame)?;
            match event {
                Event::Ready { pid, engine }
                    if !ready
                        && pid > 0
                        && (pid == self.worker || self.identity.get("sandbox").is_some())
                        && engine == veriq_worker_contract::engine::NATIVE.id =>
                {
                    ready = true;
                    deadline = boot_ms()? + MAX_GRANT;
                    let mut response = self.identity.clone();
                    response["type"] = json!("READY");
                    if managed.is_some() {
                        response["locationVersion"] = json!(1);
                    }
                    #[cfg(target_os = "linux")]
                    if self.guard.has_limits() {
                        response["isolation"] = json!("L2");
                    }
                    if let Some(info) = self.identity.get("sandbox") {
                        response["isolation"] = info["level"].clone();
                        response["guestPid"] = json!(pid);
                    }
                    publish(&response)?;
                }
                Event::StepStarted {} if self.started && !step => {
                    #[cfg(target_os = "macos")]
                    {
                        let (pid, start) = self.guard.observe_browser(self.worker)?;
                        self.identity["browser_pid"] = json!(pid);
                        self.identity["browser_start"] = json!(start);
                        persist(self.dir, "controlled.json", &self.identity)?;
                        // A test may terminate its worker immediately on import.
                        // Keep it gated until the kernel exit watch is armed.
                        ensure!(boot_ms()? < deadline, "expired browser observation");
                        protocol::send(
                            channel,
                            3,
                            self.id,
                            &self.binding,
                            json!({"type":"BROWSER_OBSERVED"}),
                        )?;
                        next_command += 1;
                    }
                    step = true;
                }
                Event::DatasetRequest {
                    id,
                    version,
                    parameters,
                    file_part,
                } if managed.is_some()
                    && step
                    && self.observed.is_none()
                    && !reported
                    && pending.is_none()
                    && (if file_part.is_some() {
                        parts < 270
                    } else {
                        reads < 256
                    }) =>
                {
                    ensure!(
                        parameters.is_object() && serde_json::to_vec(&parameters)?.len() <= 60000,
                        "invalid dataset request"
                    );
                    pending = Some(id);
                    if let Some(part) = file_part {
                        ensure!(part < 27 && parameters == json!({}), "invalid file part");
                        parts += 1;
                        publish(
                            &json!({"type":"FILE_REQUEST","id":id,"version":version,"part":part}),
                        )?;
                    } else {
                        reads += 1;
                        publish(
                            &json!({"type":"DATASET_REQUEST","id":id,"version":version,"parameters":parameters}),
                        )?;
                    }
                }
                Event::CaseResult { result }
                    if managed.is_some()
                        && step
                        && self.observed.is_none()
                        && !reported
                        && result.bounded() =>
                {
                    reported = true;
                }
                Event::StepFinished { outcome }
                    if step
                        && self.observed.is_none()
                        && (managed.is_none() || reported || outcome == Outcome::Error) =>
                {
                    self.observed = Some(outcome)
                }
                Event::ArtifactMissing { name }
                    if self.observed.is_some()
                        && matches!(
                            name.as_str(),
                            "screenshot.png" | "trace.zip" | "video.webm" | "downloads.tar"
                        )
                        && !self.artifacts.contains(&name) => {}
                Event::Artifact { name }
                    if self.observed.is_some()
                        && matches!(
                            name.as_str(),
                            "screenshot.png" | "trace.zip" | "video.webm" | "downloads.tar"
                        )
                        && !self.artifacts.contains(&name) =>
                {
                    self.artifacts.push(name)
                }
                Event::Completed { outcome }
                    if self.observed == Some(outcome)
                        && matches!(outcome, Outcome::Passed | Outcome::Failed) =>
                {
                    return Ok((outcome, "COMPLETED"));
                }
                Event::Error { code } => {
                    return Ok((
                        Outcome::Error,
                        match code {
                            protocol::ErrorCode::BrowserCrash => "BROWSER_CRASH",
                            protocol::ErrorCode::EngineMismatch => "ENGINE_MISMATCH",
                            protocol::ErrorCode::EngineUnavailable => "ENGINE_UNAVAILABLE",
                            protocol::ErrorCode::ScriptError => "SCRIPT_ERROR",
                        },
                    ));
                }
                _ => bail!("invalid worker event order"),
            }
        }
    }

    fn record(&mut self, frame: Frame) -> Result<Event> {
        ensure!(
            frame.v == 1
                && frame.binding == self.binding
                && frame.attempt == self.id
                && frame.seq == self.seq + 1,
            "invalid frame identity or sequence"
        );
        self.seq = frame.seq;
        // Never persist lookup arguments. The receipt lives at the service.
        let mut value = match &frame.event {
            Event::DatasetRequest { id, .. } => json!({"type":"LOG","datasetRequestId":id}),
            other => serde_json::to_value(other)?,
        };
        value["seq"] = json!(frame.seq);
        if let Event::CaseResult { result } = &frame.event {
            ensure!(result.bounded(), "invalid result projection");
            fit_result(&mut value, 256 * 1024 - 4096)?;
        }
        writeln!(self.events, "{value}")?;
        self.events.sync_data()?;
        Ok(frame.event)
    }

    fn manifest(&self) -> Vec<Value> {
        self.artifacts
            .iter()
            .filter_map(|name| {
                let path = self.dir.join("evidence").join(name);
                let meta = path.symlink_metadata().ok()?;
                if !meta.is_file() || meta.len() == 0 || meta.len() > 128 * 1024 * 1024 {
                    return None;
                }
                let mut digest = Sha256::new();
                let mut file = File::open(path).ok()?;
                let size = io::copy(&mut file, &mut digest).ok()?;
                Some(json!({"name":name,"size":size,"sha256":hex::encode(digest.finalize())}))
            })
            .collect()
    }
}

// Leave room for the Agent's sequence and lease envelope before the first
// durable write. Replays must send exactly the same projection.
fn fit_result(event: &mut Value, budget: usize) -> Result<()> {
    if serde_json::to_vec(event)?.len() > budget {
        event["result"]
            .as_object_mut()
            .context("invalid result")?
            .remove("locations");
        ensure!(
            serde_json::to_vec(event)?.len() <= budget,
            "oversize result projection"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_preparation_binds_the_guest_before_ready() {
        let process = json!({"worker_pid":42,"attempt_id":"attempt","fence":7});
        assert_eq!(prepare_identity(process.clone(), None), process);
        for level in ["L3", "L4"] {
            let guest = json!({"level":level,"id":"a".repeat(64),"destroyed":false});
            let mut prepared = prepare_identity(process.clone(), Some(guest.clone()));
            assert_eq!(prepared["sandbox"], guest);
            prepared.as_object_mut().unwrap().remove("sandbox");
            assert_eq!(prepared, process);
        }
    }

    #[test]
    fn tight_envelope_omits_only_the_optional_projection() -> Result<()> {
        let original = json!({"seq":3,"type":"CASE_RESULT","result":{
           "truncated":false,"businessOutcome":"FAILED","cleanupStatus":"NOT_REQUIRED",
           "retrySafety":"UNKNOWN","steps":[{"durationMs":1,"status":"FAILED","assertions":[]}]
        }});
        let mut event = original.clone();
        event["result"]["locations"] = json!({"v":1,"steps":[{"node":1,"refs":[],"children":[]}]});
        let exact = serde_json::to_vec(&event)?.len();
        fit_result(&mut event, exact)?;
        assert_eq!(event["result"]["locations"]["v"], 1);
        fit_result(&mut event, exact - 1)?;
        assert_eq!(event, original);
        assert!(fit_result(&mut event, 1).is_err());
        Ok(())
    }
}
