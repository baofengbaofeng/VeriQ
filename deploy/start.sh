#!/usr/bin/env bash
# 启动脚本仅接受已经安装的虚拟环境和外置配置路径，以 exec 保留生产进程的信号与退出语义；不会在每个实例启动时自动迁移数据
# 库，也不会把运行数据写回 Python 安装目录。
set -euo pipefail
venv="${1:?Usage: start.sh /absolute/venv /absolute/config.json [serve|serve-mcp]}"
config="${2:?External configuration is required}"
mode="${3:-serve}"
case "$mode" in
    serve|serve-mcp) ;;
    *) echo "Invalid VeriQ start mode" >&2; exit 2 ;;
esac
exec "$venv/bin/python" -B -m veriq_server --config "$config" "$mode"
