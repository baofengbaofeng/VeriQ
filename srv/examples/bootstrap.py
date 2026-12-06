"""The example workspace import consumes only real versions, jobs, and receipts returned by the public platform API.

Creating and publishing assets in dependency order; progress stores no passwords or business tokens and does not fake
compilation results.

First create the space workspace-only, then have the operator register or authorize a Runtime. Restore re-checks
published content and stops on conflict, never overwriting others' edits. Validation waiting has an overall time limit;
on timeout, completed objects are kept so the same parameters can re-enter.
"""

import argparse
import getpass
import json
import os
from pathlib import Path
import stat
import tempfile
import time
from typing import Any

from srv.examples.platform_http import Platform
from srv.examples.resources import sample_package


def save_state(path: Path, state: dict[str, Any]) -> None:
    """Save the completed real API identifiers through a private temporary file in the same directory.

    Atomic replacement; before writing, reject symlinks and non-private old files to avoid a half-written JSON after
    power loss or writing session material to a shared path.

    Progress contains only the platform origin, workspace, credential versions, and asset identifiers. It stores no
    token, password, Cookie, cleanupToken, or full API response. The parent directory is created and controlled by the
    user; untrusted directory permissions are not auto-repaired.
    """
    if path.exists() or path.is_symlink():
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise RuntimeError("State file must be a private regular file")
    parent = path.parent.stat()
    if parent.st_mode & 0o022:
        raise RuntimeError("State directory must not be writable by group or others")
    with tempfile.NamedTemporaryFile(
        mode="w", dir=path.parent, delete=False, encoding="utf-8"
    ) as target:
        temporary = Path(target.name)
        try:
            os.chmod(temporary, 0o600)
            json.dump(state, target, ensure_ascii=False, indent=4)
            target.write("\n")
            target.flush()
            os.fsync(target.fileno())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def replace_ids(value: Any, aliases: dict[str, str]) -> Any:
    """Replace only fully matching UUID strings in the example templates.

    Do not interpret DSL placeholders or execute arbitrary expressions, ensuring variable binding is still handled by
    the real compiler and execution SDK under the fixed contract.
    """
    if isinstance(value, dict):
        return {key: replace_ids(item, aliases) for key, item in value.items()}
    if isinstance(value, list):
        return [replace_ids(item, aliases) for item in value]
    return aliases.get(value, value) if isinstance(value, str) else value


def publish(
    api: Platform, base: str, resource: dict[str, Any], content: dict[str, Any], timeout: int
) -> str:
    """Reuse real draft revisions, server-side sourceHash preview, and asynchronous validation jobs.

    Call the publish endpoint only after a matching receipt can be read; any failure preserves the draft and never
    writes a queued state as a published version.

    An existing published version must match the current example document, otherwise stop explicitly. When the draft is
    concurrently modified, the platform's original revision conflict prevents overwriting. Waiting is only for reading
    real compilation results and does not call internal completion or receipt entries.
    """
    route = base + "/resources/" + resource["id"]
    if resource.get("latestVersionId"):
        version = api.request("GET", route + "/versions/" + resource["latestVersionId"])
        if version["content"] != content:
            raise RuntimeError("Published sample differs; use a new Workspace key")
        return str(version["id"])
    draft = api.request("GET", route + "/draft")
    if draft["content"] != content:
        raise RuntimeError("Existing draft differs; import will not overwrite edits")
    preview = api.request("GET", route + "/validation-preview")
    job = api.request(
        "POST",
        route + "/validate",
        {
            "revision": preview["revision"],
            "sourceHash": preview["sourceHash"],
        },
    )
    deadline = time.monotonic() + timeout
    while True:
        job = api.request("GET", base + "/jobs/" + job["id"])
        print(f"Validation {resource['key']}: {job['state']}", flush=True)
        if job["state"] == "FINISHED":
            if job.get("outcome") != "PASSED":
                raise RuntimeError("Real sample validation failed; inspect the platform Job")
            break
        if time.monotonic() >= deadline:
            raise RuntimeError(
                "Validation timed out; check the server compilation worker and resume"
            )
        time.sleep(min(2, max(0, deadline - time.monotonic())))
    receipt = api.request("GET", base + "/jobs/" + job["id"] + "/validation-receipt")
    version = api.request(
        "POST",
        route + "/publish",
        {
            "revision": preview["revision"],
            "validationReceiptId": receipt["id"],
        },
    )
    return str(version["id"])


def _create_credentials(api: Platform, base: str, state_path: Path, state: dict[str, Any]) -> None:
    if "adapter" not in state:
        adapter = api.request(
            "POST",
            base + "/auth-adapters",
            {
                "configuration": {
                    "kind": "HTTP_BEARER",
                    "identityPath": "/me",
                    "identityPointer": "/id",
                }
            },
        )
        state["adapter"] = adapter["versionId"]
        save_state(state_path, state)
    for key, secret_ref, identity, variable in [
        ("business", "demo_business", "editor", "VERIQ_DEMO_BUSINESS_TOKEN"),
        ("fixture-secret", "demo_fixture", "fixture-service", "VERIQ_DEMO_FIXTURE_TOKEN"),
    ]:
        if key not in state:
            token = os.environ.get(variable)
            if not token or len(token) < 24:
                raise RuntimeError(f"Provide {variable} through the secret environment")
            result = api.request(
                "POST",
                base + "/credentials",
                {
                    "secretRef": secret_ref,
                    "value": {"token": token},
                    "allowedIdentityIds": [identity],
                },
            )
            state[key] = result["versionId"]
            save_state(state_path, state)


def _configure_environment(document: dict[str, Any], args: argparse.Namespace) -> None:
    origin = args.demo_url.rstrip("/")
    document.update(
        baseURL=origin,
        apiBaseURL=origin,
        fixtureBaseURL=origin,
        allowedOrigins=[origin],
        buildSha=args.build_sha,
        locale=args.locale,
        timezone=args.timezone,
    )


def _publish_sample_assets(
    api: Platform,
    base: str,
    args: argparse.Namespace,
    state: dict[str, Any],
    package: dict[str, Any],
) -> None:
    manifest = package["manifest"]
    aliases = manifest["versionAliases"]
    resolved = {aliases[key]: state[key] for key in ["adapter", "business", "fixture-secret"]}
    resources = {(item["kind"], item["key"]): item for item in api.items(base + "/resources")}
    for key in manifest["order"]:
        content = replace_ids(package["assets"][key], resolved)
        if key == "environment":
            _configure_environment(content["document"], args)
        resource_key = "demo-" + key
        resource = resources.get((content["kind"], resource_key))
        if resource is None:
            resource = api.request(
                "POST",
                base + "/resources",
                {
                    "kind": content["kind"],
                    "key": resource_key,
                    "name": "Demo " + key,
                    "content": content,
                },
            )
        version = publish(api, base, resource, content, args.validation_timeout)
        resolved[aliases[key]] = version
        state.setdefault("versions", {})[key] = version
        save_state(args.state, state)


def _resolve_plan(
    api: Platform, base: str, args: argparse.Namespace, state: dict[str, Any]
) -> None:
    plan_content = {
        "name": "Demo employee smoke",
        "suiteVersionId": state["versions"]["suite"],
        "environmentVersionId": state["versions"]["environment"],
        "browsers": ["chromium"],
        "runtimeIds": [args.runtime_id],
        "overlapPolicy": "QUEUE",
        "maxCaseRetries": 0,
        "roleKeys": ["editor"],
        "variables": {},
    }
    if "planId" not in state:
        candidates = [
            plan
            for plan in api.items(base + "/execution-plans")
            if all(plan.get(k) == v for k, v in plan_content.items())
        ]
        plan = (
            candidates[0]
            if candidates
            else api.request("POST", base + "/execution-plans", plan_content)
        )
        state["planId"] = plan["id"]
        save_state(args.state, state)
    else:
        plan = api.request("GET", base + "/execution-plans/" + state["planId"])
        if plan.get("archived") or any(
            plan.get(key) != value for key, value in plan_content.items()
        ):
            raise RuntimeError("Existing plan changed; inspect it instead of overwriting edits")


def import_workspace(api: Platform, args: argparse.Namespace, state: dict[str, Any]) -> None:
    """Import the seven asset kinds and the HTTP execution plan according to the real dependency graph; auth adapters.

    Secrets are created only through the environment management API, and all external UUIDs come from the current
    space's server responses and stay bound to the original targets on restore.

    The first phase allows creating only the Workspace for the operator to explicitly authorize devices. A formal import
    requires employee environment management permission, a trusted compiler, and a valid execution device. Business
    addresses come from Runtime-reachable configuration; never assume localhost points to the control service.
    """
    package = sample_package()
    if (
        "sampleSourceInventory" in state
        and state["sampleSourceInventory"] != package["sourceInventory"]
    ):
        raise RuntimeError("Installed sample sources changed; use a new Workspace key")
    state["sampleSourceInventory"] = package["sourceInventory"]
    if not args.workspace_only:
        options = {
            "demoURL": args.demo_url.rstrip("/"),
            "buildSha": args.build_sha,
            "locale": args.locale,
            "timezone": args.timezone,
            "runtimeId": args.runtime_id,
        }
        if "sampleOptions" in state and state["sampleOptions"] != options:
            raise RuntimeError("Sample import options changed; restore the original configuration")
        state["sampleOptions"] = options
    if "workspaceId" not in state:
        workspace = next(
            (item for item in api.items("/api/v1/workspaces") if item["key"] == args.workspace_key),
            None,
        )
        if workspace is None:
            workspace = api.request(
                "POST",
                "/api/v1/workspaces",
                {
                    "key": args.workspace_key,
                    "name": "VeriQ employee example",
                },
            )
        state["workspaceId"] = workspace["id"]
        save_state(args.state, state)
    base = "/api/v1/workspaces/" + state["workspaceId"]
    api.request("GET", base)
    if args.workspace_only:
        print(f"Workspace ready: {state['workspaceId']}")
        return
    if not args.runtime_id:
        raise RuntimeError("Provide --runtime-id after registering and authorizing a Runtime")
    _create_credentials(api, base, args.state, state)
    _publish_sample_assets(api, base, args, state, package)
    _resolve_plan(api, base, args, state)
    print(f"Published sample Workspace: {state['workspaceId']}")
    print(f"HTTP execution plan: {state['planId']}")
    print("No Run was triggered; use the plan UI or the scoped CI client")


def main() -> None:
    """Read non-secret command arguments and secret environment variables.

    Require the state file to be bound to the same platform and space key, and best-effort log out the current temporary
    employee session on exit; error output contains only controlled fixed diagnostics.

    Arguments do not accept passwords or business tokens, preventing leakage via OS process lists. The build SHA comes
    from the target application and cannot be replaced by a VeriQ commit. The example import does not call models,
    trigger Runs, or auto-grant Runtime trust.
    """
    parser = argparse.ArgumentParser(
        description="Import real VeriQ sample assets through public APIs"
    )
    parser.add_argument("--server", required=True)
    parser.add_argument("--workspace-key", default="veriq-demo")
    parser.add_argument("--email", required=True)
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--workspace-only", action="store_true")
    parser.add_argument("--runtime-id")
    parser.add_argument("--demo-url", default="http://127.0.0.1:8090")
    parser.add_argument("--build-sha", default="development")
    parser.add_argument("--locale", default="en-US")
    parser.add_argument("--timezone", default="UTC")
    parser.add_argument("--validation-timeout", type=int, default=300)
    args = parser.parse_args()
    args.state = args.state.absolute()
    if args.validation_timeout < 1:
        parser.error("--validation-timeout must be positive")
    Platform(args.demo_url)
    state = {"server": args.server.rstrip("/"), "workspaceKey": args.workspace_key}
    if args.state.exists() or args.state.is_symlink():
        info = args.state.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise RuntimeError("State file must be a private regular file")
        previous = json.loads(args.state.read_text(encoding="utf-8"))
        if any(previous.get(key) != value for key, value in state.items()):
            raise RuntimeError("State belongs to another platform or Workspace key")
        state = previous
    password = os.environ.get("VERIQ_BOOTSTRAP_PASSWORD") or getpass.getpass("VeriQ password: ")
    api = Platform(args.server)
    api.login(args.email, password)
    try:
        import_workspace(api, args, state)
    finally:
        try:
            api.request("POST", "/api/v1/auth/logout", {})
        except RuntimeError:
            print("Temporary session logout failed; revoke it in Account sessions")


def entrypoint() -> None:
    """The installed module and the repository thin entry share the same failure mapping.

    Output uses only controlled error descriptions and contains no command environment or credential body, ensuring
    source runs and wheel install runs do not form two import behaviors.
    """
    try:
        main()
    except RuntimeError as error:
        raise SystemExit(str(error)) from None
    except (ValueError, OSError, KeyError):
        raise SystemExit(
            "Sample import failed; inspect platform Job and configuration without exposing secrets"
        ) from None


if __name__ == "__main__":
    entrypoint()
