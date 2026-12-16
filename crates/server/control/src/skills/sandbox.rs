//! Opt-in gVisor runner. No host mounts, ambient credentials, network or shell.
use super::*;
use std::process::Stdio;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};
const UNAVAILABLE: Fault = Fault(503, "SKILL_SANDBOX_UNAVAILABLE");
pub(super) async fn run(script: &str, code: &[u8], input: &str) -> Result<String> {
    let owned = (script.to_owned(), code.to_owned(), input.to_owned());
    // The timeout and container cleanup must outlive an interrupted HTTP request.
    tokio::spawn(async move { execute(&owned.0, &owned.1, &owned.2).await })
        .await
        .map_err(|_| UNAVAILABLE)?
}
async fn execute(script: &str, code: &[u8], input: &str) -> Result<String> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let _guard = SLOTS.try_acquire().map_err(|_| BUSY)?;
    let image = std::env::var("VERIQ_SKILL_IMAGE").map_err(|_| UNAVAILABLE)?;
    checked(
        image.split_once("@sha256:").is_some_and(|(name, hash)| {
            !name.starts_with('-')
                && !name.is_empty()
                && hash.len() == 64
                && hash.bytes().all(|c| c.is_ascii_hexdigit())
        }),
        UNAVAILABLE,
    )?;
    let name = format!("veriq-skill-{}", id());
    let py = script.ends_with(".py");
    let mut cmd = Command::new("docker");
    cmd.args([
        "run",
        "--pull=never",
        "--rm",
        "-i",
        "--runtime=runsc",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=32",
        "--memory=192m",
        "--memory-swap=192m",
        "--cpus=0.5",
        "--user=65534:65534",
        "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m",
        "--workdir=/tmp",
        "--log-driver=none",
        "--name",
        &name,
        "--entrypoint",
        if py { "python3" } else { "node" },
        &image,
    ]);
    if py {
        cmd.args(["-I", "-B", "-"]);
    } else {
        cmd.arg(if script.ends_with(".mjs") {
            "--input-type=module"
        } else {
            "--input-type=commonjs"
        })
        .arg("-");
    }
    // Prefix the stdin script with a constant JSON literal to avoid exposing data in argv.
    let literal = serde_json::to_string(input).map_err(|_| INVALID)?;
    let prefix = if py {
        format!("VERIQ_INPUT={literal}\n")
    } else {
        format!("const VERIQ_INPUT={literal};\n")
    };
    let mut child = cmd
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| UNAVAILABLE)?;
    let task = async {
        let mut stdin = child.stdin.take().ok_or(BUSY)?;
        stdin.write_all(prefix.as_bytes()).await.map_err(|_| BUSY)?;
        stdin.write_all(code).await.map_err(|_| BUSY)?;
        drop(stdin);
        let mut output = Vec::new();
        child
            .stdout
            .take()
            .ok_or(BUSY)?
            .take(65537)
            .read_to_end(&mut output)
            .await
            .map_err(|_| BUSY)?;
        checked(output.len() <= 65536, INVALID)?;
        checked(
            child.wait().await.map_err(|_| BUSY)?.success(),
            Fault(422, "SKILL_EXECUTION_FAILED"),
        )?;
        String::from_utf8(output).map_err(|_| INVALID)
    };
    let result = tokio::time::timeout(Duration::from_secs(15), task)
        .await
        .unwrap_or(Err(Fault(408, "SKILL_TIMEOUT")));
    if result.is_err() {
        let _ = child.kill().await;
        let _ = tokio::time::timeout(
            Duration::from_secs(5),
            Command::new("docker")
                .args(["rm", "-f", &name])
                .kill_on_drop(true)
                .output(),
        )
        .await;
    }
    result
}
