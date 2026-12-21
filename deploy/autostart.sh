#!/usr/bin/env bash
# 706 算力平台开机自启动脚本
# 由 crontab 的 @reboot 调用：等待 Docker 就绪后确保平台容器与网络已启动
set -u
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

DIR="$(cd "$(dirname "$0")/.." && pwd)"
LOG="${PLATFORM_AUTOSTART_LOG:-$DIR/autostart.log}"
log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*" >>"$LOG"; }

# 等待 Docker 就绪（最多 120 秒）
for _ in $(seq 1 120); do
  docker info >/dev/null 2>&1 && break
  sleep 1
done
if ! docker info >/dev/null 2>&1; then
  log "docker 未就绪，放弃启动"
  exit 1
fi

cd "$DIR" || exit 1
log "启动 706 算力平台"
docker compose up -d --no-build >>"$LOG" 2>&1 || docker compose up -d >>"$LOG" 2>&1

# 平台端口：默认 80，可在 .env 中通过 API_PORT 覆盖
PORT="80"
if [ -f "$DIR/.env" ]; then
  env_port="$(grep -E '^[[:space:]]*API_PORT=' "$DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '\r"'"'"' ' || true)"
  [ -n "$env_port" ] && PORT="$env_port"
fi

# 等待平台可访问（最多 60 秒）
for _ in $(seq 1 60); do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${PORT}/" 2>/dev/null || true)"
  if [ "$code" = "200" ] || [ "$code" = "302" ]; then
    log "平台已就绪 (HTTP $code)"
    exit 0
  fi
  sleep 1
done
log "平台容器已启动，但 60 秒内未返回 200"
exit 0
