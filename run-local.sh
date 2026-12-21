#!/usr/bin/env bash
# 本机启动 706 工坊算力平台（Git Bash / Docker Desktop 环境）。
# 关键：DATA_DIR 固定指向项目根 data/，否则会新建空库，看起来像“数据不见了”。
set -e
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

PY="${PYTHON:-}"
if [ -z "$PY" ]; then
  for cand in \
    "/tmp/wb706venv/Scripts/python.exe" \
    "/c/Users/viole/AppData/Local/Temp/wb706venv/Scripts/python.exe" \
    "$LOCALAPPDATA/Temp/wb706venv/Scripts/python.exe"; do
    if [ -f "$cand" ]; then PY="$cand"; break; fi
  done
fi
if [ -z "$PY" ]; then
  echo "找不到本机 venv 的 python，请用 PYTHON=/path/to/python 指定" >&2
  exit 1
fi

unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy
export DATA_DIR="$ROOT/data"
export FRONTEND_DIST="$ROOT/frontend/dist"
export PYTHONPATH="$ROOT/backend"
export ADMIN_USER="${ADMIN_USER:-admin}"
export ADMIN_PASSWORD="${ADMIN_PASSWORD:-admin706}"
export JWT_SECRET="${JWT_SECRET:-local-dev-secret-706}"
export PUBLIC_HOST="${PUBLIC_HOST:-127.0.0.1}"
# 本机开发默认 8080（默认部署端口为 80，Windows 本机可能被系统占用）
export API_PORT="${API_PORT:-8080}"

exec "$PY" -m uvicorn app.main:app --host 0.0.0.0 --port "$API_PORT"
