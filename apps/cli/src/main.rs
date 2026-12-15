//! Browser-independent client. No credentials on the command line or stdout.
mod enroll;
use anyhow::{Context, Result, ensure};
use clap::{Parser, Subcommand};
use serde_json::{Value, json};
use std::{env, path::PathBuf, time::Duration};
use uuid::Uuid;
#[derive(Parser)]
#[command(version, about = "VeriQ workspace and local device control")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}
#[derive(Subcommand)]
enum Command {
    /// Read a single-use service enrollment token from stdin. Create VERIQ_TOKEN_FILE.
    Enroll {
        #[arg(long)]
        name: String,
        #[arg(long)]
        share_with_workspace: bool,
    },
    /// Use VERIQ_EMPLOYEE_TOKEN_FILE or a scoped CI credential.
    Me,
    Devices {
        #[arg(long, default_value_t = 1)]
        page: u32,
    },
    Publish {
        title: String,
        source: PathBuf,
        #[arg(long)]
        request_id: Option<Uuid>,
    },
    /// Submit an exact saved case revision and its immutable dependencies.
    PublishCase {
        version: Uuid,
        #[arg(long)]
        request_id: Uuid,
    },
    /// List pending publication requests as a workspace administrator.
    Reviews {
        #[arg(long, default_value_t = 1)]
        page: u32,
        #[arg(long, default_value_t = 25,value_parser=clap::value_parser!(u8).range(1..=100))]
        size: u8,
    },
    /// Decide on the full input digest returned by the compilation command.
    Review {
        compilation: Uuid,
        decision: ReviewDecision,
        #[arg(long)]
        sha256: String,
        #[arg(long)]
        request_id: Uuid,
    },
    Compilation {
        id: Uuid,
    },
    /// Export a signed, self-contained publication to a new private file.
    OfflinePackage {
        publication: Uuid,
        runtime: Uuid,
        output: PathBuf,
        #[arg(long)]
        request_id: Uuid,
        #[arg(long, default_value_t = 3600)]
        valid_seconds: u32,
    },
    /// Retrieve this employee's offline package status and imported report.
    OfflineReport {
        package: Uuid,
    },
    Run {
        #[arg(long)]
        debug: bool,
        publication: Uuid,
        matrix: PathBuf,
        #[arg(long)]
        request_id: Uuid,
    },
    Poll {
        run: Uuid,
        #[arg(long, default_value_t = 1)]
        page: u32,
    },
    /// Print the sanitized run summary. With --require-pass, fail unless the CI gate passes.
    CiReport {
        run: Uuid,
        #[arg(long)]
        require_pass: bool,
    },
    /// Read a report page. Continue from nextCursor while hasMore is true.
    Report {
        attempt: Uuid,
        #[arg(long, default_value_t = 0)]
        after: u64,
        #[arg(long,default_value_t=100,value_parser=clap::value_parser!(u8).range(1..=100))]
        limit: u8,
    },
    Cancel {
        attempt: Uuid,
        fence: u64,
    },
    Retry {
        attempt: Uuid,
        fence: u64,
    },
    /// Agent IPC scoped by VERIQ_PROFILE, VERIQ_USER, VERIQ_DEVICE, VERIQ_WORKSPACE.
    Local {
        #[command(subcommand)]
        command: Local,
    },
}
#[derive(Clone, Copy, clap::ValueEnum)]
enum ReviewDecision {
    Approve,
    Reject,
}
#[derive(Subcommand)]
enum Local {
    Status,
    Pause,
    Resume,
    Cancel {
        attempt: Uuid,
        slot: u32,
        generation: u64,
        state: String,
    },
    Configure {
        settings: PathBuf,
    },
}
fn workspace() -> Result<Uuid> {
    Ok(env::var("VERIQ_WORKSPACE")?.parse()?)
}
fn input(path: PathBuf) -> Result<Value> {
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}
async fn local(op: Local) -> Result<Value> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    #[cfg(unix)]
    use tokio::net::UnixStream;
    let dir = PathBuf::from(env::var("VERIQ_PROFILE")?);
    #[cfg(windows)]
    let (mut socket, nonce) = veriq_platform_native::ipc_connect(&dir)?;
    #[cfg(unix)]
    let (mut socket, nonce) = {
        let uid = rustix::process::geteuid().as_raw();
        let m = dir.symlink_metadata()?;
        ensure!(
            m.is_dir() && m.uid() == uid && m.mode() & 0o077 == 0,
            "Insecure profile"
        );
        let socket = UnixStream::connect(dir.join("agent.sock")).await?;
        ensure!(socket.peer_cred()?.uid() == uid, "Invalid peer");
        (socket, std::fs::read_to_string(dir.join("nonce"))?)
    };
    let mut data = match op {
        Local::Status => json!({"op":"status"}),
        Local::Pause => json!({"op":"pause"}),
        Local::Resume => json!({"op":"resume"}),
        Local::Configure { settings } => json!({"op":"configure","settings":input(settings)?}),
        Local::Cancel {
            attempt,
            slot,
            generation,
            state,
        } => {
            json!({"op":"cancel","attempt":attempt,"slot":slot,"generation":generation,"state":state})
        }
    };
    let id = Uuid::new_v4();
    data["nonce"] = json!(nonce.trim());
    data["id"] = json!(id);
    data["v"] = json!(1);
    data["user"] = json!(env::var("VERIQ_USER").unwrap_or_else(|_| "local".into()));
    data["workspace"] = json!(workspace()?);
    data["device"] = json!(env::var("VERIQ_DEVICE")?);
    let wire = format!("{data}\n");
    ensure!(wire.len() <= 65536, "Oversize IPC frame");
    socket.write_all(wire.as_bytes()).await?;
    let mut reply = String::new();
    BufReader::new(socket)
        .take(65536)
        .read_line(&mut reply)
        .await?;
    let out: Value = serde_json::from_str(&reply)?;
    ensure!(
        out["v"] == 1 && out["id"] == json!(id) && out["ok"] == true,
        "Agent rejected command"
    );
    Ok(out["data"].clone())
}
fn origin() -> Result<reqwest::Url> {
    let url = reqwest::Url::parse(&env::var("VERIQ_SERVER")?)?;
    ensure!(
        url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
            && (url.scheme() == "https"
                || url.scheme() == "http" && url.host_str() == Some("127.0.0.1")),
        "Use HTTPS or loopback HTTP"
    );
    Ok(url)
}
fn client() -> Result<reqwest::Client> {
    let client = reqwest::Client::builder()
        .retry(reqwest::retry::never())
        .no_proxy()
        .pool_max_idle_per_host(2)
        .pool_idle_timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()?;
    Ok(client)
}
async fn execute(op: Command) -> Result<Value> {
    let mut export = None;
    let (route, data) = match op {
        Command::OfflinePackage {
            publication,
            runtime,
            output,
            request_id,
            valid_seconds,
        } => {
            ensure!(
                (120..=86400).contains(&valid_seconds),
                "Invalid validity period"
            );
            export = Some(output);
            (
                format!("workspaces/{}/offline-packages", workspace()?),
                Some(
                    json!({"requestId":request_id,"publicationId":publication,"runtimeId":runtime,"validSeconds":valid_seconds}),
                ),
            )
        }
        Command::OfflineReport { package } => (
            format!("workspaces/{}/offline-packages/{package}", workspace()?),
            None,
        ),
        Command::Local { command } => {
            return tokio::time::timeout(Duration::from_secs(5), local(command)).await?;
        }
        Command::Enroll {
            name,
            share_with_workspace,
        } => return enroll::run(name, share_with_workspace).await,
        Command::Me => ("me".into(), None),
        Command::CiReport { run, .. } => (
            format!("workspaces/{}/runs/{run}/ci-report", workspace()?),
            None,
        ),
        Command::Report {
            attempt,
            after,
            limit,
        } => (
            format!("reports/{attempt}?after={after}&limit={limit}"),
            None,
        ),
        Command::Devices { page } => (
            format!("workspaces/{}/devices?page={page}", workspace()?),
            None,
        ),
        Command::PublishCase {
            version,
            request_id,
        } => (
            format!("workspaces/{}/publications", workspace()?),
            Some(json!({"caseVersionId":version,"requestId":request_id})),
        ),
        Command::Reviews { page, size } => (
            format!(
                "workspaces/{}/compilations?page={page}&size={size}",
                workspace()?
            ),
            None,
        ),
        Command::Review {
            compilation,
            decision,
            sha256,
            request_id,
        } => (
            format!(
                "workspaces/{}/compilations/{compilation}/review",
                workspace()?
            ),
            Some(
                json!({"decision":match decision {ReviewDecision::Approve=>"APPROVED",ReviewDecision::Reject=>"REJECTED"},"requestId":request_id,"expectedSha256":sha256}),
            ),
        ),
        Command::Publish {
            title,
            source,
            request_id,
        } => (
            format!("workspaces/{}/publications", workspace()?),
            Some(
                json!({"title":title,"source":std::fs::read_to_string(source)?,"requestId":request_id.unwrap_or_else(Uuid::new_v4)}),
            ),
        ),
        Command::Compilation { id } => (
            format!("workspaces/{}/compilations/{id}", workspace()?),
            None,
        ),
        Command::Run {
            debug,
            publication,
            matrix,
            request_id,
        } => (
            format!("workspaces/{}/runs", workspace()?),
            Some({
                let mut body = json!({"publicationId":publication,"requestId":request_id,"matrix":input(matrix)?});
                if debug {
                    body["debug"] = json!(true);
                }
                body
            }),
        ),
        Command::Poll { run, page } => (
            format!("workspaces/{}/runs/{run}?page={page}", workspace()?),
            None,
        ),
        Command::Cancel { attempt, fence } => (
            format!("workspaces/{}/attempts/{attempt}/cancel", workspace()?),
            Some(json!({"fencingToken":fence.to_string()})),
        ),
        Command::Retry { attempt, fence } => (
            format!("workspaces/{}/attempts/{attempt}/retry", workspace()?),
            Some(json!({"fencingToken":fence.to_string()})),
        ),
    };
    let url = origin()?;
    let client = client()?;
    let target = url.join(&format!("/api/v1/{route}"))?;
    let req = if let Some(body) = data {
        client.post(target).json(&body)
    } else {
        client.get(target)
    };
    let path = PathBuf::from(env::var("VERIQ_EMPLOYEE_TOKEN_FILE")?);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let m = path.symlink_metadata()?;
        ensure!(
            m.is_file() && m.mode() & 0o077 == 0 && m.uid() == rustix::process::geteuid().as_raw(),
            "Credential must be private"
        );
    }
    let res = req
        .bearer_auth(std::fs::read_to_string(path)?.trim())
        .send()
        .await?;
    let status = res.status();
    let json: Value = res.json().await.context("invalid server response")?;
    ensure!(
        status.is_success(),
        "HTTP {} {} {}",
        status,
        json["code"],
        json["requestId"]
    );
    if let Some(file) = export {
        use std::io::Write;
        let envelope = serde_json::to_vec(&json)?;
        ensure!(
            envelope.len() <= 768 * 1024
                && json["signature"].as_str().is_some_and(|s| s.len() == 128),
            "invalid package"
        );
        let payload: Value =
            serde_json::from_str(json["payload"].as_str().context("missing package")?)?;
        let package: Uuid = serde_json::from_value(payload["packageId"].clone())?;
        let mut options = std::fs::File::options();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut output = options.open(file)?;
        output.write_all(&envelope)?;
        output.sync_all()?;
        return Ok(json!({"packageId":package,"expiresAt":payload["expiresAt"]}));
    }
    Ok(json)
}
#[tokio::main]
async fn main() -> Result<()> {
    let command = Cli::parse().command;
    let require_pass = matches!(
        command,
        Command::CiReport {
            require_pass: true,
            ..
        }
    );
    let result = execute(command).await?;
    println!("{result}");
    ensure!(
        !require_pass || result["data"]["gatePassed"] == true,
        "CI gate did not pass"
    );
    Ok(())
}
