//! Linux managed executor. One server-side sandbox per Attempt. Only the
//! transport CLI sees the Unix socket. No host path is attached to the guest.
use crate::protocol;
use anyhow::{Context, Result, ensure};
use reqwest::{Client, RequestBuilder, StatusCode};
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File},
    io::{self, Read, Write},
    os::unix::{fs::FileTypeExt, net::UnixStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::Duration,
};
use tokio::runtime::Runtime;
use veriq_platform_native as platform;

/// The HTTP authority supplies the Docker API version and Host header. The configured Unix socket
/// selects the actual engine, with proxies and redirects disabled on the client.
const API: &str = "http://localhost/v1.44";
const BIN: &str = "/opt/veriq/engines/node/bin/node";
/// Wire indices shared with the guest relay. Changing the order would route valid evidence bytes to a
/// different file even if both endpoints still recognized every filename.
const ARTIFACTS: [&str; 4] = ["screenshot.png", "trace.zip", "video.webm", "downloads.tar"];

/// Own one attempt's engine connection and any container recovered from a create request. Keep the
/// engine identity separate from the local transport PID, since the container can survive a failed CLI
/// process.
pub struct Sandbox {
    runtime: Runtime,
    client: Client,
    socket: PathBuf,
    level: String,
    driver: &'static str,
    image: String,
    id: Option<String>,
}

/// Validate the bare hexadecimal identifier returned by the engine. The configured image also carries an
/// algorithm prefix, which its caller checks separately.
fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
impl Sandbox {
    /// Resolve operator settings without creating a container. Return None only when all
    /// managed-executor settings are absent. Partial configuration or a competing platform provider must
    /// abort startup to prevent a silent change in isolation level.
    pub fn configured() -> Result<Option<Self>> {
        let Some(level) = env::var_os("VERIQ_ISOLATION") else {
            ensure!(
                env::var_os("VERIQ_EXECUTOR_IMAGE").is_none()
                    && env::var_os("VERIQ_DOCKER_SOCKET").is_none(),
                "missing isolation level"
            );
            return Ok(None);
        };
        ensure!(
            platform::isolation()? == "L1",
            "conflicting isolation providers"
        );
        let level = level
            .into_string()
            .map_err(|_| anyhow::anyhow!("invalid level"))?;
        // Map an explicit level to a known runtime. Driver availability and quota support are checked
        // against the selected engine again before launching.
        let driver = match level.as_str() {
            "L3" => "runsc",
            "L4" => "io.containerd.kata.v2",
            _ => anyhow::bail!("unsupported isolation provider"),
        };
        let image = env::var("VERIQ_EXECUTOR_IMAGE")?;
        ensure!(
            image.strip_prefix("sha256:").is_some_and(digest),
            "immutable executor image required"
        );
        let socket = PathBuf::from(env::var("VERIQ_DOCKER_SOCKET")?);
        ensure!(
            socket.is_absolute() && socket.metadata()?.file_type().is_socket(),
            "invalid engine socket"
        );
        // Use the same resolved socket path for API operations and the later interactive CLI. The
        // default Docker context may point at a completely different engine.
        let socket = socket.canonicalize()?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let client = Client::builder()
            .unix_socket(socket.clone())
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(1))
            .pool_max_idle_per_host(2)
            .pool_idle_timeout(Duration::from_secs(45))
            .timeout(Duration::from_secs(4))
            .build()?;
        Ok(Some(Self {
            level,
            driver,
            image,
            socket,
            runtime,
            client,
            id: None,
        }))
    }
    /// Require the status expected by this operation. Inspection and creation need a bounded JSON body.
    /// For deletion and absence checks only the exact status matters, so engine diagnostics never enter
    /// the execution receipt.
    fn call(&self, req: RequestBuilder, status: StatusCode) -> Result<Value> {
        self.runtime.block_on(async {
            let mut res = req.send().await?;
            ensure!(
                res.status() == status,
                "unexpected sandbox manager status {}",
                res.status()
            );
            if status != StatusCode::OK && status != StatusCode::CREATED {
                return Ok(Value::Null);
            }
            let mut data = Vec::new();
            while let Some(part) = res.chunk().await? {
                ensure!(
                    data.len() + part.len() <= protocol::MAX,
                    "manager response too large"
                );
                data.extend_from_slice(&part);
            }
            Ok(serde_json::from_slice(&data)?)
        })
    }
    /// Recheck the operator's approval, engine capabilities and locally installed image together. Report
    /// the selected isolation level only if this host could honor the required launch policy.
    pub fn probe(&self) -> Result<&str> {
        // Only new L3/L4 launches require a current image permit. Recovery must still destroy
        // an already-running container after the permit expires or the keys are rotated.
        ensure!(
            veriq_crypto::approved_image("executor", &self.image),
            "managed executor image approval unavailable"
        );
        let info = self.call(self.client.get(format!("{API}/info")), StatusCode::OK)?;
        ensure!(
            info["Runtimes"].get(self.driver).is_some(),
            "requested runtime unavailable"
        );
        ensure!(
            info["MemoryLimit"] == true && info["PidsLimit"] == true && info["CpuCfsQuota"] == true,
            "sandbox quotas unavailable"
        );
        // Reject an image that declares volumes. Such declarations can result in additional writable
        // mounts even when the requested root filesystem is read-only.
        let img = self.call(
            self.client.get(format!("{API}/images/{}/json", self.image)),
            StatusCode::OK,
        )?;
        ensure!(
            img["Id"] == self.image
                && img["Os"] == "linux"
                && img["Architecture"] == "amd64"
                && img["Config"]["Volumes"].is_null(),
            "unexpected executor image"
        );
        Ok(&self.level)
    }
    /// Construct the guest environment from fixed paths and explicit capture switches. The workspace and
    /// temporary directory are bounded in-memory filesystems. Script bytes and control frames travel
    /// over the attached stream.
    fn spec(&self) -> Value {
        let mut vars = vec![
            "HOME=/work",
            "TMPDIR=/work/tmp",
            "PLAYWRIGHT_BROWSERS_PATH=/opt/veriq/engines/browsers",
            "PATH=/opt/veriq/engines/node/bin:/usr/bin:/bin",
        ];
        for (key, item) in [
            ("VERIQ_RECORD_VIDEO", "VERIQ_RECORD_VIDEO=1"),
            ("VERIQ_RECORD_DOWNLOADS", "VERIQ_RECORD_DOWNLOADS=1"),
        ] {
            if env::var(key).as_deref() == Ok("1") {
                vars.push(item)
            }
        }
        json!({
            "Image":self.image,"Entrypoint":[BIN], "Cmd":["/opt/veriq/guest.mjs"], "Env":vars,
            "User": "65532:65532",
            "WorkingDir": "/work",
            "Tty": false,
            "AttachStdin": true,
            "AttachStdout": true,
            "AttachStderr": true,
            "OpenStdin": true,
            "StdinOnce": false,
            "NetworkDisabled":true,"Labels":{"veriq.execution":"isolated"},
            "HostConfig":{
                "Runtime": self.driver,
                "NetworkMode": "none",
                "ReadonlyRootfs": true,
                "CapDrop": ["ALL"],
                "SecurityOpt": ["no-new-privileges"],
             "Tmpfs":{"/work":"rw,nosuid,nodev,noexec,size=768m,uid=65532,gid=65532,\
                     mode=0700","/tmp":"rw,nosuid,nodev,noexec,size=128m,mode=1777"},
             "Memory":2147483648u64,"NanoCpus":1000000000,"PidsLimit":512,
             "LogConfig":{"Type":"none"},"RestartPolicy":{"Name":"no"}}
        })
    }
    /// Persist a unique recovery handle before contacting the engine. A confirmed container ID is
    /// written separately after inspecting the effective policy, allowing recovery to distinguish intent
    /// from a verified creation.
    fn create(&mut self, dir: &Path) -> Result<()> {
        let name = format!("veriq-{}", uuid::Uuid::new_v4());
        // An existing request belongs to a previous creation attempt in this directory. Refuse to
        // overwrite its recovery handle even if the previous supervisor never reported READY.
        let mut pending = File::create_new(dir.join("sandbox-request.json"))?;
        serde_json::to_writer(
            &mut pending,
            &json!({"name":name,"level":self.level,"image":self.image,"runtime":self.driver}),
        )?;
        pending.sync_all()?;
        platform::sync_dir(dir)?;
        let mut spec = self.spec();
        spec["Labels"]["veriq.owner"] = json!(name);
        // A lost create response must never lead to a second POST. The locally
        // committed random name is also a recovery handle after a host crash.
        let result = self
            .call(
                self.client
                    .post(format!("{API}/containers/create?name={name}"))
                    .timeout(Duration::from_secs(20))
                    .json(&spec),
                StatusCode::CREATED,
            )
            .and_then(|reply| {
                reply["Id"]
                    .as_str()
                    .filter(|id| digest(id))
                    .map(str::to_owned)
                    .context("missing container id")
            });
        let id = match result {
            Ok(id) => id,
            Err(error) => {
                // A timed-out create may become visible later. Only adopt an ID for cleanup when the
                // ownership label, pinned image and runtime all match. The original error still
                // prevents execution.
                for _ in 0..8 {
                    if let Ok(item) = self.call(
                        self.client.get(format!("{API}/containers/{name}/json")),
                        StatusCode::OK,
                    ) {
                        if item["Config"]["Labels"]["veriq.owner"] == name
                            && item["Image"] == self.image
                            && item["HostConfig"]["Runtime"] == self.driver
                        {
                            self.id = item["Id"]
                                .as_str()
                                .filter(|id| digest(id))
                                .map(str::to_owned);
                        }
                        break;
                    }
                    thread::sleep(Duration::from_millis(250));
                }
                return Err(error);
            }
        };
        // Retain the engine identifier before any fallible inspection or disk write. The destructor can
        // then attempt cleanup even if verification fails.
        self.id = Some(id.clone());
        let inspected = self.call(
            self.client.get(format!("{API}/containers/{id}/json")),
            StatusCode::OK,
        )?;
        // Inspect the engine's effective configuration before starting any code. Check both requested
        // mount options and realized mount types because defaults may add resources that were absent
        // from the request.
        let h = &inspected["HostConfig"];
        ensure!(
            inspected["Id"] == id
                && inspected["Image"] == self.image
                && inspected["Config"]["Labels"]["veriq.owner"] == name
                && h["Memory"] == 2147483648u64
                && h["NanoCpus"] == 1000000000
                && h["PidsLimit"] == 512
                && h["Runtime"] == self.driver
                && h["NetworkMode"] == "none"
                && h["Privileged"] == false
                && h["PidMode"] == ""
                && h["IpcMode"] == "private"
                && h["CapDrop"] == json!(["ALL"])
                && h["SecurityOpt"] == json!(["no-new-privileges"])
                && h["Tmpfs"] == spec["HostConfig"]["Tmpfs"]
                && ["Binds", "CapAdd", "Devices", "VolumesFrom"]
                    .iter()
                    .all(|key| {
                        h[*key].is_null() || h[*key].as_array().is_some_and(Vec::is_empty)
                    })
                && inspected["Config"]["Entrypoint"] == spec["Entrypoint"]
                && inspected["Config"]["Cmd"] == spec["Cmd"]
                && h["ReadonlyRootfs"] == true
                && inspected["Config"]["User"] == "65532:65532"
                && inspected["Mounts"]
                    .as_array()
                    .is_some_and(|m| m.iter().all(|v| v["Type"] == "tmpfs")),
            "container policy mismatch"
        );
        // Do not attach the transport until the verified identity and its directory entry are durable.
        // Recovery needs the exact container even if the first guest frame never arrives.
        let mut record = File::create_new(dir.join("sandbox.json"))?;
        serde_json::to_writer(
            &mut record,
            &json!({"level":self.level,"id":id,"image":self.image,"runtime":self.driver}),
        )?;
        record.sync_all()?;
        platform::sync_dir(dir)?;
        Ok(())
    }
    /// Use this entry point for a new attempt. A prior isolation probe can predate a policy change, so
    /// it cannot substitute for the launch-time check.
    pub fn start(&mut self, dir: &Path) -> Result<(Child, platform::Channel, platform::Guard)> {
        self.probe()?;
        self.launch(dir)
    }
    /// Attach the verified container to the same duplex channel used by a local Worker. The returned
    /// process and guard track the host transport. The attempt owner must separately confirm container
    /// destruction.
    fn launch(&mut self, dir: &Path) -> Result<(Child, platform::Channel, platform::Guard)> {
        self.create(dir)?;
        let mut cmd = Command::new("docker");
        // Limit what the host CLI inherits and pass the chosen socket explicitly. The guest receives
        // the environment from its creation specification.
        cmd.env_clear()
            .env("HOME", dir)
            .env("PATH", env::var_os("PATH").context("PATH unavailable")?)
            .arg("--host")
            .arg(format!("unix://{}", self.socket.display()))
            .args([
                "start",
                "--attach",
                "--interactive",
                self.id.as_deref().unwrap(),
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(if cfg!(test) {
                Stdio::inherit()
            } else {
                Stdio::null()
            });
        // Managed plans arrive in the protected start frame and have no workspace script. Encode an
        // empty script prefix for that case. Other read failures must stop the launch.
        let (script, dir) = (
            match fs::read(dir.join("workspace/test.mjs")) {
                Ok(data) => data,
                Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
                Err(e) => return Err(e.into()),
            },
            dir.to_path_buf(),
        );
        ensure!(script.len() <= protocol::MAX, "oversized script");
        let (channel, bridge) = UnixStream::pair()?;
        // A four-byte network-order length lets the guest consume exactly the script before parsing
        // control frames. This prefix is sent only once, even when the agent sends multiple commands.
        let mut prefix = Vec::with_capacity(4 + script.len());
        prefix.extend_from_slice(&(script.len() as u32).to_be_bytes());
        prefix.extend_from_slice(&script);
        let mut send = bridge.try_clone()?;
        let (mut child, _, guard) = platform::spawn(cmd)?;
        let mut input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        thread::spawn(move || {
            // Flush the script before waiting for commands. A peer can be waiting for startup progress
            // while the next write is still queued behind the first handshake.
            let mut transfer = || -> io::Result<()> {
                input.write_all(&prefix)?;
                input.flush()?;
                let mut buf = [0u8; 8192];
                loop {
                    let count = send.read(&mut buf)?;
                    if count == 0 {
                        return Ok(());
                    }
                    input.write_all(&buf[..count])?;
                    input.flush()?;
                }
            };
            let _ = transfer();
        });
        thread::spawn(move || {
            let _ = relay(output, &bridge, &dir);
            // Wake the input relay when the output stream ends or fails validation. Otherwise its
            // cloned socket could remain blocked during process drain.
            let _ = bridge.shutdown(std::net::Shutdown::Both);
        });
        Ok((child, channel, guard))
    }
    /// Bind the host's isolation level and engine identifier to the attempt. The caller may mark
    /// destruction only after confirming absence with the engine.
    pub fn record(&self, destroyed: bool) -> Value {
        json!({"id":self.id,"level":self.level,"destroyed":destroyed})
    }
    /// Force removal and then confirm that the same ID can no longer be inspected. Preserve the
    /// identifier on failure so a missing acknowledgement cannot be recorded as a successful cleanup.
    pub fn destroy(&mut self) -> Result<Value> {
        let id = self.id.as_deref().context("missing sandbox identity")?;
        self.call(
            self.client
                .delete(format!("{API}/containers/{id}?force=true&v=true")),
            StatusCode::NO_CONTENT,
        )?;
        self.call(
            self.client.get(format!("{API}/containers/{id}/json")),
            StatusCode::NOT_FOUND,
        )?;
        let record = self.record(true);
        self.id = None;
        Ok(record)
    }
}
impl Drop for Sandbox {
    /// Best-effort cleanup for early returns. Only the explicit destruction path can return a receipt to
    /// the supervisor for its durable stop proof.
    fn drop(&mut self) {
        if self.id.is_some() {
            let _ = self.destroy();
        }
    }
}

/// Read one complete network-order length field. A partial field at EOF cannot be interpreted as a
/// shorter message or as the zero marker for a file.
fn number(input: &mut impl Read) -> Result<u32> {
    let mut bytes = [0; 4];
    input.read_exact(&mut bytes)?;
    Ok(u32::from_be_bytes(bytes))
}
// Zero announces one file. Never accept a guest path or an arbitrary object
// length. Forward the original typed event only after the bytes are durable.
fn relay(mut input: impl Read, mut output: impl Write, dir: &Path) -> Result<()> {
    loop {
        let size = number(&mut input)?;
        if size == 0 {
            let mut index = [0; 1];
            input.read_exact(&mut index)?;
            let name = ARTIFACTS
                .get(index[0] as usize)
                .context("unexpected file")?;
            let length = number(&mut input)? as u64;
            ensure!(
                (1..=128 * 1024 * 1024).contains(&length),
                "invalid artifact size"
            );
            // Reserve a fixed evidence slot exclusively. A second packet for the same slot cannot
            // overwrite the first artifact, even if its length and filename would otherwise be valid.
            let mut file = File::create_new(dir.join("evidence").join(name))?;
            ensure!(
                // A bounded reader protects the next frame from being consumed as part of this object.
                // A short copy at EOF still needs an explicit failure because the copy itself can
                // return success.
                io::copy(&mut input.by_ref().take(length), &mut file)? == length,
                "truncated artifact"
            );
            file.sync_all()?;
            continue;
        }
        // Nonzero lengths carry opaque Worker frames. Preserve framing for the typed reader and keep
        // its memory bound independent of the larger allowance for streamed artifacts.
        ensure!(size <= protocol::MAX as u32, "invalid control length");
        let mut bytes = vec![0; size as usize];
        input.read_exact(&mut bytes)?;
        output.write_all(&size.to_be_bytes())?;
        output.write_all(&bytes)?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{Event, Outcome};
    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            let path = env::temp_dir().join(format!("veriq-guest-{}", uuid::Uuid::new_v4()));
            platform::directory(&path).unwrap();
            for part in ["workspace", "evidence"] {
                platform::directory(&path.join(part)).unwrap();
            }
            Self(path)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn only_fixed_evidence_slots_are_writable_once() {
        let dir = Scratch::new();
        let mut result = Vec::new();
        // Send a one-byte screenshot followed by a one-byte control payload. The relay eventually
        // encounters EOF while looking for the next header. Only the control frame should have reached
        // the receiver.
        let packet = [0, 0, 0, 0, 0, 0, 0, 0, 1, 42, 0, 0, 0, 1, 17];
        assert!(relay(&packet[..], &mut result, &dir.0).is_err());
        assert_eq!(result, [0, 0, 0, 1, 17]);
        // The first write must survive a conflicting replay. An error alone would be insufficient
        // evidence because the fixture also ends with an incomplete next header.
        let mut replaced = packet;
        replaced[9] = 29;
        assert!(relay(&replaced[..], &mut result, &dir.0).is_err());
        assert_eq!(
            fs::read(dir.0.join("evidence/screenshot.png")).unwrap(),
            [42]
        );
        assert_eq!(result.len(), 5);
        for bytes in [
            &[0u8, 0, 0, 0, 4][..],
            &[0, 0, 0, 0, 1, 255, 255, 255, 255],
            &[255, 255, 255, 255],
        ] {
            assert!(relay(bytes, &mut result, &dir.0).is_err());
        }
    }
    #[test]
    #[ignore = "requires dedicated Docker fixture and VERIQ_TEST_GUEST=1"]
    fn managed_guest_transport() {
        // No scheduling, credentials or application tasks. This fixture tests
        // the guest channel independently of the manager's quota probe.
        assert_eq!(env::var("VERIQ_TEST_GUEST").as_deref(), Ok("1"));
        let mut sandbox = Sandbox::configured().unwrap().unwrap();
        let dir = Scratch::new();
        fs::write(
            dir.0.join("workspace/test.mjs"),
            r#"export default async ({page,expect})=>{
            await page.setContent("<p>guest</p>");
            expect(await page.textContent("p")).toBe("guest");
        }"#,
        )
        .unwrap();
        let (mut child, mut pipe, _) = sandbox.launch(&dir.0).unwrap();
        let events = protocol::events(pipe.try_clone().unwrap());
        let binding = uuid::Uuid::new_v4().to_string();
        let receive = || events.recv_timeout(Duration::from_secs(30)).unwrap().event;
        protocol::send(&mut pipe, 1, "probe", &binding, json!({"type":"HELLO"})).unwrap();
        assert!(matches!(receive(), Event::Ready { .. }));
        protocol::send(
            &mut pipe,
            2,
            "probe",
            &binding,
            json!({"type":"START","data":{}}),
        )
        .unwrap();
        loop {
            let event = receive();
            eprintln!("guest {}", serde_json::to_value(&event).unwrap()["type"]);
            match event {
                Event::Completed {
                    outcome: Outcome::Passed,
                } => break,
                Event::Error { .. } | Event::Completed { .. } => {
                    panic!("guest failed: {}", serde_json::to_value(event).unwrap())
                }
                _ => (),
            }
        }
        pipe.shutdown(std::net::Shutdown::Both).unwrap();
        drop(pipe);
        let id = sandbox.record(false)["id"].clone();
        let receipt = sandbox.destroy().unwrap();
        assert_eq!(receipt["id"], id);
        assert_eq!(receipt["destroyed"], true);
        child.wait().unwrap();
        for file in ["screenshot.png", "trace.zip"] {
            assert!(dir.0.join("evidence").join(file).metadata().unwrap().len() > 0);
        }
    }
}
