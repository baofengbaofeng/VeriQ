//! Single-owner device agent. Only the coordinator can create or transfer a reservation.
#![forbid(unsafe_code)]
#![cfg(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(windows, target_arch = "x86_64"),
    all(
        target_os = "macos",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
const ENGINE: &str = veriq_worker_contract::engine::NATIVE.id;
#[cfg(windows)]
const SUPERVISOR: &str = "veriq-supervisor.exe";
#[cfg(unix)]
const SUPERVISOR: &str = "veriq-supervisor";
mod admission;
mod executor;
mod inventory;
mod ipc;
mod journal;
mod offline;
mod profile;
mod reports;
mod transport;
mod uploads;
mod usage;

use admission::{Metrics, Pressure, Settings};
use anyhow::{Context, Result, ensure};
use journal::{Journal, Record};
use serde_json::json;
use std::{
    collections::HashMap,
    env,
    path::PathBuf,
    time::{Duration, Instant},
};
use tokio::{sync::watch, task::JoinHandle};
use transport::{Api, Assignment, Presence, Rejection};
use uuid::Uuid;

#[derive(Clone)]
struct Runtime {
    headless: bool,
    api: Api,
    device: Uuid,
    epoch: String,
    db: Journal,
    root: PathBuf,
    supervisor: PathBuf,
}
impl Runtime {
    fn for_attempt(&self) -> Self {
        Self {
            api: self.api.for_attempt(),
            ..self.clone()
        }
    }

    // A signed package cannot inherit a current or future online display mode.
    fn for_signed_package(&self) -> Self {
        Self {
            headless: true,
            ..self.for_attempt()
        }
    }
}

type Execution = (watch::Sender<bool>, JoinHandle<Result<()>>);
type Claim = JoinHandle<Result<Option<Assignment>>>;
struct Coordinator {
    snapshots: ipc::Versions,
    inventory: serde_json::Value,
    rt: Runtime,
    user: String,
    workspace: Uuid,
    binding: String,
    settings: Settings,
    paused: bool,
    metrics: Metrics,
    sampled: Instant,
    usage: usage::Sampler,
    pressure: Pressure,
    executing: HashMap<Uuid, Execution>,
    settling: HashMap<Uuid, JoinHandle<Result<()>>>,
    retry: HashMap<Uuid, Instant>,
    in_flight: Option<(String, Claim)>,
    next_claim: Instant,
    disk_retry: Option<Instant>,
    idle_backoff: u64,
    journal_empty: bool,
    presence: Option<JoinHandle<Result<Presence>>>,
    rotation: Option<transport::Rotation>,
    awaiting_confirmation: bool,
    next_presence: Instant,
    last_seen: Instant,
    quota: u32,
    offline_upload: Option<JoinHandle<Result<()>>>,
    pruning: Option<JoinHandle<()>>,
}
impl Coordinator {
    // Stop taking work before the server can reassign a stale presence slot. The local twelve-second
    // threshold leaves a margin inside the fifteen-second server window. Revocation overrides even a
    // recent successful heartbeat.
    fn online(&self) -> bool {
        !self.rt.api.revoked() && self.last_seen.elapsed() < Duration::from_secs(12)
    }
    // Report the effective ceiling separately from immediately available slots. A temporary intake gate
    // can suppress new work while existing attempts still occupy slots and need renewals.
    fn capacity(&self, records: &[Record], pending: bool) -> (u32, u32, Option<&'static str>) {
        // A pending request consumes a local slot because the server may have granted it before the
        // response was lost. Count unreleased journal records even when the corresponding task handle
        // disappeared during restart.
        let occupied = records.iter().filter(|r| !r.released).count() as u32 + u32::from(pending);
        let uploads = records.iter().filter(|r| r.phase == "SETTLING").count() as u32;
        let (effective, resource) =
            self.pressure
                .effective(&self.settings, self.quota, self.metrics, occupied, uploads);
        let stop = if !self.online() {
            Some("offline")
        } else if self.rotation.is_some() {
            Some("credential_rotation")
        } else if self.disk_retry.is_some() {
            Some("disk")
        } else if self.inventory["browserReady"] == false {
            Some("browser_unavailable")
        } else if self.paused {
            Some("paused")
        } else if records.iter().any(|r| r.phase == "QUARANTINED") {
            Some("stop_unconfirmed")
        } else if records
            .iter()
            .any(|r| r.phase == "SETTLING" && r.package.is_some())
        {
            // Keep intake paused until the local report is durable. The journal
            // retains the occupied slot and this gate across process restarts.
            Some("disk")
        } else {
            None
        };
        // A quota reduction does not revoke an attempt already in progress. Saturate at zero until
        // enough attempts have released their reservations.
        let available = if stop.is_some() {
            0
        } else {
            effective.saturating_sub(occupied)
        };
        let reason = stop
            .or_else(|| (effective < self.settings.limit || available == 0).then_some(resource));
        (effective, available, reason)
    }

    // Presence updates are serialized per profile. Consume the previous response before scheduling
    // another probe so an older response cannot overwrite newer browser or credential settings.
    async fn refresh(&mut self) -> Result<()> {
        let now = Instant::now();
        if self.presence.as_ref().is_some_and(|p| p.is_finished()) {
            let response = self.presence.take().unwrap().await?;
            if let Err(error) = &response
                && matches!(
                    error.downcast_ref::<Rejection>(),
                    Some(Rejection(401 | 403 | 409, _))
                )
            {
                anyhow::bail!("device instance ownership lost");
            }
            if let Ok(p) = response {
                ensure!(
                    p.runtime_id == self.rt.device
                        && p.workspace_id == self.workspace
                        && p.session_epoch == self.rt.epoch,
                    "runtime session changed"
                );
                // Only a successful presence reply describes the active generation after a proposal.
                // Local persistence of a replacement token alone cannot confirm that the server
                // activated it.
                self.rotation = p.rotation()?;
                self.awaiting_confirmation = false;
                self.last_seen = now;
                self.quota = p.quota;
                if let Some(headless) = p.headless {
                    self.rt.headless = headless;
                    self.inventory["headless"] = json!(headless);
                }
                self.inventory["browserReady"] = json!(p.browser_ready);
            }
        }
        if self.presence.is_none() && now >= self.next_presence && !self.rt.api.revoked() {
            let api = self.rt.api.clone();
            self.presence = Some(tokio::spawn(async move { api.presence().await }));
            if self.rotation.is_none()
                && self.offline_upload.as_ref().is_none_or(|p| p.is_finished())
            {
                if let Some(task) = self.offline_upload.take()
                    && !matches!(task.await, Ok(Ok(())))
                {
                    tracing::warn!(target:"veriq.runtime",source="agent",event="offline.retry");
                }
                self.offline_upload =
                    Some(tokio::spawn(offline::sync(self.rt.for_attempt(), None)));
            }
            self.next_presence = now + Duration::from_secs(5);
        }
        Ok(())
    }

    // Process one completed network call without blocking the intake loop on a slow server. The durable
    // reservation remains authoritative until a definite response is registered in the journal.
    async fn poll_claim(&mut self) -> Result<()> {
        if !self
            .in_flight
            .as_ref()
            .is_some_and(|(_, h)| h.is_finished())
        {
            return Ok(());
        }
        let (request, handle) = self.in_flight.take().unwrap();
        let jitter = Duration::from_millis(Uuid::new_v4().as_u128() as u64 % 500);
        match handle.await? {
            Err(error) => {
                // Honor a server-specified delay without shortening an existing disk or admission
                // backoff. Preserve the pending request so the next call can recover its original
                // receipt.
                let delay = error
                    .downcast_ref::<Rejection>()
                    .and_then(|r| r.1)
                    .unwrap_or(Duration::from_secs(2));
                self.next_claim = self.next_claim.max(Instant::now() + delay + jitter);
            }
            Ok(None) => {
                // An explicit empty decision consumes this idempotency key. Remove the pending
                // reservation before generating a different request to discover future work.
                self.rt.db.register(&request, None).await?;
                // One coordinator backs off for the device. Pending claims retain
                // their UUID, retry policy and deadline on ambiguous responses.
                self.next_claim = self
                    .next_claim
                    .max(Instant::now() + Duration::from_secs(self.idle_backoff) + jitter);
                self.idle_backoff = (self.idle_backoff * 2).min(4);
            }
            Ok(Some(a)) => {
                self.idle_backoff = 1;
                let id = a.attempt_id;
                ensure!(
                    !a.lease_token.is_empty() && a.fencing_token.parse::<u64>()? > 0,
                    "incomplete claim"
                );
                // Persist the lease secret before registering an executable assignment. A crash earlier
                // leaves the durable request available for exact replay. A registered assignment must
                // have its key available for recovery.
                let path = profile::key(&self.rt.root, id);
                let token = a.lease_token.clone();
                tokio::task::spawn_blocking(move || profile::persist(&path, &token)).await??;
                self.rt.db.register(&request, Some(&a)).await?;
                let (cancel, rx) = watch::channel(false);
                self.executing.insert(
                    id,
                    (
                        cancel,
                        tokio::spawn(
                            executor::execute(
                                Runtime {
                                    // Recover the display mode from the exact request accepted for this
                                    // attempt. A presence update may have changed the device preference
                                    // while the claim was in flight.
                                    headless: serde_json::from_str::<serde_json::Value>(&request)?
                                        ["capabilities"]["headless"]
                                        .as_bool()
                                        .context("claim mode")?,
                                    ..self.rt.for_attempt()
                                },
                                a,
                                rx,
                                None,
                            ),
                        ),
                    ),
                );
            }
        }
        Ok(())
    }

    // Join completed tasks before consulting the journal. A failed join and an unsuccessful remote
    // commit are different observations. Let durable state determine what still needs recovery.
    async fn supervise(&mut self) -> Result<()> {
        let done: Vec<_> = self
            .executing
            .iter()
            .filter(|(_, (_, h))| h.is_finished())
            .map(|(&id, _)| id)
            .collect();
        for id in done {
            if !matches!(self.executing.remove(&id).unwrap().1.await, Ok(Ok(()))) {
                tracing::warn!(target:"veriq.runtime",source="agent",event="attempt.interrupted",attempt=%id);
            }
        }
        let done: Vec<_> = self
            .settling
            .iter()
            .filter(|(_, h)| h.is_finished())
            .map(|(&id, _)| id)
            .collect();
        for id in done {
            if !matches!(self.settling.remove(&id).unwrap().await, Ok(Ok(()))) {
                tracing::warn!(target:"veriq.runtime",source="agent",event="attempt.retry",attempt=%id);
                self.retry
                    .insert(id, Instant::now() + Duration::from_secs(2));
            }
        }
        let active = self.rt.db.active().await?;
        // A failed commit acknowledgement may still leave a fully closed attempt.
        if active.is_empty() {
            self.retry.clear();
        }
        for record in active {
            let a = record.assignment()?;
            let id = a.attempt_id;
            // The task maps guard against two local owners of an attempt. A completed task can leave
            // durable work behind, but recovery must wait until its handle has been removed.
            if self.executing.contains_key(&id)
                || self.settling.contains_key(&id)
                || self.retry.get(&id).is_some_and(|&t| t > Instant::now())
            {
                continue;
            }
            self.retry.remove(&id);
            // An unresolved execution must establish a safe stop before it can be treated as a
            // transfer. Failure to recover it holds the slot in quarantine instead of scheduling
            // another execution.
            if record.phase != "SETTLING" {
                if executor::recover(&self.rt, &record, &a).await.is_err() {
                    self.rt.db.quarantine(id).await?;
                    self.retry
                        .insert(id, Instant::now() + Duration::from_secs(2));
                }
            } else if record.package.is_some() {
                // Offline reports are published locally before later synchronization. A conflicting
                // report is preserved for inspection and must never be silently replaced by a retry.
                match offline::export(&self.rt, &a, &record).await {
                    Err(error) if journal::is_full(&error) => {
                        let deadline = self.back_off_disk();
                        self.retry.insert(id, deadline);
                    }
                    Err(error) if error.is::<offline::ReportConflict>() => {
                        // An operator can preserve and move the conflicting file.
                        // Keep other execution handles and their renewal loops alive.
                        tracing::warn!(target:"veriq.runtime",
                            source="agent",event="offline.report_conflict",attempt=%id);
                        self.retry
                            .insert(id, Instant::now() + Duration::from_secs(30));
                    }
                    result => ensure!(result?, "missing offline assignment"),
                }
            } else if self.settling.len() < self.settings.transfers as usize && self.online() {
                // Limit concurrent evidence transfers separately from browser execution. A released
                // slot can coexist with pending uploads, and a slow upload must not hold the
                // coordinator inside this tick.
                self.settling.insert(
                    id,
                    tokio::spawn(executor::settle(self.rt.for_attempt(), record, a)),
                );
            }
        }
        Ok(())
    }
    fn back_off_disk(&mut self) -> Instant {
        // Keep IPC, renewals and already-running work alive. A pending
        // claim remains durable for exact replay after space returns.
        if self.disk_retry.is_none() {
            tracing::warn!(target:"veriq.runtime",source="agent",event="journal.full");
        }
        let deadline = Instant::now() + Duration::from_secs(30);
        self.disk_retry = Some(deadline);
        self.next_claim = self.next_claim.max(deadline);
        // Invalidate the fast path even if the failing write appeared to target an empty journal. After
        // disk space recovers the next tick must inspect SQLite before admitting another claim.
        self.journal_empty = false;
        deadline
    }
    async fn tick_with_disk_backoff(&mut self) -> Result<()> {
        if self.disk_retry.is_some_and(|until| Instant::now() >= until) {
            self.disk_retry = None;
        }
        match self.tick().await {
            Err(error) if journal::is_full(&error) => {
                self.back_off_disk();
                Ok(())
            }
            result => result,
        }
    }

    async fn tick(&mut self) -> Result<()> {
        self.refresh().await?;
        self.usage.poll();
        // Only this coordinator can reserve a slot. After a confirmed empty
        // journal, there is no change to poll during backoff. IPC and presence
        // stay live, and the first tick after restart always reads SQLite.
        if self.journal_empty
            && self.in_flight.is_none()
            && self.next_claim > Instant::now()
            && self.sampled.elapsed() < Duration::from_secs(1)
        {
            return Ok(());
        }
        self.poll_claim().await?;
        self.supervise().await?;
        let records = self.rt.db.active().await?;
        let pending = self.rt.db.pending().await?;
        self.journal_empty = records.is_empty()
            && pending.is_none()
            && self.executing.is_empty()
            && self.settling.is_empty();
        if self.sampled.elapsed() >= Duration::from_secs(1) {
            let root = self.rt.root.clone();
            let prev = self.metrics;
            self.metrics =
                tokio::task::spawn_blocking(move || Metrics::read(&root, prev)).await??;
            self.usage.schedule(&records);
            self.sampled = Instant::now();
            self.pressure.observe(
                self.metrics,
                self.sampled,
                &self.settings,
                records.iter().filter(|r| !r.released).count() as u32,
            );
        }
        // Drain before swapping versions. A pending claim still needs its
        // original request ID and must be reconciled even when rotation is due.
        if let Some(state) = &self.rotation
            && self.journal_empty
            && self.in_flight.is_none()
        {
            if !self.awaiting_confirmation
                && self.online()
                && self.presence.is_none()
                && self
                    .offline_upload
                    .as_ref()
                    .is_none_or(|task| task.is_finished())
            {
                let result = self
                    .rt
                    .api
                    .rotate(self.rt.device, &self.rt.epoch, state)
                    .await;
                // Suppress a second proposal until presence has resolved the first one. This applies
                // even on an error because a transport failure cannot establish whether the server
                // committed the new revision.
                self.awaiting_confirmation = true;
                self.next_presence = Instant::now();
                if result.is_err() {
                    // Re-read the server revision before proposing again. If
                    // local persistence was ambiguous restart from durable state.
                    self.rt.api.verify_local_token().await?;
                    self.next_presence += Duration::from_secs(3);
                    tracing::warn!(target:"veriq.runtime",source="agent",event="credential.retry");
                }
            }
            return Ok(());
        }
        if self.in_flight.is_some() || self.next_claim > Instant::now() || !self.online() {
            return Ok(());
        }
        // Apply capacity limits when creating work. An existing reservation needs its original decision
        // even if a pause, quota reduction or credential rotation now prohibits fresh intake.
        let request = if let Some((_, request)) = pending {
            // Never rewrite a pending claim under a fresh request UUID or session.
            let body: serde_json::Value = serde_json::from_str(&request)?;
            ensure!(
                body["sessionEpoch"] == self.rt.epoch && body["runtimeId"] == json!(self.rt.device),
                "pending session mismatch"
            );
            ensure!(
                body["capabilities"]["isolation"] == self.inventory["isolation"],
                "pending isolation mismatch"
            );
            request
        } else {
            let (effective, available, _) = self.capacity(&records, false);
            if available == 0 {
                return Ok(());
            }
            let slot = (1..=effective)
                .find(|&n| records.iter().all(|r| r.released || r.slot != n))
                .context("no slot")?;
            let request = json!({"requestId":Uuid::new_v4(),"runtimeId":self.rt.device,
            "sessionEpoch":self.rt.epoch,"availableSlots":available,"capabilities":{
                "os":env::consts::OS,"arch":env::consts::ARCH,"engineId":ENGINE,
                "headless":self.rt.headless,"isolation":self.inventory["isolation"],"editorProtocol":2
            }})
            .to_string();
            // Commit the slot and serialized request before sending. A restart after this point has
            // enough information to ask the server about the same decision instead of competing for a
            // second slot.
            self.rt.db.reserve(slot, &request).await?;
            request
        };
        let api = self.rt.api.clone();
        self.in_flight = Some((
            request.clone(),
            tokio::spawn(async move { api.claim(request).await }),
        ));
        Ok(())
    }

    async fn serve(
        &mut self,
        mut commands: tokio::sync::mpsc::Receiver<ipc::Call>,
        mut stop: std::pin::Pin<&mut impl std::future::Future<Output = ()>>,
    ) -> Result<Option<ipc::Stop>> {
        let mut timer = tokio::time::interval(Duration::from_millis(200));
        // Skip overdue ticks after a slow storage operation. Replaying a backlog of timer events would
        // produce a burst of admission checks without any new information.
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        tracing::info!(target:"veriq.runtime",source="agent",event="agent.started");
        loop {
            tokio::select! {
                _=stop.as_mut()=>break,
                command=commands.recv()=>{
                    if let Some(receipt)=self.dispatch(command.context("IPC unavailable")?).await {
                        return Ok(Some(receipt));
                    }
                },
                _=timer.tick()=>self.tick_with_disk_backoff().await?,
            }
        }
        Ok(None)
    }
    // Close intake first, notify each running attempt through its own cancellation channel, then allow
    // bounded time for stop evidence and settlement. The local timeout never proves that an external
    // process exited. Unresolved records remain available to the next owner.
    async fn shutdown(&mut self) {
        // A late reply cannot start another execution. Keep the durable pending
        // claim for reconciliation with the same request id on the next boot.
        if let Some((_, task)) = self.in_flight.take() {
            task.abort();
        }
        for (cancel, _) in self.executing.values() {
            cancel.send_replace(true);
        }
        let _ = tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                if self.supervise().await.is_err() {
                    break;
                }
                if self.executing.is_empty()
                    && self.settling.is_empty()
                    && self
                        .rt
                        .db
                        .active()
                        .await
                        .is_ok_and(|records| records.iter().all(|r| r.phase == "QUARANTINED"))
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        })
        .await;
        #[cfg(unix)]
        let _ = std::fs::remove_file(self.rt.root.join("agent.sock"));
    }
}

/// Own a single profile from startup through final receipt delivery. The profile lock spans offline
/// execution as well as the online coordinator, including journal recovery and background cleanup.
/// A signed package follows the offline path before service credentials are loaded. Managed execution
/// requires the online Linux supervisor probe. Neither path may silently fall back to the other when a
/// required provider is missing.
/// The online path can expose read-only IPC while it waits for registration. Accepting commands and
/// admitting work have different prerequisites. A paused desktop start must recover earlier attempts
/// before the host allows fresh claims.
pub async fn run() -> Result<()> {
    let root = PathBuf::from(env::var("VERIQ_PROFILE")?);
    let _guard = profile::lock(&root)?;
    #[cfg(target_os = "linux")]
    let isolation = tokio::task::spawn_blocking(veriq_platform_native::isolation).await??;
    #[cfg(not(target_os = "linux"))]
    let isolation = "L1";
    let managed = env::var_os("VERIQ_ISOLATION").is_some()
        || env::var_os("VERIQ_DOCKER_SOCKET").is_some()
        || env::var_os("VERIQ_EXECUTOR_IMAGE").is_some();
    ensure!(
        !managed
            || (cfg!(target_os = "linux")
                && isolation == "L1"
                && env::var_os("VERIQ_OFFLINE_PACKAGE").is_none()),
        "managed execution requires an online Linux profile"
    );
    let db = Journal::open(&root).await?;
    if let Some(path) = env::var_os("VERIQ_OFFLINE_PACKAGE") {
        return offline::run(root, db, PathBuf::from(path)).await;
    }
    let retention = journal::cleanup::configured()?;
    let token = profile::token()?;
    let api = Api::new(env::var("VERIQ_SERVER")?, token)?;
    let user = env::var("VERIQ_USER").unwrap_or_else(|_| "local".into());
    ensure!(!user.trim().is_empty(), "missing local user");
    // A restarted profile serves read-only IPC before acquiring the owner lease.
    // Handle termination throughout registration without settling the previous owner's work.
    #[cfg(unix)]
    let mut signal = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    #[cfg(windows)]
    let mut signal = tokio::signal::windows::ctrl_break()?;
    let stop = async {
        tokio::select! {
            _ = signal.recv() => {},
            _ = tokio::signal::ctrl_c() => {},
        }
    };
    tokio::pin!(stop);
    let mut snapshots = ipc::Versions::open(&db).await?;
    let (presence, commands) = tokio::select! {
        biased;
        _ = &mut stop => {
            #[cfg(unix)]
            let _ = std::fs::remove_file(root.join("agent.sock"));
            return Ok(());
        }
        result = ipc::register(&db, &root, &api, &user, &mut snapshots) => result?,
    };
    let supervisor = env::var_os("VERIQ_SUPERVISOR")
        .map(PathBuf::from)
        .unwrap_or(env::current_exe()?.with_file_name(SUPERVISOR))
        .canonicalize()
        .context("missing supervisor")?;
    // Scope persisted policy by the full server, workspace, runtime and user binding. Reusing only a
    // directory name across accounts could otherwise carry over a pause decision or local capacity
    // limit.
    let binding = json!([api.server, presence.workspace_id, presence.runtime_id, user]).to_string();
    let limit = env::var("VERIQ_LIMIT")
        .unwrap_or_else(|_| "1".into())
        .parse()?;
    let (mut settings, mut paused) = db.policy(&binding, limit).await?;
    // A desktop restart must recover outstanding work, but cannot take new
    // claims until the host has revalidated the session and sent resume.
    if env::var_os("VERIQ_START_PAUSED").is_some() && !paused {
        settings.revision = settings
            .revision
            .checked_add(1)
            .context("settings revision overflow")?;
        paused = true;
        db.update(&binding, &settings, paused).await?;
    }
    let metrics = Metrics::read(&root, Metrics::default())?;
    let rotation = presence.rotation()?;
    let rt = Runtime {
        headless: presence
            .headless
            .unwrap_or_else(inventory::default_headless),
        api,
        device: presence.runtime_id,
        epoch: presence.session_epoch,
        root,
        db,
        supervisor,
    };
    let isolation = if managed {
        let level = env::var("VERIQ_ISOLATION")?;
        ensure!(
            matches!(level.as_str(), "L3" | "L4"),
            "unsupported isolation"
        );
        let mut probe = tokio::process::Command::new(&rt.supervisor);
        probe
            .env_clear()
            .arg("--probe-isolation")
            .kill_on_drop(true);
        executor::sandbox_env(&mut probe);
        let response = tokio::time::timeout(Duration::from_secs(10), probe.output()).await??;
        ensure!(
            response.status.success()
                && serde_json::from_slice::<serde_json::Value>(&response.stdout)?["isolation"]
                    == level,
            "isolation provider unavailable"
        );
        level
    } else {
        isolation.to_owned()
    };
    // A launch probe can exceed the IPC response budget. Warm the local
    // shell before accepting commands, including on a headed online device.
    if !managed {
        inventory::verify_headless().await;
    }
    let mut inventory = inventory::inspect(&rt.db, &rt.supervisor).await?;
    inventory["isolation"] = json!(isolation);
    inventory["headless"] = json!(rt.headless);
    inventory["browserReady"] = json!(presence.browser_ready);
    let now = Instant::now();
    let mut agent = Coordinator {
        snapshots,
        inventory,
        rt,
        user,
        binding,
        workspace: presence.workspace_id,
        settings,
        paused,
        metrics,
        sampled: now,
        usage: usage::Sampler::default(),
        pressure: Pressure::default(),
        executing: HashMap::new(),
        settling: HashMap::new(),
        retry: HashMap::new(),
        in_flight: None,
        next_claim: now,
        disk_retry: None,
        idle_backoff: 1,
        journal_empty: false,
        presence: None,
        rotation,
        awaiting_confirmation: false,
        next_presence: now + Duration::from_secs(5),
        last_seen: now,
        quota: presence.quota,
        offline_upload: None,
        pruning: None,
    };
    let cleanup = retention
        .map(|days| journal::cleanup::start(agent.rt.db.clone(), agent.rt.root.clone(), days));
    // Keep the service result until cleanup completes. Even an error leaving the command loop must
    // trigger per-attempt shutdown and join maintenance work before the profile lock is dropped.
    let result = agent.serve(commands, stop).await;
    let cleanup = cleanup.map(|(stop, task)| {
        let _ = stop.send(());
        task
    });
    agent.shutdown().await;
    if let Some(task) = agent.pruning.take() {
        task.await?;
    }
    if let Some(task) = cleanup {
        task.await?;
    }
    if let Some(receipt) = result? {
        receipt.finish(&agent).await;
    }
    Ok(())
}
