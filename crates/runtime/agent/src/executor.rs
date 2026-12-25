use crate::{
    Runtime,
    journal::{Record, digest},
    profile,
    transport::{Assignment, Rejection, boot_ms},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{env, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, Command},
    sync::watch,
    time::{sleep, timeout},
};

async fn send(input: &mut ChildStdin, body: Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(&body)?;
    bytes.push(b'\n');
    ensure!(bytes.len() <= 1 << 20, "supervisor message too large");
    timeout(Duration::from_secs(5), input.write_all(&bytes)).await??;
    Ok(())
}

// CANCEL before START leaves a distinct terminal outcome. The coordinator
// still verifies the Supervisor's persisted stop proof before reusing the slot.
async fn cancel_startup(input: &mut ChildStdin, child: &mut tokio::process::Child) -> Result<()> {
    send(input, json!({"type":"CANCEL"})).await?;
    timeout(Duration::from_secs(7), child.wait()).await??;
    Ok(())
}

pub(super) fn sandbox_env(cmd: &mut Command) {
    for key in [
        "VERIQ_DOCKER_SOCKET",
        "VERIQ_EXECUTOR_IMAGE",
        "VERIQ_ISOLATION",
        "PATH",
    ] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
}

pub async fn execute(
    rt: Runtime,
    a: Assignment,
    mut cancelled: watch::Receiver<bool>,
    offline_deadline: Option<u64>,
) -> Result<()> {
    let id = a.attempt_id;
    let dir = profile::dir(&rt.root, id);
    ensure!(
        digest(&a.script) == a.sha256 && a.data.is_object() && a.timeout_ms > 0,
        "invalid executable assignment"
    );
    let required = env::var("VERIQ_ISOLATION").unwrap_or_else(|_| {
        if env::var_os("VERIQ_CGROUP_ROOT").is_some() {
            "L2".into()
        } else {
            "L1".into()
        }
    });
    ensure!(
        a.isolation
            .as_deref()
            .map_or(required == "L1" || offline_deadline.is_some(), |v| v
                == required),
        "assignment isolation mismatch"
    );
    let mut cmd = Command::new(&rt.supervisor);
    cmd.env_clear().stdin(Stdio::piped()).stdout(Stdio::piped());
    for key in [
        "PATH",
        "HOME",
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "USERPROFILE",
        "LOCALAPPDATA",
        "VERIQ_TRUSTED_TESTS",
        "VERIQ_RECORD_VIDEO",
        "VERIQ_RECORD_DOWNLOADS",
        "VERIQ_CGROUP_ROOT",
        "VERIQ_CGROUP_CPU_MILLI",
        "VERIQ_CGROUP_MEMORY_MIB",
        "VERIQ_CGROUP_PIDS",
        "VERIQ_WORKER",
        "PLAYWRIGHT_BROWSERS_PATH",
    ] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    cmd.env("VERIQ_HEADLESS", if rt.headless { "1" } else { "0" });
    if !rt.headless {
        for key in [
            "DISPLAY",
            "WAYLAND_DISPLAY",
            "XDG_RUNTIME_DIR",
            "XAUTHORITY",
        ] {
            if let Some(value) = env::var_os(key) {
                cmd.env(key, value);
            }
        }
    }
    sandbox_env(&mut cmd);
    // Never kill the subreaper on drop. Closing stdin signals it to drain first.
    let mut child = cmd.spawn()?;
    let mut input = child.stdin.take().context("missing supervisor channel")?;
    let mut output =
        BufReader::new(child.stdout.take().context("missing supervisor output")?).take(65536);
    send(
        &mut input,
        json!({"type":"PREPARE","attempt_id":id,"device_id":rt.device,"nonce":a.nonce,
       "fence":a.fencing_token.parse::<u64>()?,"script":a.script,"data":a.data,"dir":dir}),
    )
    .await?;
    let mut line = String::new();
    let ready_secs = if matches!(required.as_str(), "L3" | "L4") {
        35
    } else {
        15
    };
    tokio::select! {
        _ = cancelled.changed(), if offline_deadline.is_some() => {
            return cancel_startup(&mut input, &mut child).await;
        }
        result = timeout(Duration::from_secs(ready_secs), output.read_line(&mut line)) => { result??; }
    }
    let ready: Value = serde_json::from_str(&line)?;
    ensure!(
        ready["type"] == "READY" && ready["supervisor_pid"] == json!(child.id()),
        "invalid supervisor identity"
    );
    #[cfg(target_os = "linux")]
    if env::var_os("VERIQ_CGROUP_ROOT").is_some() {
        ensure!(ready["isolation"] == "L2", "worker limits not confirmed");
    }
    if matches!(required.as_str(), "L3" | "L4") {
        ensure!(
            ready["isolation"] == required
                && ready["sandbox"]["level"] == required
                && ready["sandbox"]["destroyed"] == false
                && ready["sandbox"]["id"]
                    .as_str()
                    .is_some_and(|v| v.len() == 64),
            "sandbox identity missing"
        );
    }
    rt.db.identity(id, &ready).await?;
    let start = boot_ms();
    let mut locations = false;
    let grant = if let Some(deadline) = offline_deadline {
        deadline
    } else {
        let lease = rt.api.call(&a, &rt.epoch, "activate", json!({})).await?;
        ensure!(lease.permits_execution(), "activation denied");
        locations = lease.location_version == Some(1) && ready["locationVersion"] == 1;
        lease.deadline(start)
    };
    let allowed = !rt.api.revoked() && !*cancelled.borrow();
    let activated = allowed && rt.db.transition(id, "PREPARING", "ACTIVATED").await?;
    let hard = boot_ms().saturating_add(a.timeout_ms);
    let mut deadline = grant.min(hard);
    let running = activated && rt.db.transition(id, "ACTIVATED", "RUNNING").await?;
    if !running && offline_deadline.is_some() {
        return cancel_startup(&mut input, &mut child).await;
    }
    ensure!(running, "start denied");
    let mut command = json!({"type":"START","deadline_boot_ms":deadline});
    if a.script.starts_with("VERIQ_EDITOR_V1\n") {
        ensure!(
            offline_deadline.is_none(),
            "managed credential requires a live lease"
        );
        if locations {
            command["location_version"] = json!(1);
        }
        command["editor_secret"] = rt.api.editor_secret(&a, &rt.epoch, deadline).await?;
        ensure!(!rt.api.revoked(), "credential delivery cancelled");
    }
    let budget = deadline.saturating_sub(boot_ms());
    if offline_deadline.is_some() && *cancelled.borrow() {
        return cancel_startup(&mut input, &mut child).await;
    }
    ensure!(
        budget > 100 && !*cancelled.borrow(),
        "insufficient start budget"
    );
    command["budget_ms"] = json!(budget);
    send(&mut input, command).await?;
    let mut renew_at = boot_ms() + 10_000;
    let mut transfers = tokio::task::JoinSet::new();
    let mut chunk = Vec::new();
    let mut reading = a.script.starts_with("VERIQ_EDITOR_V1\n");
    output.set_limit(65536);
    loop {
        let wait = deadline.saturating_sub(boot_ms());
        if wait == 0 || *cancelled.borrow() || rt.api.revoked() {
            break;
        }
        tokio::select! {
            exit=child.wait()=>{ensure!(exit?.success(),"supervisor exited");return Ok(())}
            _=cancelled.changed()=>break,
            // read_until is cancellation safe. Heartbeats keep an absolute
            // deadline even while a script requests a sequence of pages.
            count=output.read_until(b'\n',&mut chunk),if reading&&boot_ms()<renew_at=>{
                let size=count?;
                if size==0{reading=false;continue}
                ensure!(chunk.last()==Some(&b'\n'),"oversized supervisor reply");
                let event:Value=serde_json::from_slice(&chunk)?;
                chunk.clear();
                output.set_limit(65536);
                if event["type"]=="STOPPED"{reading=false;continue}
                let file=event["type"]=="FILE_REQUEST";
                ensure!((file||event["type"]=="DATASET_REQUEST")&&transfers.is_empty(),"unexpected dataset request");
                let request=event["id"].clone();
                let body=if file {json!({"versionId":event["version"],"part":event["part"],"leaseToken":a.lease_token,"sessionEpoch":rt.epoch,"fencingToken":a.fencing_token})} else {json!({"requestId":request,"versionId":event["version"],"parameters":event["parameters"],"leaseToken":a.lease_token,"sessionEpoch":rt.epoch,"fencingToken":a.fencing_token})};
                let api=rt.api.clone();
                transfers.spawn(async move{(request,api.input(id,body,deadline).await)});
                continue;
            }
            Some(reply)=transfers.join_next(),if !transfers.is_empty() && boot_ms()<renew_at=>{
                let (request,result)=reply?;
                if rt.api.revoked()||*cancelled.borrow()||boot_ms()>=deadline{break}
                send(&mut input,json!({"type":"DATASET_RESULT","id":request,"result":result.unwrap_or(Value::Null)})).await?;
                continue;
            }
            _=sleep(Duration::from_millis(wait.min(renew_at.saturating_sub(boot_ms()))))=>{}
        }
        if boot_ms() >= deadline {
            break;
        }
        if offline_deadline.is_some() {
            renew_at = deadline;
            continue;
        }
        let sent = boot_ms();
        let result = tokio::select! {
            response=rt.api.renew(&a,&rt.epoch,deadline)=>response,
            exit=child.wait()=>{ensure!(exit?.success(),"supervisor exited");return Ok(())}
            _=cancelled.changed()=>break,
        };
        match result {
            Ok(reply) if reply.permits_execution() && boot_ms() < deadline => {
                deadline = reply.deadline(sent).min(hard);
                let budget = deadline.saturating_sub(boot_ms());
                if budget < 100 {
                    break;
                }
                send(
                    &mut input,
                    json!({"type":"RENEW","budget_ms":budget,"deadline_boot_ms":deadline}),
                )
                .await?;
                rt.db.heartbeat(id).await?;
                renew_at = boot_ms() + 10_000;
            }
            Err(error)
                if matches!(
                    error.downcast_ref::<Rejection>(),
                    Some(Rejection(0 | 429 | 500..=599, _))
                ) =>
            {
                renew_at = boot_ms() + 1000;
            }
            _ => break,
        }
    }
    rt.db.transition(id, "RUNNING", "STOPPING").await?;
    // Supervisor deadline enforces timeouts. Explicit cancel is distinct from timeout.
    if boot_ms() < deadline {
        send(&mut input, json!({"type":"CANCEL"})).await?;
    }
    timeout(Duration::from_secs(7), child.wait()).await??;
    Ok(())
}

pub(super) async fn open(path: &Path) -> Result<tokio::fs::File> {
    let mut opts = tokio::fs::OpenOptions::new();
    #[cfg(unix)]
    opts.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    #[cfg(windows)]
    opts.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    let file = opts.read(true).open(path).await?;
    ensure!(file.metadata().await?.is_file(), "invalid evidence file");
    Ok(file)
}

pub(crate) async fn read(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let file = open(path).await?;
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes).await?;
    ensure!(bytes.len() as u64 <= limit, "evidence too large");
    Ok(bytes)
}

pub async fn recover(rt: &Runtime, record: &Record, a: &Assignment) -> Result<()> {
    let dir = profile::dir(&rt.root, a.attempt_id);
    let terminal: Value = serde_json::from_slice(&read(&dir.join("stopped.json"), 65536).await?)?;
    let identity: Value = if let Some(identity) = &record.identity {
        serde_json::from_str(identity)?
    } else {
        serde_json::from_slice(&read(&dir.join("prepared.json"), 65536).await?)?
    };
    let proof = &terminal["proof"];
    ensure!(
        terminal["type"] == "STOPPED"
            && proof["scope"] == veriq_platform_native::SCOPE
            && proof["drained"] == true
            && proof["gate_closed"] == true
            && proof["attempt_id"] == json!(a.attempt_id)
            && proof["device_id"] == json!(rt.device)
            && proof["nonce"] == a.nonce
            && proof["fence"] == a.fencing_token.parse::<u64>()?
            && proof["sequence"].as_u64().is_some_and(|v| v > 0),
        "stop proof mismatch"
    );
    if let Some(level @ ("L3" | "L4")) = a.isolation.as_deref() {
        let sandbox = &proof["sandbox"];
        ensure!(
            sandbox["level"] == level
                && sandbox["destroyed"] == true
                && identity["sandbox"]["id"].is_string()
                && identity["sandbox"]["id"] == sandbox["id"],
            "sandbox destruction mismatch"
        );
    }
    for key in [
        "supervisor_pid",
        "worker_pid",
        "supervisor_start",
        "worker_start",
        "boot_id",
    ] {
        ensure!(
            !identity[key].is_null() && identity[key] == proof[key],
            "process identity mismatch"
        );
    }
    rt.db.stopped(a.attempt_id, &terminal).await
}

async fn events(rt: &Runtime, a: &Assignment, dir: &Path, cursor: i64) -> Result<i64> {
    let events = read(&dir.join("events.jsonl"), 1024 * 1024).await?;
    let mut sequence = 0i64;
    for line in events
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
    {
        let event: Value = serde_json::from_slice(line)?;
        sequence += 1;
        ensure!(event["seq"] == sequence, "event gap");
        if sequence > cursor {
            rt.api
                .call(
                    a,
                    &rt.epoch,
                    "events",
                    json!({"sequence":sequence,"event":event}),
                )
                .await?;
            rt.db.event(a.attempt_id, sequence).await?;
        }
    }
    ensure!(sequence >= cursor, "event journal truncated");
    Ok(sequence)
}

pub async fn settle(rt: Runtime, record: Record, mut a: Assignment) -> Result<()> {
    let path = profile::key(&rt.root, a.attempt_id);
    let terminal: Value =
        serde_json::from_str(record.terminal.as_deref().context("missing stop proof")?)?;
    a.lease_token = profile::secret(&path).unwrap_or_default();
    let proof = json!({"proof":terminal["proof"]});
    let finalize = async {
        if a.lease_token.is_empty() {
            bail!(Rejection(409, None));
        }
        let manifest = if let Some(manifest) = record.manifest {
            serde_json::from_str(&manifest)?
        } else {
            let dir = profile::dir(&rt.root, a.attempt_id);
            let files = crate::uploads::plan(&terminal)?;
            let sequence = events(&rt, &a, &dir, record.sequence).await?;
            let stopped = rt
                .api
                .call(
                    &a,
                    &rt.epoch,
                    "stop",
                    json!({"proof":terminal["proof"],"uploads":files}),
                )
                .await?;
            if stopped.phase == "CLOSED" {
                bail!(Rejection(409, None));
            }
            ensure!(
                stopped.capacity == "RELEASED" && stopped.phase == "SETTLING",
                "stop not acknowledged"
            );
            rt.db.release_slot(a.attempt_id).await?;
            let manifest =
                crate::uploads::manifest(&rt, &a, &dir, &files, sequence, &terminal).await?;
            sqlx::query("UPDATE veriq_attempt_journal SET manifest=?,updated_at=CURRENT_TIMESTAMP WHERE attempt=?").bind(manifest.to_string()).bind(a.attempt_id.to_string()).execute(&rt.db.0).await?;
            manifest
        };
        rt.api
            .call(
                &a,
                &rt.epoch,
                "complete",
                json!({"outcome":terminal["outcome"],"manifest":manifest}),
            )
            .await
    };
    let (reply, reconciled) = match finalize.await {
        Ok(reply) => (reply, false),
        Err(error) => {
            match error.downcast_ref::<Rejection>() {
                Some(Rejection(409 | 410 | 422, _)) => {}
                _ => return Err(error),
            }
            // Reconciliation never restores a lease or starts another worker.
            a.lease_token.clear();
            (rt.api.call(&a, &rt.epoch, "reconcile", proof).await?, true)
        }
    };
    // A stopped tree can release remote capacity before settlement. Only CLOSED
    // is terminal. Preserve a null receipt for expired attempts reconciled as incomplete.
    ensure!(
        reply.phase == "CLOSED" && reply.capacity == "RELEASED",
        "settlement still pending"
    );
    let receipt = reply.receipt.as_deref().filter(|v| !v.trim().is_empty());
    if receipt.is_none() {
        ensure!(reconciled, "completion not acknowledged");
        tracing::warn!(target:"veriq.runtime",source="agent",event="attempt.incomplete",attempt=%a.attempt_id);
    }
    rt.db.close(a.attempt_id, receipt).await?;
    if path.exists() {
        tokio::fs::remove_file(path).await?;
    }
    Ok(())
}
