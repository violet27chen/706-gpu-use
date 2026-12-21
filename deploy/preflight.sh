#!/usr/bin/env bash
# 706 算力平台部署 / 迁移预检
# 用法：在目标服务器项目目录执行  bash deploy/preflight.sh
# 环境变量：ENV_FILE 可指定 .env 路径（默认项目根目录 .env）
set -u

DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$DIR/.env}"
FAIL=0
WARN=0

ok() { printf '  [OK]   %s\n' "$*"; }
warn() { printf '  [WARN] %s\n' "$*"; WARN=$((WARN + 1)); }
fail() { printf '  [FAIL] %s\n' "$*"; FAIL=$((FAIL + 1)); }
section() { printf '\n== %s ==\n' "$*"; }

read_env() {
  local key="$1" default="${2:-}" line v
  [ -f "$ENV_FILE" ] || { printf '%s' "$default"; return; }
  line="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" 2>/dev/null | tail -1)"
  if [ -z "$line" ]; then printf '%s' "$default"; return; fi
  v="${line#*=}"
  v="${v%$'\r'}"
  v="${v#\"}"; v="${v%\"}"; v="${v#\'}"; v="${v%\'}"
  printf '%s' "${v:-$default}"
}

printf '706 算力平台部署预检（%s）\n' "$DIR"

section "基础环境"
if [ -f "$ENV_FILE" ]; then
  ok "环境变量文件存在：$ENV_FILE"
else
  fail "缺少 $ENV_FILE，请先执行 cp .env.example .env 并修改"
fi

if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  ok "Docker 可用：$(docker --version 2>/dev/null | head -1)"
else
  fail "Docker 不可用（未安装、服务未启动或当前用户不在 docker 组）"
fi
if docker compose version >/dev/null 2>&1; then
  ok "Docker Compose 插件可用：$(docker compose version 2>/dev/null | head -1)"
else
  fail "缺少 Docker Compose 插件（docker compose version 失败）"
fi

if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
  ok "NVIDIA 驱动正常：$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | sort -u | paste -sd ',' -) × $(nvidia-smi -L 2>/dev/null | grep -c '^GPU ')"
else
  fail "未检测到可用的 NVIDIA 驱动 / nvidia-smi"
fi
if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q 'nvidia'; then
  ok "Docker 已注册 nvidia runtime"
else
  fail "Docker 未注册 nvidia runtime，需安装 nvidia-container-toolkit 并执行 nvidia-ctk runtime configure --runtime=docker"
fi
if command -v nvidia-ctk >/dev/null 2>&1; then
  ok "nvidia-ctk 已安装"
else
  warn "未找到 nvidia-ctk（GPU 透传依赖 nvidia-container-toolkit）"
fi
if command -v modinfo >/dev/null 2>&1 && modinfo ipvlan >/dev/null 2>&1; then
  ok "内核支持 ipvlan 模块"
elif [ -d /sys/module/ipvlan ] || grep -qw ipvlan "/lib/modules/$(uname -r)/modules.builtin" 2>/dev/null; then
  ok "内核支持 ipvlan"
else
  fail "内核未找到 ipvlan 模块（Linux 4.2+ 一般自带，请确认内核配置）"
fi

section "实例网络（ipvlan 接入局域网）"
DET_PARENT=""
DET_GW=""
DET_SUBNET=""
if command -v ip >/dev/null 2>&1; then
  DET_PARENT="$(ip -4 route show default 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "dev") { print $(i + 1); exit }}')"
  DET_GW="$(ip -4 route show default 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "via") { print $(i + 1); exit }}')"
  if [ -n "$DET_PARENT" ]; then
    CIDR="$(ip -4 -o addr show dev "$DET_PARENT" 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "inet") { print $(i + 1); exit }}')"
    if command -v python3 >/dev/null 2>&1 && [ -n "$CIDR" ]; then
      DET_SUBNET="$(python3 -c 'import ipaddress,sys; print(ipaddress.ip_interface(sys.argv[1]).network)' "$CIDR" 2>/dev/null || true)"
    fi
    [ -n "$DET_SUBNET" ] || DET_SUBNET="$(ip -4 route show dev "$DET_PARENT" proto kernel scope link 2>/dev/null | awk '{print $1; exit}')"
  fi
fi

NET_NAME="$(read_env INSTANCE_NETWORK 706-lan)"
PARENT_ENV="$(read_env INSTANCE_NET_PARENT '')"
SUBNET_ENV="$(read_env INSTANCE_SUBNET '')"
GW_ENV="$(read_env INSTANCE_GATEWAY '')"
START_ENV="$(read_env INSTANCE_IP_START '')"
END_ENV="$(read_env INSTANCE_IP_END '')"
SHIM_ENV="$(read_env INSTANCE_SHIM_IP '')"
DNS_ENV="$(read_env INSTANCE_DNS '223.5.5.5,114.114.114.114')"

PARENT="${PARENT_ENV:-$DET_PARENT}"
SUBNET="${SUBNET_ENV:-$DET_SUBNET}"
GW="${GW_ENV:-$DET_GW}"

if [ -z "$DET_PARENT" ]; then
  fail "未找到默认路由网卡（请确认服务器已接入局域网并有默认网关）"
else
  ok "默认路由网卡：$DET_PARENT，网关：${DET_GW:-未知}，网段：${DET_SUBNET:-未知}"
fi
if [ -z "$PARENT" ]; then
  fail "无法确定实例网络父网卡（INSTANCE_NET_PARENT 为空且无法自动探测）"
elif ! ip link show dev "$PARENT" >/dev/null 2>&1; then
  fail "父网卡 $PARENT 不存在，请修改 .env 中的 INSTANCE_NET_PARENT（当前主机网卡：$(ls /sys/class/net 2>/dev/null | tr '\n' ' ')）"
else
  STATE="$(cat "/sys/class/net/$PARENT/operstate" 2>/dev/null || echo unknown)"
  if [ "$STATE" = "up" ]; then
    ok "父网卡 $PARENT 存在且已连接（状态 up）"
  else
    warn "父网卡 $PARENT 状态为 $STATE（未插网线或未启用？）"
  fi
fi
if [ -z "$SUBNET" ] || [ -z "$GW" ]; then
  fail "无法确定实例子网或网关（请在 .env 显式填写 INSTANCE_SUBNET / INSTANCE_GATEWAY）"
fi

if command -v python3 >/dev/null 2>&1 && [ -n "$SUBNET" ] && [ -n "$GW" ]; then
  CHECK="$(python3 - "$SUBNET" "$GW" "$PARENT" <<'PY' 2>/dev/null || true
import ipaddress, sys
subnet, gw, parent = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    net = ipaddress.ip_network(subnet, strict=False)
    g = ipaddress.ip_address(gw)
    if g not in net or g == net.network_address or g == net.broadcast_address:
        print("BAD_GATEWAY")
except ValueError:
    print("BAD_FORMAT")
PY
)"
  if [ "$CHECK" = "BAD_FORMAT" ]; then
    fail "INSTANCE_SUBNET=$SUBNET 或 INSTANCE_GATEWAY=$GW 格式无效"
  elif [ "$CHECK" = "BAD_GATEWAY" ]; then
    fail "网关 $GW 不在子网 $SUBNET 内"
  elif [ -n "$CHECK" ]; then
    fail "网段/网关校验异常：$CHECK"
  else
    ok "子网 $SUBNET 与网关 $GW 匹配"
  fi
fi

if command -v python3 >/dev/null 2>&1 && [ -n "$SUBNET" ]; then
  DERIVED="$(python3 - "$SUBNET" "$GW" <<'PY' 2>/dev/null || true
import ipaddress, sys
subnet, gw = sys.argv[1], sys.argv[2]
net = ipaddress.ip_network(subnet, strict=False)
base = int(net.network_address); last = base + net.num_addresses - 2
if base + 199 <= last:
    start, end = base + 100, base + 199
else:
    span = last - base
    start, end = base + max(2, span // 3), base + max(3, span - max(1, span // 4))
    end = min(end, last)
reserved = {gw.strip(), str(ipaddress.ip_address(start)), str(ipaddress.ip_address(end))}
shim = ""
for off in (250, 249, 251, 252, 253):
    c = base + off
    if base + 1 <= c <= last and str(ipaddress.ip_address(c)) not in reserved and not (start <= c <= end):
        shim = str(ipaddress.ip_address(c)); break
if not shim:
    for c in range(last, base, -1):
        t = str(ipaddress.ip_address(c))
        if t not in reserved and not (start <= c <= end):
            shim = t; break
print(str(ipaddress.ip_address(start)), str(ipaddress.ip_address(end)), shim)
PY
)"
  DERIVED_START="$(printf '%s' "$DERIVED" | awk '{print $1}')"
  DERIVED_END="$(printf '%s' "$DERIVED" | awk '{print $2}')"
  DERIVED_SHIM="$(printf '%s' "$DERIVED" | awk '{print $3}')"
else
  DERIVED_START=""
  DERIVED_END=""
  DERIVED_SHIM=""
fi
POOL_START="${START_ENV:-$DERIVED_START}"
POOL_END="${END_ENV:-$DERIVED_END}"
SHIM_IP="${SHIM_ENV:-$DERIVED_SHIM}"

if [ -z "$START_ENV" ] || [ -z "$END_ENV" ]; then
  ok "IP 池未显式填写，将自动取：${POOL_START:-未知} – ${POOL_END:-未知}"
else
  ok "IP 池：$POOL_START – $POOL_END"
fi
if [ -z "$SHIM_ENV" ]; then
  ok "shim 地址未显式填写，将自动取：${SHIM_IP:-未知}"
else
  ok "shim 地址：$SHIM_IP"
fi

if command -v python3 >/dev/null 2>&1 && [ -n "$SUBNET" ] && [ -n "$POOL_START" ] && [ -n "$POOL_END" ] && [ -n "$SHIM_IP" ]; then
  POOL_CHECK="$(python3 - "$SUBNET" "$GW" "$POOL_START" "$POOL_END" "$SHIM_IP" "$PARENT" <<'PY' 2>/dev/null || true
import ipaddress, subprocess, sys
subnet, gw, start, end, shim, parent = sys.argv[1:7]
net = ipaddress.ip_network(subnet, strict=False)
problems = []
try:
    s, e, sh, g = ipaddress.ip_address(start), ipaddress.ip_address(end), ipaddress.ip_address(shim), ipaddress.ip_address(gw)
except ValueError:
    problems.append("BAD_FORMAT"); s = e = sh = g = None
if s and e and sh and g:
    if s > e: problems.append("START_GT_END")
    for label, ip in (("IP 池起点", s), ("IP 池终点", e), ("shim 地址", sh)):
        if ip not in net or ip == net.network_address or ip == net.broadcast_address:
            problems.append(label + "不在子网内")
    if g and (s <= g <= e): problems.append("网关落在 IP 池内")
    if sh and (s <= sh <= e): problems.append("shim 地址落在 IP 池内")
    try:
        out = subprocess.run(["ip", "-4", "-o", "addr", "show", "dev", parent], capture_output=True, text=True, timeout=2).stdout
        hosts = [ipaddress.ip_interface(tok.split("/")[0] + "/" + tok.split("/")[1]).ip for tok in out.split() if "/" in tok and "." in tok]
        for h in hosts:
            if s <= h <= e: problems.append(f"宿主机地址 {h} 落在 IP 池内")
    except Exception:
        pass
print("; ".join(problems))
PY
)"
  if [ -n "$POOL_CHECK" ]; then
    if printf '%s' "$POOL_CHECK" | grep -q 'BAD_FORMAT'; then
      fail "IP 池 / shim 地址格式错误（$POOL_CHECK）"
    else
      fail "IP 池配置冲突：$POOL_CHECK"
    fi
  else
    ok "IP 池与 shim 地址配置无冲突"
  fi
fi

if [ -n "$SHIM_IP" ] && command -v ping >/dev/null 2>&1; then
  if ip -4 -o addr show 2>/dev/null | grep -qF " ${SHIM_IP}/"; then
    ok "shim 地址 $SHIM_IP 已配置在本机（shim 接口已存在）"
  elif ping -c 1 -W 1 -q "$SHIM_IP" >/dev/null 2>&1; then
    warn "shim 地址 $SHIM_IP 能被 ping 通，可能已被局域网其他设备占用，请更换 INSTANCE_SHIM_IP"
  fi
fi
warn "请在 DHCP / 路由器上预留 IP 池 ${POOL_START:-?} – ${POOL_END:-?} 与 shim 地址 ${SHIM_IP:-?}，避免被自动分配"

if docker network inspect "$NET_NAME" >/dev/null 2>&1; then
  CUR_PARENT="$(docker network inspect "$NET_NAME" --format '{{index .Options "parent"}}' 2>/dev/null || true)"
  CUR_SUBNET="$(docker network inspect "$NET_NAME" --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null || true)"
  CUR_GW="$(docker network inspect "$NET_NAME" --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' 2>/dev/null || true)"
  if [ "$CUR_PARENT" = "$PARENT" ] && [ "$CUR_SUBNET" = "$SUBNET" ] && [ "$CUR_GW" = "$GW" ]; then
    ok "已有 Docker 网络 $NET_NAME 与当前配置一致"
  else
    fail "已有 Docker 网络 $NET_NAME 配置不一致（现有 parent=$CUR_PARENT subnet=$CUR_SUBNET gateway=$CUR_GW）。无容器使用时会自动重建；否则请先移除旧容器再执行 docker network rm $NET_NAME"
  fi
else
  ok "尚未创建 Docker 网络 $NET_NAME（平台启动/创建实例时自动创建）"
fi

section "端口与目录"
PORT="$(read_env API_PORT 80)"
if command -v ss >/dev/null 2>&1; then
  if ss -ltnH "sport = :$PORT" 2>/dev/null | grep -q . || ss -ltn 2>/dev/null | grep -qE "[:.]${PORT}[[:space:]]"; then
    if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx 'workshop706-console'; then
      ok "端口 $PORT 当前由平台容器占用（正常）"
    else
      fail "端口 $PORT 已被其他进程占用；可在 .env 设置 API_PORT=其他端口（如 8080）"
    fi
  else
    ok "平台端口 $PORT 空闲"
  fi
else
  warn "未找到 ss 命令，跳过端口 $PORT 占用检查"
fi

if [ -d /data/gpu_users ]; then
  ok "实例数据目录 /data/gpu_users 已存在"
else
  warn "实例数据目录 /data/gpu_users 不存在（compose 启动时会自动创建；迁移旧数据请同步到此目录）"
fi

HOST_DATA="$(read_env HOST_DATA_DIR ./data)"
case "$HOST_DATA" in
  /*) DB_DIR="$HOST_DATA" ;;
  *) DB_DIR="$DIR/${HOST_DATA#./}" ;;
esac
if [ -f "$DB_DIR/pool.db" ]; then
  ok "检测到已有数据库：$DB_DIR/pool.db（迁移会保留旧用户/实例；旧实例 IP 不属于新网段时会自动重新分配）"
else
  ok "未发现旧数据库（$DB_DIR/pool.db），将首次初始化"
fi

if docker image inspect workshop706/desktop:22.04 >/dev/null 2>&1 && docker image inspect workshop706/desktop:24.04 >/dev/null 2>&1; then
  ok "桌面镜像 workshop706/desktop:22.04 与 24.04 已存在"
else
  warn "缺少预装桌面的本地镜像 workshop706/desktop:22.04 / 24.04，需执行 sh deploy/desktop/build.sh 构建"
fi

if crontab -l 2>/dev/null | grep -q 'deploy/autostart.sh'; then
  ok "开机自启动已安装（crontab @reboot）"
else
  warn "未安装开机自启动：可执行 (crontab -l 2>/dev/null; echo \"@reboot /bin/bash $DIR/deploy/autostart.sh >> $DIR/autostart.log 2>&1\") | crontab -"
fi

JWT="$(read_env JWT_SECRET 706-workshop-change-this-secret)"
if [ "$JWT" = "706-workshop-change-this-secret" ] || printf '%s' "$JWT" | grep -q '^请改为'; then
  warn ".env 中的 JWT_SECRET 仍是默认/示例值，请改为长随机字符串"
fi
ADMIN_PW="$(read_env ADMIN_PASSWORD admin706)"
if [ "$ADMIN_PW" = "admin706" ]; then
  warn "ADMIN_PASSWORD 仍是默认 admin706，建议修改或首次登录后立即改密"
fi

section "建议的 .env 实例网络配置"
cat <<EOF
  INSTANCE_NETWORK=$NET_NAME
  INSTANCE_NET_PARENT=$PARENT
  INSTANCE_SUBNET=$SUBNET
  INSTANCE_GATEWAY=$GW
  INSTANCE_IP_START=$POOL_START
  INSTANCE_IP_END=$POOL_END
  INSTANCE_SHIM_IP=$SHIM_IP
  INSTANCE_DNS=$DNS_ENV
  API_PORT=$PORT
EOF
printf '\n（以上也可以全部留空，平台启动时会按默认路由自动探测同样的值）\n'

printf '\n预检结果：FAIL=%s，WARN=%s\n' "$FAIL" "$WARN"
if [ "$FAIL" -gt 0 ]; then
  printf '请先修复 FAIL 项后再部署。\n'
  exit 1
fi
printf '预检通过，可执行：docker compose up -d --build\n'
