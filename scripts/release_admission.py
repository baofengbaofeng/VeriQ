"""统一校验发布和安装入口的发行状态及测试标记，离线安装还按清单核对实际使用的 wheel 字节。"""

import argparse
from hashlib import file_digest
import json
from pathlib import Path
import re
from typing import Any

NORMAL_STATUS = "VERIFIED"
EMERGENCY_STATUS = "EMERGENCY_VERIFIED"


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """读取每个清单对象时拒绝重复属性，避免同一份发行资料在不同入口得到不同的渠道或字节身份。"""
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate release manifest field")
    return result


def read_admitted_manifest(path: Path, *, emergency: bool = False) -> dict[str, Any]:
    """按调用者指定的渠道检查精确状态、布尔跳测值及原因，正式安装与发布均调用这一份校验逻辑。"""
    manifest = json.loads(path.read_bytes(), object_pairs_hook=_unique_object)
    if not isinstance(manifest, dict):
        raise ValueError("Invalid release manifest")
    status = EMERGENCY_STATUS if emergency else NORMAL_STATUS
    reason = manifest.get("skipReason")
    valid_reason = isinstance(reason, str) and bool(reason.strip()) if emergency else reason is None
    if (
        manifest.get("status") != status
        or manifest.get("testsSkipped") is not emergency
        or not valid_reason
    ):
        if emergency:
            raise ValueError("Emergency publication requires a recorded test exception")
        raise ValueError("Normal installation requires a fully tested release")
    build_id = manifest.get("buildId")
    if not isinstance(build_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,120}", build_id):
        raise ValueError("Unsafe release build identity")
    return manifest


def _verify_wheel(root: Path, entry: object, *, filename_key: str) -> str:
    """对单个发行 wheel 核对安全的文件名、普通文件类型和 SHA256 摘要，返回闭包检查使用的名称。"""
    if not isinstance(entry, dict):
        raise ValueError("Invalid wheel inventory entry")
    name, digest = entry.get(filename_key), entry.get("sha256")
    if (
        not isinstance(name, str)
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.!+-]*\.whl", name)
        or not isinstance(digest, str)
        or not re.fullmatch(r"[0-9a-f]{64}", digest)
    ):
        raise ValueError("Invalid wheel inventory entry")
    path = root / name
    if path.is_symlink() or not path.is_file():
        raise ValueError("Missing or linked release wheel")
    with path.open("rb") as source:
        if file_digest(source, "sha256").hexdigest() != digest:
            raise ValueError("Release wheel checksum mismatch")
    return name


def verify_installation(root: Path) -> None:
    """安装入口只接收正常渠道，并逐个核对服务器 wheel 与离线依赖，避免其他文件进入 pip 闭包。"""
    manifest = read_admitted_manifest(root / "release.json")
    server = _verify_wheel(root, manifest.get("wheel"), filename_key="wheel")
    if {path.name for path in root.glob("veriq_server-*.whl")} != {server}:
        raise ValueError("Server wheel inventory mismatch")
    house = root / "wheelhouse"
    entries = manifest.get("wheelhouse")
    if not isinstance(entries, list) or house.is_symlink() or not house.is_dir():
        raise ValueError("Invalid release wheelhouse")
    names = {_verify_wheel(house, entry, filename_key="filename") for entry in entries}
    actual = {path.name for path in house.iterdir() if path.name != "requirements.txt"}
    if len(names) != len(entries) or names != actual:
        raise ValueError("Release wheelhouse inventory mismatch")


def main() -> None:
    """从离线发行根目录读取同一份准入清单，将错误转为明确的非零退出状态以阻止后继安装和上传。"""
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    try:
        verify_installation(args.root)
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
