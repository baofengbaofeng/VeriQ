use crate::{Coordinator, admission::Settings, profile};
use anyhow::{Context, Result, ensure};
#[cfg(unix)]
use rustix::process::geteuid;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::Path, time::Duration};
#[cfg(windows)]
use tokio::net::windows::named_pipe::NamedPipeServer as LocalStream;
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream as LocalStream};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::{Semaphore, mpsc, oneshot},
};
use uuid::Uuid;

#[derive(Deserialize)]
struct Request {
    v: u8,
    id: String,
    nonce: String,
    user: String,
    workspace: String,
    device: String,
    #[serde(default, rename = "keepAlive")]
    reuse: bool,
    #[serde(flatten)]
    op: Operation,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Operation {
    Status {},
    RunPackage {
        target: Uuid,
        digest: String,
    },
    CancelPackage {
        target: Uuid,
    },
    CancelStartup {
        target: Uuid,
    },
    UploadPackage {
        target: Uuid,
    },
    Report {
        request: Box<veriq_desktop_contract::Read>,
    },
    Stop {},
    Maintenance {},
    Prune {
        policy: veriq_desktop_contract::Retention,
    },
    Recover {},
    Pause {},
    Resume {},
    Cancel {
        slot: u32,
        attempt: Uuid,
        generation: u64,
        state: String,
    },
    Configure {
        settings: Settings,
    },
}
pub struct Call(
    Request,
    oneshot::Sender<Result<Value>>,
    Option<oneshot::Receiver<()>>,
);

// The coordinator stops claiming before cancellation. Keep the owner lock
// through delivery of the response so a new process cannot reply in its place.
pub struct Stop {
    backup: Option<Uuid>,
    reply: oneshot::Sender<Result<Value>>,
    written: oneshot::Receiver<()>,
}
impl Stop {
    pub async fn finish(self, agent: &Coordinator) {
        let safe =
            agent.executing.is_empty()
                && agent.rt.db.active().await.is_ok_and(|records| {
                    records.iter().all(|r| r.released && r.phase == "SETTLING")
                });
        let result = if safe {
            let mut receipt = json!({
                "user": agent.user,
                "device": agent.rt.device,
                "workspace": agent.workspace,
                "stopped": true
            });
            if let Some(id) = self.backup {
                receipt["backupId"] = json!(id);
            }
            Ok(receipt)
        } else {
            Err(anyhow::anyhow!("unconfirmed stop"))
        };
        if self.reply.send(result).is_ok() {
            let _ = tokio::time::timeout(Duration::from_secs(3), self.written).await;
        }
    }
}

static READERS: Semaphore = Semaphore::const_new(2);

impl Call {
    // Report queries are bounded independently from lease and command processing.
    fn route(
        self,
        db: &crate::Journal,
        root: &Path,
        user: &str,
        workspace: Uuid,
        device: Uuid,
    ) -> Option<Self> {
        let Call(req, reply, written) = self;
        if reply.is_closed() {
            return None;
        }
        let Operation::Report { request } = req.op else {
            return Some(Call(req, reply, written));
        };
        if req.user != user
            || req.workspace != workspace.to_string()
            || req.device != device.to_string()
            || !request.valid(&req.workspace)
        {
            let _ = reply.send(Err(anyhow::anyhow!("invalid report scope")));
            return None;
        }
        let Ok(permit) = READERS.try_acquire() else {
            let _ = reply.send(Err(anyhow::anyhow!("report busy")));
            return None;
        };
        let pool = db.1.clone();
        let root = root.to_owned();
        tokio::spawn(async move {
            let _permit = permit;
            let data=crate::reports::read(&pool,&root,*request,device).await.map(|report|
                json!({"user":req.user,"workspace":workspace,"device":device,"report":report}));
            let _ = reply.send(data);
        });
        None
    }
}

// One-shot commands keep their original EOF framing. Only status polling can
// retain a connection. Reserve the other twelve permits for short exchanges.
async fn handle(
    stream: LocalStream,
    nonce: &str,
    tx: mpsc::Sender<Call>,
    retained: &Semaphore,
) -> Result<()> {
    use tokio::time::timeout;
    #[cfg(unix)]
    ensure!(
        stream.peer_cred()?.uid() == geteuid().as_raw(),
        "unauthorized peer"
    );
    let mut stream = BufReader::new(stream);
    let mut lease = None;
    for index in 0..64 {
        let mut line = String::new();
        let idle = if index == 0 { 3 } else { 15 };
        let count = timeout(
            Duration::from_secs(idle),
            (&mut stream).take(65536).read_line(&mut line),
        )
        .await??;
        if count == 0 {
            return Ok(());
        }
        ensure!(line.ends_with('\n'), "truncated request");
        let req: Request = serde_json::from_str(&line)?;
        ensure!(
            req.v == 1 && req.nonce == nonce && !req.id.trim().is_empty() && req.id.len() <= 128,
            "invalid envelope"
        );
        let read = matches!(req.op, Operation::Status {});
        ensure!(
            read || (index == 0 && !req.reuse),
            "mutations require a fresh connection"
        );
        if req.reuse && index == 0 {
            lease = retained.try_acquire().ok();
        }
        let id = req.id.clone();
        let reuse = req.reuse && lease.is_some() && index < 63;
        let (reply, receive) = oneshot::channel();
        let (confirm, written, wait) =
            if matches!(req.op, Operation::Stop {} | Operation::Maintenance {}) {
                let (tx, rx) = oneshot::channel();
                (
                    Some(tx),
                    Some(rx),
                    if matches!(req.op, Operation::Maintenance {}) {
                        120
                    } else {
                        16
                    },
                )
            } else if matches!(req.op, Operation::Prune { .. }) {
                (None, None, 60)
            } else {
                (None, None, 3)
            };
        let query = read || matches!(req.op, Operation::Report { .. });
        let mut response = if tx.try_send(Call(req, reply, written)).is_err() {
            json!({"v":1,"id":id,"ok":false,"error":"BUSY"})
        } else {
            match timeout(Duration::from_secs(wait), receive).await {
                Ok(Ok(Ok(data))) => json!({"v":1,"id":id,"ok":true,"data":data}),
                Ok(Ok(Err(_))) => json!({"v":1,"id":id,"ok":false,"error":"REJECTED"}),
                _ => {
                    json!({"v":1,"id":id,"ok":false,"error":if query{"BUSY"}else{"RESULT_UNKNOWN"}})
                }
            }
        };
        let keep = reuse && response["ok"] == true;
        if keep {
            response["keepAlive"] = json!(true);
        }
        let mut bytes = serde_json::to_vec(&response)?;
        bytes.push(b'\n');
        ensure!(bytes.len() <= 65536, "oversized response");
        timeout(Duration::from_secs(3), stream.get_mut().write_all(&bytes)).await??;
        if let Some(confirm) = confirm {
            stream.get_mut().flush().await?;
            let _ = confirm.send(());
        }
        if !keep {
            break;
        }
    }
    Ok(())
}

pub fn listen(root: &Path) -> Result<mpsc::Receiver<Call>> {
    let nonce = Uuid::new_v4().to_string();
    #[cfg(windows)]
    let mut listener = veriq_platform_native::ipc_listener(&nonce, true)?;
    #[cfg(unix)]
    let listener = {
        let path = root.join("agent.sock");
        if path.exists() {
            std::fs::remove_file(&path)?;
        }
        UnixListener::bind(&path)?
    };
    profile::persist(&root.join("nonce"), &nonce)?;
    let (tx, rx) = mpsc::channel(16);
    let permits = std::sync::Arc::new(Semaphore::new(16));
    let retained = std::sync::Arc::new(Semaphore::new(4));
    tokio::spawn(async move {
        loop {
            #[cfg(unix)]
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            #[cfg(windows)]
            let stream = {
                if listener.connect().await.is_err() {
                    break;
                }
                let Ok(next) = veriq_platform_native::ipc_listener(&nonce, false) else {
                    break;
                };
                std::mem::replace(&mut listener, next)
            };
            let Ok(permit) = permits.clone().try_acquire_owned() else {
                continue;
            };
            let retained = retained.clone();
            let tx = tx.clone();
            let nonce = nonce.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let _ = handle(stream, &nonce, tx, &retained).await;
            });
        }
    });
    Ok(rx)
}
// Fixed-width hexadecimal preserves order in JavaScript without floating
// point conversion. Only the Agent owner increments the durable high word.
pub struct Versions {
    boot: i64,
    sequence: u64,
}
impl Versions {
    pub async fn open(db: &crate::Journal) -> Result<Self> {
        let boot: i64 = sqlx::query_scalar(
            "UPDATE veriq_snapshot_epoch SET generation=generation+1 WHERE \
                singleton=1 AND generation<9223372036854775807 RETURNING generation",
        )
        .fetch_one(&db.0)
        .await?;
        Ok(Self { boot, sequence: 0 })
    }
    fn next(&mut self) -> Result<String> {
        self.sequence = self
            .sequence
            .checked_add(1)
            .context("snapshot sequence overflow")?;
        Ok(format!("{:016x}{:016x}", self.boot, self.sequence))
    }
}

// Only an already bound profile can answer during server ownership negotiation.
// Do not expose the cached assignment, token, payload or permission to run.
pub async fn register(
    db: &crate::Journal,
    root: &Path,
    api: &crate::Api,
    user: &str,
    snapshots: &mut Versions,
) -> Result<(crate::Presence, mpsc::Receiver<Call>)> {
    let stored: Option<(String, String)> =
        sqlx::query_as("SELECT binding,settings FROM veriq_desired_state ORDER BY id DESC LIMIT 1")
            .fetch_optional(&db.0)
            .await?;
    let restarting = std::env::var_os("VERIQ_START_PAUSED").is_some();
    let Some((binding, raw)) = stored else {
        ensure!(
            !restarting || std::env::var("VERIQ_START_PAUSED").as_deref() == Ok("enrolled"),
            "cannot restart an unbound profile"
        );
        let presence = api.register().await?;
        if restarting {
            ensure!(
                std::env::var("VERIQ_WORKSPACE")? == presence.workspace_id.to_string()
                    && std::env::var("VERIQ_DEVICE")? == presence.runtime_id.to_string(),
                "device enrollment mismatch"
            );
        }
        return Ok((presence, listen(root)?));
    };
    let (server, workspace, device, owner): (String, Uuid, Uuid, String) =
        serde_json::from_str(&binding)?;
    ensure!(
        server == api.server && user == owner,
        "profile scope mismatch"
    );
    if restarting {
        ensure!(
            matches!(
                std::env::var("VERIQ_START_PAUSED")?.as_str(),
                "1" | "enrolled"
            ) && std::env::var("VERIQ_DEVICE")? == device.to_string()
                && std::env::var("VERIQ_WORKSPACE")? == workspace.to_string(),
            "profile scope mismatch"
        );
    }
    let settings: Settings = serde_json::from_str(&raw)?;
    settings.validate()?;
    let active = db.active().await?;
    let pending = db.pending().await?.map(|row| row.0);
    let count = |phase: &str| active.iter().filter(|r| r.phase == phase).count();
    let mut slots = Vec::new();
    let max_slot = active
        .iter()
        .filter(|r| !r.released)
        .map(|r| r.slot)
        .chain(pending)
        .max()
        .unwrap_or(0)
        .max(settings.limit);
    ensure!(max_slot <= 8, "invalid slot in journal");
    for slot in 1..=max_slot {
        if let Some(r) = active.iter().find(|r| !r.released && r.slot == slot) {
            let assignment = r.assignment()?;
            let state = if r.phase == "QUARANTINED" {
                "quarantined"
            } else {
                "reconciling"
            };
            slots.push(
                json!({"slot":slot,"state":state,"attempt":assignment.attempt_id,
                "generation":assignment.fencing_token.parse::<u64>()?,"reason":"recovering"}),
            );
        } else {
            slots.push(json!({"slot":slot,"state":if pending==Some(slot) {"reconciling"} else {"draining"}}));
        }
    }
    let mut snapshot = json!({"user":user,"workspace":workspace,"device":device,"readOnly":true,
        "paused":true,"online":false,"running":0,"available":0,"effective":0,"quota":0,
        "quarantined":count("QUARANTINED"),"uploadBacklog":count("SETTLING"),
        "reason":"recovering","settings":settings,"slots":slots,
        "updatedAt":veriq_clock::stamp(time::OffsetDateTime::now_utc())});
    let mut commands = listen(root)?;
    let registration = api.register();
    tokio::pin!(registration);
    loop {
        tokio::select! {
            result=&mut registration=>return Ok((result?,commands)),
            command=commands.recv()=>{
                let Some(Call(req,reply,_))=command.context("IPC unavailable")?
                    .route(db,root,user,workspace,device) else {continue};
                let allowed=matches!(req.op,Operation::Status{}) && req.user==user &&
                    req.workspace==workspace.to_string() && req.device==device.to_string();
                if allowed {snapshot["snapshotVersion"]=json!(snapshots.next()?);}
                let _=reply.send(
                    if allowed { Ok(snapshot.clone()) } else { Err(anyhow::anyhow!("recovery in progress")) }
                );
            }
        }
    }
}

impl Coordinator {
    pub async fn dispatch(&mut self, call: Call) -> Option<Stop> {
        let Call(req, reply, written) = call.route(
            &self.rt.db,
            &self.rt.root,
            &self.user,
            self.workspace,
            self.rt.device,
        )?;
        if let Some(written) = written {
            if req.user == self.user
                && req.device == self.rt.device.to_string()
                && req.workspace == self.workspace.to_string()
                && matches!(req.op, Operation::Stop {} | Operation::Maintenance {})
            {
                let backup = if matches!(req.op, Operation::Maintenance {}) {
                    match self.prepare_maintenance().await {
                        Ok(id) => Some(id),
                        Err(e) => {
                            let _ = reply.send(Err(e));
                            return None;
                        }
                    }
                } else {
                    None
                };
                return Some(Stop {
                    backup,
                    reply,
                    written,
                });
            }
            let _ = reply.send(Err(anyhow::anyhow!("scope mismatch")));
            return None;
        }
        if let Operation::Prune { policy } = req.op {
            if !policy.valid()
                || !self.online()
                || self.awaiting_confirmation
                || req.user != self.user
                || req.workspace != self.workspace.to_string()
                || req.device != self.rt.device.to_string()
                || self
                    .pruning
                    .as_ref()
                    .is_some_and(|task| !task.is_finished())
            {
                let _ = reply.send(Err(anyhow::anyhow!("cache maintenance denied")));
                return None;
            }
            let db = self.rt.db.clone();
            let root = self.rt.root.clone();
            // Never hold up renewals or process supervision while retiring files.
            self.pruning = Some(tokio::spawn(async move {
                let result = db.prune(&root, policy).await.map(|outcome|
                    json!({"user":req.user,"workspace":req.workspace,"device":req.device,"outcome":outcome}));
                let _ = reply.send(result);
            }));
            return None;
        }
        let _ = reply.send(self.apply(req).await);
        None
    }
    // Exclusive coordinator access prevents a new admission between the
    // idle check, backup and stop. A refusal leaves tasks untouched.
    async fn prepare_maintenance(&self) -> Result<Uuid> {
        ensure!(
            self.paused
                && self.pruning.as_ref().is_none_or(|task| task.is_finished())
                && self.in_flight.is_none()
                && self.executing.is_empty()
                && self.settling.is_empty()
                && self.retry.is_empty()
                && self.rotation.is_none()
                && !self.awaiting_confirmation
                && self
                    .offline_upload
                    .as_ref()
                    .is_none_or(|task| task.is_finished()),
            "maintenance requires drained agent"
        );
        self.rt.db.maintenance(&self.rt.root).await
    }
    async fn apply(&mut self, request: Request) -> Result<Value> {
        ensure!(
            request.user == self.user
                && request.device == self.rt.device.to_string()
                && request.workspace == self.workspace.to_string(),
            "scope mismatch"
        );
        if matches!(request.op, Operation::Recover {}) {
            ensure!(
                self.online() && !self.awaiting_confirmation,
                "recovery denied"
            );
            // Reconcile existing attempts through the ordinary proof checks.
            // Never reissue START, free a slot, or reset a transfer backoff here.
            for record in self.rt.db.active().await? {
                if record.phase != "SETTLING" {
                    self.retry.remove(&record.assignment()?.attempt_id);
                }
            }
            self.supervise().await?;
        }
        let db = &self.rt.db;
        match request.op {
            Operation::RunPackage { .. }
            | Operation::CancelPackage { .. }
            | Operation::CancelStartup { .. }
            | Operation::UploadPackage { .. } => {
                let execution = match request.op {
                    Operation::RunPackage { target, digest } => {
                        self.start_package(target, digest).await?
                    }
                    Operation::CancelPackage { target } => {
                        self.cancel_package(target, false).await?
                    }
                    Operation::CancelStartup { target } => {
                        self.cancel_package(target, true).await?
                    }
                    Operation::UploadPackage { target } => self.upload_package(target).await?,
                    _ => unreachable!(),
                };
                return Ok(json!({"user":self.user,"workspace":self.workspace,
                    "device":self.rt.device,"execution":execution}));
            }
            Operation::Recover {} => {}
            Operation::Prune { .. } => anyhow::bail!("maintenance needs a dedicated request"),
            Operation::Status {} => {}
            Operation::Stop {} | Operation::Maintenance {} => {
                anyhow::bail!("stop requires its own receipt")
            }
            Operation::Cancel {
                slot,
                attempt,
                generation,
                state,
            } => {
                let record = db
                    .active()
                    .await?
                    .into_iter()
                    .find(|r| !r.released && r.slot == slot)
                    .context("slot empty")?;
                let a = record.assignment()?;
                ensure!(
                    a.attempt_id == attempt
                        && generation.to_string() == a.fencing_token
                        && record.state() == state
                        && matches!(state.as_str(), "preparing" | "running"),
                    "stale action"
                );
                let cancel = &self.executing.get(&attempt).context("not executing")?.0;
                ensure!(
                    db.transition(attempt, &record.phase, "STOPPING").await?,
                    "slot changed"
                );
                cancel.send_replace(true);
            }
            op => {
                let mut settings = self.settings.clone();
                let mut paused = self.paused;
                match op {
                    Operation::Pause {} => paused = true,
                    Operation::Resume {} => paused = false,
                    Operation::Configure { settings: new } => {
                        ensure!(new.revision == settings.revision, "stale revision");
                        settings = new;
                    }
                    _ => unreachable!(),
                }
                settings.revision += 1;
                db.update(&self.binding, &settings, paused).await?;
                self.settings = settings;
                self.paused = paused;
            }
        };
        let records = db.active().await?;
        let pending = db.pending().await?.map(|row| row.0);
        let (effective, available, reason) = self.capacity(&records, pending.is_some());
        let mut slots = vec![];
        for n in 1..=self
            .settings
            .limit
            .max(records.iter().rfind(|r| !r.released).map_or(0, |r| r.slot))
            .max(pending.unwrap_or(0))
        {
            if let Some(r) = records.iter().find(|r| !r.released && r.slot == n) {
                let a = r.assignment()?;
                let mut slot = json!({"slot":n,"state":r.state(),"name":a.title,"attempt":a.attempt_id,
                    "generation":a.fencing_token.parse::<u64>()?,"startedAt":r.started});
                if let Some(usage) = self.usage.get(&a.attempt_id) {
                    slot["memoryMiB"] = json!(usage.memory);
                    if let Some(cpu) = usage.cpu {
                        slot["cpuPercent"] = json!(cpu);
                    }
                }
                if let Some(heartbeat) = &r.heartbeat {
                    slot["heartbeat"] = json!(heartbeat);
                }
                if r.phase == "QUARANTINED" {
                    slot["reason"] = json!("stop_unconfirmed");
                }
                slots.push(slot);
            } else {
                let state = if Some(n) == pending {
                    "preparing"
                } else if n > effective || self.paused {
                    "draining"
                } else {
                    "idle"
                };
                slots.push(json!({"slot":n,"state":state}));
            }
        }
        let count = |state: &str| records.iter().filter(|r| r.phase == state).count();
        Ok(
            json!({"user":self.user,"workspace":self.workspace,"device":self.rt.device,
          "local":crate::offline::desktop::local_state(&records, self.workspace)?,
          "snapshotVersion": self.snapshots.next()?,
          "inventory": self.inventory,
          "online": self.online(),
          "paused": self.paused,
          "updatedAt": veriq_clock::stamp(time::OffsetDateTime::now_utc()),
          "running":count("RUNNING"),"available":available,"quarantined":count("QUARANTINED"),"reason":reason,
          "cpuPercent": self.metrics.cpu,
          "memoryMiB": self.metrics.memory,
          "diskMiB": self.metrics.disk,
          "uploadBacklog": count("SETTLING"),
          "effective":effective,"quota":self.quota,"settings":self.settings,"slots":slots}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[tokio::test]
    async fn saturated_queue_replies_to_an_authenticated_request() -> Result<()> {
        let (tx, mut rx) = mpsc::channel(1);
        let input = json!({
            "v": 1,
            "id": "queued",
            "nonce": "session",
            "user": "u",
            "workspace": "ws",
            "device": "d",
            "op": "status"
        });
        let (reply, rx_reply) = oneshot::channel();
        tx.try_send(Call(serde_json::from_value(input.clone())?, reply, None))
            .map_err(|_| anyhow::anyhow!("queue"))?;
        let (mut client, server) = LocalStream::pair()?;
        let mut request = input;
        request["id"] = json!("busy");
        client.write_all(format!("{request}\n").as_bytes()).await?;
        handle(server, "session", tx, &Semaphore::new(1)).await?;
        let mut bytes = Vec::new();
        client.read_to_end(&mut bytes).await?;
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes)?,
            json!({"v":1,"id":"busy","ok":false,"error":"BUSY"})
        );
        assert_eq!(rx.recv().await.unwrap().0.id, "queued");
        drop(rx_reply);
        Ok(())
    }
    #[test]
    fn reject_excess_fields_and_unscoped_commands() {
        let mut req = json!({
            "v": 1,
            "id": "req",
            "nonce": "session",
            "user": "u",
            "workspace": "ws",
            "device": "d",
            "op": "status"
        });
        assert!(serde_json::from_value::<Request>(req.clone()).is_ok());
        req["extra"] = json!(1);
        assert!(serde_json::from_value::<Request>(req.clone()).is_err());
        req.as_object_mut().unwrap().remove("extra");
        req.as_object_mut().unwrap().remove("user");
        assert!(serde_json::from_value::<Request>(req).is_err());
    }
}
