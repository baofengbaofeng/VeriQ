//! Opt-in gVisor runner. No host mounts, ambient credentials, network or shell.
use super::*;
use std::process::Stdio;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};
const UNAVAILABLE: Fault = Fault(503, "SKILL_SANDBOX_UNAVAILABLE");
/// Execute one skill with owned inputs. Dropping the HTTP waiter detaches the task so the timeout and
/// cleanup logic can continue independently of the client connection.
pub(super) async fn run(script: &str, code: &[u8], input: &str) -> Result<String> {
    let owned = (script.to_owned(), code.to_owned(), input.to_owned());
    // The timeout and container cleanup must outlive an interrupted HTTP request.
    tokio::spawn(async move { execute(&owned.0, &owned.1, &owned.2).await })
        .await
        .map_err(|_| UNAVAILABLE)?
}
/// Admit only a locally available, currently approved skill image. Keep the slot across admission,
/// execution and any cleanup attempt so slow failures also count against process capacity.
async fn execute(script: &str, code: &[u8], input: &str) -> Result<String> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let _guard = SLOTS.try_acquire().map_err(|_| BUSY)?;
    let image = std::env::var("VERIQ_SKILL_IMAGE").map_err(|_| UNAVAILABLE)?;
    // Validate the immutable repository digest and both host approvals on every new invocation.
    let candidate = image.clone();
    let approved =
        tokio::task::spawn_blocking(move || veriq_crypto::approved_image("skill", &candidate))
            .await
            .map_err(|_| UNAVAILABLE)?;
    checked(approved, UNAVAILABLE)?;
    // Generate the engine name on the host. Cleanup must identify this invocation even when the CLI
    // fails before returning a container identifier.
    let name = format!("veriq-skill-{}", id());
    let py = script.ends_with(".py");
    // Keep the interpreter selection under server control. The user script goes over stdin, with no
    // shell command string, host directory mount or network dependency during startup.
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
        // Isolated mode ignores Python environment customizations. Suppress bytecode writes because the
        // image is read-only and scratch space is reserved for this invocation.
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
        // Both interpreters consume the program until EOF. Holding the write side while waiting for
        // output would leave the interpreter waiting for more source.
        drop(stdin);
        // Read one byte beyond the response budget so an oversized result cannot be reported as a
        // successful truncated string. Validate process status before accepting even well-formed UTF-8.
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
    // Use one deadline for writing the program, receiving output and waiting for exit. A process that
    // prints early but never exits must still time out.
    let result = tokio::time::timeout(Duration::from_secs(15), task)
        .await
        .unwrap_or(Err(Fault(408, "SKILL_TIMEOUT")));
    if result.is_err() {
        // Stopping the local Docker client may leave a remote container running. Attempt bounded
        // removal by the host-generated name and preserve the original execution error.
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "checks fail-closed defaults, or real runsc isolation with a pinned Python VERIQ_SKILL_IMAGE"]
    async fn unconfigured_runner_denies_or_python_has_isolated_scratch() {
        // Without a provisioned image this test exercises the denial path only. Checking scratch
        // isolation across invocations requires an approved image and a working runtime.
        if std::env::var_os("VERIQ_SKILL_IMAGE").is_none() {
            assert!(matches!(
                run("scripts/check.py", b"print(1)", "").await,
                Err(Fault(503, "SKILL_SANDBOX_UNAVAILABLE"))
            ));
            return;
        }
        let script = br#"
import os, socket
assert VERIQ_INPUT == "example"
assert os.getuid() == 65534
assert not any(k.startswith('VERIQ_') for k in os.environ)
assert all(name == 'lo' for _, name in socket.if_nameindex())
assert not os.path.exists('/var/run/docker.sock')
assert not os.path.exists('/workspace/VeriQ')
assert os.statvfs('/').f_flag & os.ST_RDONLY
assert os.getcwd() == '/tmp'
assert not os.path.exists('previous_invocation')
with open('previous_invocation', 'w') as out:
    out.write('only here')
print("isolated")
"#;
        for _ in 0..2 {
            let output = run("scripts/check.py", script, "example").await.unwrap();
            assert_eq!(output, "isolated\n");
        }
    }
}
