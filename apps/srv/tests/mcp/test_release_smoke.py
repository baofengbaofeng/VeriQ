"""部署模板启停 MCP 时保持控制面原有入口。"""

import json
from pathlib import Path
from subprocess import run

ROOT = Path(__file__).resolve().parents[4]


def test_release_ships_independent_mcp_process(tmp_path):
    deploy = ROOT / "deploy"
    service = (deploy / "veriq-mcp.service").read_text()
    assert "After=network-online.target veriq-migrate.service" in service
    assert "Requires=veriq-migrate.service" not in service
    assert "serve-mcp" in service
    assert (
        "\n    mcp:\n        <<: *control\n        profiles: [mcp]"
        in (deploy / "compose.yaml").read_text()
    )
    assert json.loads((deploy / "server.example.json").read_text())["mcp"] is None
    for filename in ("install.sh", "start.sh"):
        run(["bash", "-n", str(deploy / filename)], check=True)
    executable = tmp_path / "bin/python"
    executable.parent.mkdir()
    executable.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
    executable.chmod(0o700)
    for kind in ("serve", "serve-mcp"):
        selected = run(
            ["bash", str(deploy / "start.sh"), str(tmp_path), "/example.json", kind],
            capture_output=True,
            text=True,
            check=True,
        )
        assert selected.stdout.splitlines() == [
            "-B",
            "-m",
            "veriq_server",
            "--config",
            "/example.json",
            kind,
        ]
