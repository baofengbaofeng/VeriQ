"""Run under a clean isolated interpreter, start the installed production CLI, and verify HTTP routes.

The standalone probe imports no repository modules, so packaging defects that a development checkout implicitly fills
in can be exposed. The process environment has no executable search path for Node, pnpm, or Chrome. Package files are
made read-only, and artifact and state directories use an independent temporary data root. A static startup scenario
with no external dependencies distinguishes service liveness from business readiness. Production readiness of the
database and artifact storage is accepted separately in the target deployment.
"""

import importlib.metadata
from importlib.resources import files
import json
from pathlib import Path
import platform
import shutil
import socket
import subprocess
import sys
import sysconfig
import time
import urllib.error
import urllib.request

assert all(shutil.which(name) is None for name in ("node", "pnpm", "chromium", "google-chrome"))
package = Path(str(files("srv"))).resolve()
assert package == Path(sysconfig.get_path("purelib")).resolve() / "srv"
for path in package.rglob("*"):
    path.chmod(0o555 if path.is_dir() else 0o444)
package.chmod(0o555)
data = Path.cwd() / "data"
data.mkdir()
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
config = Path.cwd() / "veriq.json"
config.write_text(
    json.dumps(
        {
            "database_url": "mysql://unused:unused@127.0.0.1:1/veriq_unused",
            "public_url": "https://veriq.example.com",
            "master_key": "a" * 64,
            "signing_key": "b" * 64,
            "host": "127.0.0.1",
            "port": port,
            "environment": "production",
            "artifact_directory": str(data),
            # FILE service startup needs a real MySQL to verify volume binding; the static install probe isolates
            # external dependencies with an S3 configuration containing only a local placeholder endpoint.
            "artifact_backend": "S3",
            "artifact_s3_bucket": "veriq-install-probe",
            "artifact_s3_endpoint": "http://127.0.0.1:1",
            "readiness_s3_strategy": "disabled",
        }
    ),
    encoding="utf-8",
)
config.chmod(0o600)
log = Path.cwd() / "server.log"
with (
    log.open("w") as stream,
    subprocess.Popen(
        [
            sys.executable,
            "-I",
            "-B",
            "-m",
            "veriq_server",
            "--config",
            str(config),
            "serve",
        ],
        stdout=stream,
        stderr=stream,
        env={
            "PATH": "",
            "PYTHONDONTWRITEBYTECODE": "1",
            "AWS_EC2_METADATA_DISABLED": "true",
        },
    ) as process,
):
    try:
        # A cold start of the standalone interpreter loads frozen dependencies and the production app; reserve bounded
        # wait time for busy build machines, while each route response deadline is still computed independently.
        deadline = time.monotonic() + 60
        while True:
            if process.poll() is not None:
                raise RuntimeError("Installed production server exited before serving liveness")
            try:
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{port}/health/live", timeout=1
                ) as response:
                    assert response.status == 200
                break
            except (OSError, urllib.error.URLError):
                if time.monotonic() >= deadline:
                    raise RuntimeError("Installed production server did not start") from None
                time.sleep(0.05)
        for route, expected in [
            ("/reports", 200),
            ("/api/v1/build-info", 200),
            ("/health/ready", 503),
            ("/api/v1/missing", 404),
            ("/assets/missing.js", 404),
            ("/.vite/manifest.json", 404),
        ]:
            try:
                timeout = 5 if route == "/health/ready" else 2
                response = urllib.request.urlopen(
                    f"http://127.0.0.1:{port}{route}", timeout=timeout
                )
            except urllib.error.HTTPError as error:
                response = error
            with response:
                assert response.status == expected, (route, response.status)
                if route == "/health/ready":
                    readiness = json.load(response)["data"]
                    assert readiness["status"] == "degraded"
                    checks = readiness["checks"]
                    assert checks["static"] is True
                    assert checks["database"] is False and checks["storage"] is False
                elif expected == 404:
                    assert response.headers["Content-Type"].startswith("application/json")
        print(
            json.dumps(
                {
                    "productionStartsWithoutNodeOrChrome": True,
                    "readOnlyPackage": True,
                    "outsideCheckout": True,
                    "externalDependenciesReady": False,
                    "version": importlib.metadata.version("veriq-server"),
                    "os": (
                        platform.freedesktop_os_release()
                        if platform.system() == "Linux"
                        else {
                            "NAME": platform.system(),
                            "VERSION_ID": platform.mac_ver()[0],
                        }
                    ),
                    "python": platform.python_version(),
                    "architecture": platform.machine(),
                }
            )
        )
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        for path in package.rglob("*"):
            path.chmod(0o755 if path.is_dir() else 0o644)
        package.chmod(0o755)
