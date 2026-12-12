"""Verify ZIP members, RECORD digests, and migration plus static inventory, and optionally install offline.

The standalone verifier can perform an offline installation and production HTTP probe outside the repository; it does
not accept an editable package as a verified release. Archive members are checked for paths and file types before
extraction to a temporary directory. A clean install takes dependencies only from an explicit wheelhouse and cannot
fall back to a network index. The production probe process has an empty PATH, and its data root is outside the read-only
package directory.
"""

import argparse
import base64
import csv
from email.parser import BytesParser
from hashlib import sha256
import io
import json
from typing import Any, TextIO, cast
from pathlib import Path, PurePosixPath
import stat
import subprocess
import sys
import tempfile
import zipfile
from release_processes import RunProcess

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
# The standalone command can run by path from any directory, so locate the release validation module shared with the
# Hatch hook before importing the fixed entry point.
from srv.release_support import validate_static  # pylint: disable=wrong-import-position


def _verify_record(archive: zipfile.ZipFile, names: set[str]) -> str:
    """Check the sole RECORD, every member's bytes, and closure, returning the verified metadata directory."""
    records = [name for name in names if name.endswith(".dist-info/RECORD")]
    if len(records) != 1:
        raise ValueError("Wheel RECORD missing or ambiguous")
    record = records[0]
    seen = set()
    for name, digest, size in csv.reader(io.StringIO(archive.read(record).decode())):
        if name in seen or name not in names:
            raise ValueError("Wheel RECORD member mismatch")
        seen.add(name)
        if name == record and not digest and not size:
            continue
        content = archive.read(name)
        expected = "sha256=" + base64.urlsafe_b64encode(sha256(content).digest()).decode().rstrip(
            "="
        )
        if digest != expected or size != str(len(content)):
            raise ValueError("Wheel RECORD content mismatch")
    if seen != names:
        raise ValueError("Wheel RECORD closure mismatch")
    return record.removesuffix("RECORD")


def verify_wheel(wheel: Path) -> dict[str, Any]:
    """Match every wheel member exactly to RECORD and validate extracted resources with the same static validator.

    The function returns a build identity bindable to release.json and fails on duplicate, extra, or tampered bytes.
    RECORD itself has no hash, which is the sole exception defined by the wheel standard. ZIP paths cannot carry
    absolute addresses or parent-directory segments. Migrations, OpenAPI, and Schema are all resources required to run
    the control service. File permissions allow regular files only, and archive links cannot become installation path
    jumps.
    """
    with (
        zipfile.ZipFile(wheel) as archive,
        tempfile.TemporaryDirectory(prefix="veriq-wheel-") as temporary,
    ):
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError("Duplicate wheel member")
        for entry in archive.infolist():
            path = PurePosixPath(entry.filename)
            mode = entry.external_attr >> 16
            if (
                path.is_absolute()
                or any(part in {"", ".", ".."} for part in entry.filename.split("/"))
                or "\\" in entry.filename
            ):
                raise ValueError("Unsafe wheel member")
            if stat.S_IFMT(mode) not in {0, stat.S_IFREG}:
                raise ValueError("Unsafe wheel member type")
        metadata_directory = _verify_record(archive, set(names))
        required = {
            "srv/static/dist/index.html",
            "srv/_openapi.json",
            "srv/__init__.py",
            "srv/release_support.py",
            "veriq_server.py",
            "srv/migrations/apps.py",
            "srv/migrations/migrations/0001_initial.py",
            "srv/migrations/migrations/0006_assertion_resource_kind.py",
            "srv/migrations/migrations/0007_run_log_polls.py",
            "srv/migrations/mysql_run_log_polls.sql",
            "srv/migrations/migrations/0008_defect_attachments.py",
            "srv/migrations/migrations/0009_provider_output_limit.py",
            "srv/migrations/migrations/0010_database_evidence.py",
            "srv/migrations/migrations/0011_attachment_originals.py",
            "srv/migrations/migrations/0012_requirement_batch_originals.py",
            "srv/migrations/requirement_batch_originals.py",
            "srv/migrations/migrations/0013_requirement_revision_title.py",
            "srv/migrations/requirement_revision_title.py",
            "srv/migrations/migrations/0014_requirement_parsing.py",
            "srv/migrations/migrations/0015_user_preferences.py",
            "srv/migrations/requirement_parsing.py",
            "srv/migrations/user_preferences.py",
            "srv/migrations/mysql_requirement_parsing.sql",
            "srv/migrations/mysql_user_preferences.sql",
            "srv/migrations/provider_output_limit.py",
            "srv/migrations/mysql_defect_attachments.sql",
            "srv/migrations/mysql_database_evidence.sql",
            "srv/migrations/mysql_agent_attachments.sql",
            "srv/migrations/mysql_requirement_attachments.sql",
            "srv/migrations/mysql_defect_attachment_storage.sql",
            "srv/migrations/mysql_initial_inventory.json",
            "srv/migrations/mysql_initial_tables.sql",
            "srv/migrations/mysql_requirement_documents.sql",
            "srv/migrations/mysql_requirement_case_links.sql",
            "srv/migrations/mysql_manual_executions.sql",
            "srv/migrations/mysql_manual_step_results.sql",
            "srv/migrations/mysql_test_defects.sql",
            "srv/migrations/mysql_initial_triggers.sql",
            "srv/resources/datasets/dataset_copy_drf.py",
            "srv/table_queries/models.py",
            "srv/ai/providers.py",
            "srv/persistence/optional_values.py",
            "srv/bundles/apps.py",
            "srv/bundles/models.py",
            "srv/mcp_api/apps.py",
            "srv/mcp_api/models.py",
            "srv/mcp_api/tools/workspaces.json",
            "srv/mcp_api/tools/approvals.json",
            "srv/mcp_api/tools/assets.json",
            "srv/mcp_api/tools/execution.json",
            "srv/mcp_api/tools/executions.json",
            "srv/mcp_api/tools/reports.json",
            "srv/mcp_api/tools/resources.json",
            "srv/release/engine-inventory.json",
            "srv/release/LICENSE",
            "srv/release/NOTICE",
            "srv/release/server.example.json",
            "srv/release/version.json",
        }
        if not required <= set(names) or not any(
            name.startswith("srv/_schemas/") for name in names
        ):
            raise ValueError("Required server package resources are missing")
        metadata = metadata_directory + "METADATA"
        version = BytesParser().parsebytes(archive.read(metadata))["Version"]
        # The process first resolves the real path of the newly created private temporary directory to eliminate host
        # directory aliases, then checks each archive file and its parents for links.
        extraction_root = Path(temporary).resolve(strict=True)
        archive.extractall(extraction_root)
        info = validate_static(extraction_root / "srv/static/dist", version)
        return {
            "wheel": wheel.name,
            "sha256": sha256(wheel.read_bytes()).hexdigest(),
            "buildInfo": info,
        }


def _installed_probe(
    python: Path, root: Path, log: TextIO, evidence: Path, run_process: RunProcess
) -> dict[str, Any]:
    """Run the probe from an isolated working directory and retain diagnostics on success or failure.

    Production service diagnostics remain available so startup and request failures can be distinguished.
    """
    probe = Path(__file__).with_name("probe_install.py").read_text(encoding="utf-8")
    try:
        result = run_process(
            [str(python), "-I", "-B", "-c", probe],
            cwd=root,
            env={"PATH": "", "PYTHONDONTWRITEBYTECODE": "1"},
            check=True,
            capture_output=True,
            text=True,
        )
    except subprocess.CalledProcessError as error:
        log.write((error.stdout or "") + (error.stderr or ""))
        raise
    finally:
        server_log = root / "server.log"
        if server_log.exists():
            (evidence / "installed-server.log").write_bytes(server_log.read_bytes())
    log.write(result.stderr)
    return cast(dict[str, Any], json.loads(result.stdout))


def clean_install(
    wheel: Path,
    wheelhouse: Path,
    evidence: Path,
    run_process: RunProcess = subprocess.run,
) -> dict[str, Any]:
    """Install the candidate offline outside the repository, then start the real production service with an empty PATH.

    An empty virtual environment is created outside the repository, and the candidate is installed only from an offline
    wheelhouse before the real production service starts with a read-only package and empty PATH. Any failure in
    dependency installation, HTTP behavior, or process exit cannot form a success proof. The temporary environment is
    deleted after verification to avoid consuming limited space on the release builder. Installation logs are written
    to the caller's evidence directory, not to secret configuration. The probe uses synthetic S3 configuration and a
    loopback placeholder endpoint, checking only the installed static runtime and degraded health when dependencies are
    missing. Database migrations are accepted separately.
    """
    evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="veriq-clean-install-") as directory:
        root = Path(directory)
        environment = root / "venv"
        python = environment / "bin/python"
        commands = [
            ["uv", "venv", "--python", sys.executable, str(environment)],
            [
                "uv",
                "pip",
                "install",
                "--python",
                str(python),
                "--no-index",
                "--only-binary",
                ":all:",
                "--link-mode",
                "copy",
                "--find-links",
                str(wheelhouse.resolve()),
                str(wheel.resolve()),
            ],
            [
                str(python),
                "-I",
                "-B",
                "-c",
                "import MySQLdb; print(MySQLdb.get_client_info())",
            ],
        ]
        with (evidence / "clean-install.log").open("w", encoding="utf-8") as log:
            for command in commands:
                run_process(command, cwd=root, check=True, stdout=log, stderr=subprocess.STDOUT)
            report = _installed_probe(python, root, log, evidence, run_process)
        run_process(
            [
                sys.executable,
                "-m",
                "cyclonedx_py",
                "environment",
                str(python),
                "--output-reproducible",
                "--gather-license-texts",
                "--validate",
                "-o",
                str((evidence / "server-sbom.json").resolve()),
            ],
            check=True,
            cwd=root,
        )
        (evidence / "clean-install.json").write_text(
            json.dumps(report, indent=2) + "\n", encoding="utf-8"
        )
        return report


def main() -> None:
    """Verify wheel bytes by default and perform a real offline installation only when a wheelhouse is named.

    The two modes return different report fields, so callers cannot mistake a static check for a completed Node-free
    production startup acceptance. Errors retain English operational diagnostics and block release with a non-zero exit
    code. evidence records only build inputs and results, never business data.
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("wheel", type=Path)
    parser.add_argument("--wheelhouse", type=Path)
    parser.add_argument("--evidence", type=Path, default=Path("work/package-evidence"))
    args = parser.parse_args()
    try:
        report = verify_wheel(args.wheel)
        if args.wheelhouse:
            report["cleanInstall"] = clean_install(args.wheel, args.wheelhouse, args.evidence)
        print(json.dumps(report))
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        subprocess.CalledProcessError,
        zipfile.BadZipFile,
    ) as error:
        message = (
            "Installed wheel subprocess failed; inspect evidence logs"
            if isinstance(error, subprocess.CalledProcessError)
            else str(error)
        )
        parser.exit(1, f"Wheel verification failed: {message}\n")


if __name__ == "__main__":
    main()
