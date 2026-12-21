#!/usr/bin/env bash
# 706 算力平台一键部署脚本（Ubuntu 新机：安装依赖 → Docker → NVIDIA 驱动/容器工具 → 配置 → 预检 → 构建启动）
# 用法：把项目代码放到新机后，在项目根目录执行  bash deploy/install.sh
# 也可以直接执行本脚本（脚本会自动定位上一级项目目录）。
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$PROJECT_DIR/.env"
SUDO_PASS=""

step() { printf '\n[步骤] %s\n' "$*"; }
info() { printf '  %s\n' "$*"; }
ok() { printf '  [OK] %s\n' "$*"; }
warn() { printf '  [提示] %s\n' "$*"; }
die() { printf '\n[错误] %s\n' "$*" >&2; exit 1; }

# sudo 封装：密码只保存在当前进程内存，通过标准输入传给 sudo，不落盘、不出现在命令行参数里
if [ "$(id -u)" -eq 0 ]; then
  sudo_run() { "$@"; }
else
  sudo_run() { printf '%s\n' "$SUDO_PASS" | sudo -S -p '' "$@"; }
fi

read_env_value() {
  local key="$1" default="${2:-}" line v
  [ -f "$ENV_FILE" ] || { printf '%s' "$default"; return; }
  line="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" 2>/dev/null | tail -1)"
  if [ -z "$line" ]; then printf '%s' "$default"; return; fi
  v="${line#*=}"
  v="${v%$'\r'}"
  v="${v#\"}"; v="${v%\"}"; v="${v#\'}"; v="${v%\'}"
  printf '%s' "${v:-$default}"
}

set_env_value() {
  local key="$1" val="$2" tmpfile
  tmpfile="$(mktemp)"
  awk -v k="$key" -v v="$val" '
    BEGIN { FS = OFS = "="; found = 0 }
    $1 == k { print k "=" v; found = 1; next }
    { print }
    END { if (!found) print k "=" v }
  ' "$ENV_FILE" >"$tmpfile" && mv "$tmpfile" "$ENV_FILE"
}

detect_primary_ip() {
  local src
  src="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit }}')"
  if [ -z "$src" ]; then
    src="$(hostname -I 2>/dev/null | awk '{print $1}')"
  fi
  printf '%s' "${src:-127.0.0.1}"
}

port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltnH "sport = :$port" 2>/dev/null | grep -q . && return 0
  fi
  return 1
}

# ---------- 0. 项目目录检查 ----------
for f in Dockerfile docker-compose.yml backend frontend .env.example deploy/preflight.sh deploy/autostart.sh; do
  [ -e "$PROJECT_DIR/$f" ] || die "项目目录不完整，缺少 $f（请在 706compute 项目目录中执行本脚本）"
done
cd "$PROJECT_DIR" || die "无法进入项目目录 $PROJECT_DIR"

# ---------- 1. 说明与确认 ----------
cat <<EOF
============================================================
  706 工坊算力平台 · Ubuntu 一键部署
============================================================
项目目录：$PROJECT_DIR
脚本将依次执行：
  1) 检查系统环境（Ubuntu），自动切换国内 apt 镜像并安装基础依赖
  2) 安装 Docker Engine 与 Docker Compose 插件并启动
  3) 检查 NVIDIA 驱动；缺失时自动安装推荐驱动（可能需重启）
  4) 安装并配置 nvidia-container-toolkit（GPU 透传到容器）
  5) 自动配置 Docker 镜像加速站（daemon.json registry-mirrors，无需手动配置镜像源）
  6) 生成 .env 配置（访问地址 / 端口 / 管理员密码 / 自动探测实例网络）
  7) 运行部署预检 deploy/preflight.sh
  8) 构建并启动平台（docker compose up -d --build），等待页面可访问
  9) 预拉取全部平台预设镜像（含 Ubuntu / CentOS 7 / Rocky Linux 9 与 YOLO 全系列）
 10) 可选构建 GNOME 桌面镜像（支持 Ubuntu 22.04/24.04、CentOS 7、Rocky Linux 9）
 11) 安装开机自启动（crontab @reboot）与防火墙放行
============================================================
EOF
printf '\n'
read -r -p "确认开始安装？输入 y 继续，输入 no 取消: " CONFIRM || true
case "${CONFIRM:-}" in
  y|Y|yes|YES) ;;
  *) echo "已取消安装，未做任何更改。"; exit 0 ;;
esac

# ---------- 2. sudo 密码 ----------
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 || die "系统没有 sudo 命令"
  printf '\n'
  read -r -s -p "请输入当前用户的 sudo 密码（仅用于本次安装，不会保存到磁盘）: " SUDO_PASS
  printf '\n'
  if ! printf '%s\n' "$SUDO_PASS" | sudo -S -p '' true 2>/dev/null; then
    unset SUDO_PASS
    die "sudo 密码校验失败，或当前用户没有 sudo 权限"
  fi
  ok "sudo 密码校验通过"
fi
TARGET_USER="${SUDO_USER:-$(id -un)}"
[ "$(id -u)" -eq 0 ] && TARGET_USER="${SUDO_USER:-root}"

# ---------- 3. 系统检查与基础依赖 ----------
step "检查操作系统与基础依赖"
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
else
  die "无法读取 /etc/os-release"
fi
[ "${ID:-}" = "ubuntu" ] || die "本脚本仅支持 Ubuntu（当前系统：${PRETTY_NAME:-未知}）"
ok "系统：${PRETTY_NAME:-Ubuntu}（代号 ${VERSION_CODENAME:-未知}）"
command -v systemctl >/dev/null 2>&1 || die "系统缺少 systemd/systemctl，本脚本需要标准 Ubuntu 系统"
command -v apt-get >/dev/null 2>&1 || die "系统缺少 apt-get"

# 自动切换 Ubuntu 官方 apt 源为最快的国内镜像（原文件备份，不再询问）
pick_fastest_url() {
  local best="" best_t="" url t
  for url in "$@"; do
    t="$(curl -s -o /dev/null -w '%{time_total}' --max-time 6 --connect-timeout 4 "$url" 2>/dev/null || true)"
    [ -n "$t" ] || continue
    if [ -z "$best" ] || awk -v a="$t" -v b="$best_t" 'BEGIN { exit !(a < b) }'; then
      best="$url"; best_t="$t"
    fi
  done
  printf '%s' "$best"
}
CODENAME="${VERSION_CODENAME:-jammy}"
MIRROR_PROBE_URLS=()
MIRROR_HOSTS="mirrors.aliyun.com mirrors.tuna.tsinghua.edu.cn mirrors.ustc.edu.cn repo.huaweicloud.com mirrors.bfsu.edu.cn"
for h in $MIRROR_HOSTS; do
  MIRROR_PROBE_URLS+=("http://$h/ubuntu/dists/$CODENAME/Release")
done
FASTEST_URL="$(pick_fastest_url "${MIRROR_PROBE_URLS[@]}")"
APT_MIRROR_HOST=""
if [ -n "$FASTEST_URL" ]; then
  APT_MIRROR_HOST="${FASTEST_URL#http://}"
  APT_MIRROR_HOST="${APT_MIRROR_HOST%%/*}"
fi
if [ -n "$APT_MIRROR_HOST" ]; then
  MIRROR_DIR=/etc/apt/706-backup-sources
  sudo_run mkdir -p "$MIRROR_DIR" 2>/dev/null || true
  FOUND_SRC=0
  for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
    sudo_run test -f "$f" || continue
    if sudo_run grep -qE '(archive|security)\.ubuntu\.com' "$f" 2>/dev/null; then
      base="$(basename "$f")"
      sudo_run test -f "$MIRROR_DIR/$base" || sudo_run cp -f "$f" "$MIRROR_DIR/$base" 2>/dev/null || true
      sudo_run sed -i \
        -e "s|https\?://\(cn\.\)\?archive\.ubuntu\.com/ubuntu|http://$APT_MIRROR_HOST/ubuntu|g" \
        -e "s|https\?://security\.ubuntu\.com/ubuntu|http://$APT_MIRROR_HOST/ubuntu|g" \
        "$f" || true
      FOUND_SRC=1
    fi
  done
  if [ "$FOUND_SRC" = "1" ]; then
    ok "已自动将 apt 源切换为 $APT_MIRROR_HOST（原配置备份在 $MIRROR_DIR）"
  else
    info "未发现 Ubuntu 官方 apt 源，保持当前配置"
  fi
else
  warn "未探测到可用的国内 apt 镜像，保留当前软件源"
fi

info "更新 apt 软件源并安装基础工具..."
sudo_run apt-get update -y >/dev/null 2>&1 || sudo_run apt-get update -y || die "apt-get update 失败，请检查网络/软件源"
sudo_run env DEBIAN_FRONTEND=noninteractive apt-get install -y \
  ca-certificates curl gnupg lsb-release sudo iproute2 iputils-ping pciutils cron rsync python3 \
  >/dev/null 2>&1 || die "基础依赖安装失败"
ok "基础工具就绪"

# ---------- 4. Docker Engine + Compose ----------
step "安装 Docker Engine 与 Docker Compose 插件"
install_docker() {
  if command -v docker >/dev/null 2>&1 && sudo_run docker info >/dev/null 2>&1 && sudo_run docker compose version >/dev/null 2>&1; then
    ok "Docker 与 Compose 已安装且可用，跳过安装"
    return 0
  fi
  local arch repo_ok=0 repo base
  arch="$(dpkg --print-architecture)"
  sudo_run install -m 0755 -d /etc/apt/keyrings
  for base in "https://mirrors.aliyun.com/docker-ce/linux/ubuntu" "https://download.docker.com/linux/ubuntu"; do
    info "尝试从 $base 配置 Docker 软件源..."
    if sudo_run sh -c 'curl -fsSL --max-time 25 "$1/gpg" -o /tmp/706-docker-gpgkey && gpg --dearmor -o /etc/apt/keyrings/docker.gpg /tmp/706-docker-gpgkey && rm -f /tmp/706-docker-gpgkey' sh "$base" 2>/dev/null; then
      repo="$base"
      repo_ok=1
      break
    fi
  done
  if [ "$repo_ok" = "1" ]; then
    DOCKER_LIST_TMP="$(mktemp)"
    printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] %s %s stable\n' \
      "$arch" "$repo" "${VERSION_CODENAME:-jammy}" >"$DOCKER_LIST_TMP"
    sudo_run install -m 0644 "$DOCKER_LIST_TMP" /etc/apt/sources.list.d/docker.list
    rm -f "$DOCKER_LIST_TMP"
    sudo_run apt-get update -y >/dev/null 2>&1 || true
    if sudo_run env DEBIAN_FRONTEND=noninteractive apt-get install -y \
      docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null 2>&1; then
      ok "Docker CE 安装完成"
    else
      warn "Docker CE 安装失败，尝试回退到 Ubuntu 自带 docker.io..."
      repo_ok=0
    fi
  fi
  if [ "$repo_ok" = "0" ]; then
    sudo_run rm -f /etc/apt/sources.list.d/docker.list /etc/apt/keyrings/docker.gpg 2>/dev/null || true
    sudo_run env DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io docker-compose-v2 >/dev/null 2>&1 \
      || die "Docker 安装失败，请检查网络与 apt 源"
    ok "已通过 Ubuntu 软件源安装 docker.io + docker-compose-v2"
  fi
  sudo_run systemctl enable docker >/dev/null 2>&1 || true
  sudo_run systemctl start docker || die "Docker 服务启动失败"
  local i
  for i in $(seq 1 20); do
    sudo_run docker info >/dev/null 2>&1 && break
    sleep 1
  done
  sudo_run docker info >/dev/null 2>&1 || die "Docker 服务未能就绪"
  sudo_run docker compose version >/dev/null 2>&1 || die "docker compose 插件不可用"
  ok "Docker 服务已启动：$(sudo_run docker --version | head -1)"
}
install_docker
if id "$TARGET_USER" >/dev/null 2>&1; then
  sudo_run usermod -aG docker "$TARGET_USER" >/dev/null 2>&1 || true
  info "已将用户 $TARGET_USER 加入 docker 组（重新登录后可直接运行 docker 命令）"
fi

# ---------- 5. GPU 驱动与 nvidia-container-toolkit ----------
step "检查 NVIDIA GPU 驱动"
HAS_GPU=0
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
  HAS_GPU=1
  ok "NVIDIA 驱动正常：$(nvidia-smi -L 2>/dev/null | grep -c '^GPU ') 张 GPU"
elif lspci -nn 2>/dev/null | grep -qi 'NVIDIA'; then
  info "检测到 NVIDIA GPU 但尚无驱动，正在安装 Ubuntu 推荐驱动（可能需要几分钟）..."
  sudo_run env DEBIAN_FRONTEND=noninteractive apt-get install -y ubuntu-drivers-common pciutils >/dev/null 2>&1 \
    || sudo_run env DEBIAN_FRONTEND=noninteractive apt-get install -y ubuntu-drivers-common >/dev/null 2>&1 || true
  if command -v ubuntu-drivers >/dev/null 2>&1; then
    sudo_run ubuntu-drivers install >/dev/null 2>&1 || sudo_run ubuntu-drivers autoinstall >/dev/null 2>&1 || true
  fi
  # 尝试加载驱动后再次检查
  sudo_run modprobe nvidia >/dev/null 2>&1 || true
  if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
    HAS_GPU=1
    ok "NVIDIA 驱动安装完成"
  else
    echo ""
    echo "  驱动已尝试安装，但当前尚未生效（通常需要重启系统，且需在 BIOS 中关闭 Secure Boot 或完成 MOK 注册）。"
    read -r -p "  输入 y 立即重启（重启后请重新执行 bash deploy/install.sh 继续安装）；其他键退出: " RB || true
    case "${RB:-}" in
      y|Y|yes|YES) sudo_run reboot; exit 0 ;;
      *) echo "  请重启系统后重新运行本脚本，已完成的步骤会自动跳过。"; exit 0 ;;
    esac
  fi
else
  warn "未检测到 NVIDIA GPU：跳过驱动与 GPU 透传配置（平台仍会启动，但无法创建 GPU 实例）"
fi

step "安装 NVIDIA 容器工具（nvidia-container-toolkit）"
if [ "$HAS_GPU" = "1" ]; then
  if ! command -v nvidia-ctk >/dev/null 2>&1; then
    info "添加 NVIDIA 官方 apt 源并安装 nvidia-container-toolkit..."
    if sudo_run bash -c 'curl -fsSL --max-time 30 https://nvidia.github.io/libnvidia-container/gpgkey -o /tmp/706-nvidia-gpgkey && gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg /tmp/706-nvidia-gpgkey && rm -f /tmp/706-nvidia-gpgkey' 2>/dev/null; then
      sudo_run bash -c 'curl -fsSL --max-time 30 https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | sed "s#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g" > /etc/apt/sources.list.d/nvidia-container-toolkit.list' 2>/dev/null || true
      sudo_run apt-get update -y >/dev/null 2>&1 || true
      sudo_run env DEBIAN_FRONTEND=noninteractive apt-get install -y nvidia-container-toolkit >/dev/null 2>&1 || true
    fi
    if ! command -v nvidia-ctk >/dev/null 2>&1; then
      warn "官方源安装失败，回退到 Ubuntu 软件源中的 nvidia-container-toolkit..."
      sudo_run rm -f /etc/apt/sources.list.d/nvidia-container-toolkit.list \
        /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg 2>/dev/null || true
      sudo_run apt-get update -y >/dev/null 2>&1 || true
      sudo_run env DEBIAN_FRONTEND=noninteractive apt-get install -y nvidia-container-toolkit >/dev/null 2>&1 || true
    fi
  fi
  command -v nvidia-ctk >/dev/null 2>&1 || die "nvidia-container-toolkit 安装失败，请手动安装后重试"
  sudo_run nvidia-ctk runtime configure --runtime=docker >/dev/null 2>&1 || die "配置 Docker nvidia runtime 失败"
  sudo_run systemctl restart docker || die "重启 Docker 失败"
  i=0
  for i in $(seq 1 20); do
    sudo_run docker info >/dev/null 2>&1 && break
    sleep 1
  done
  if sudo_run docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q nvidia; then
    ok "nvidia-container-toolkit 已安装并注册到 Docker"
  else
    warn "Docker runtimes 中暂未看到 nvidia，preflight 会进一步检查"
  fi
else
  warn "无 GPU，跳过 nvidia-container-toolkit 安装"
fi

# ---------- 5.5 自动配置 Docker 镜像加速站（docker pull / docker build 走国内源，无需手动配 daemon.json） ----------
step "配置 Docker 镜像加速站"
configure_docker_mirrors() {
  local m code selected=() in_tmp json_tmp i
  for m in docker.m.daocloud.io docker.1ms.run docker.xuanyuan.me; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 6 "https://$m/v2/" 2>/dev/null || true)"
    case "$code" in
      200|401) selected+=("https://$m") ;;
    esac
  done
  if [ "${#selected[@]}" -eq 0 ]; then
    warn "未探测到可用的 Docker 镜像加速站，保留现有 Docker 配置"
    return 0
  fi
  in_tmp="$(mktemp)"
  json_tmp="$(mktemp)"
  if sudo_run test -f /etc/docker/daemon.json 2>/dev/null; then
    sudo_run cat /etc/docker/daemon.json >"$in_tmp" 2>/dev/null || true
  fi
  if ! python3 - "$in_tmp" "$json_tmp" "${selected[@]}" <<'PY'
import json, sys
src, dst, mirrors = sys.argv[1], sys.argv[2], sys.argv[3:]
text = ""
try:
    with open(src, "r", encoding="utf-8") as fh:
        text = fh.read().strip()
except OSError:
    text = ""
data = {}
if text:
    data = json.loads(text)
    if not isinstance(data, dict):
        raise SystemExit(1)
existing = data.get("registry-mirrors") or []
merged = list(existing if isinstance(existing, list) else [])
for m in mirrors:
    if m not in merged:
        merged.append(m)
data["registry-mirrors"] = merged
with open(dst, "w", encoding="utf-8") as fh:
    json.dump(data, fh, indent=2, ensure_ascii=False)
PY
  then
    warn "现有 /etc/docker/daemon.json 不是合法 JSON 或合并失败，跳过 Docker 镜像加速配置"
    rm -f "$in_tmp" "$json_tmp"
    return 0
  fi
  sudo_run mkdir -p /etc/docker
  sudo_run install -m 0644 "$json_tmp" /etc/docker/daemon.json || { rm -f "$in_tmp" "$json_tmp"; warn "写入 /etc/docker/daemon.json 失败"; return 0; }
  rm -f "$in_tmp" "$json_tmp"
  if sudo_run systemctl restart docker; then
    i=0
    for i in $(seq 1 30); do
      sudo_run docker info >/dev/null 2>&1 && break
      sleep 1
    done
    ok "已配置 Docker 镜像加速站：${selected[*]}"
  else
    warn "重启 Docker 失败，镜像加速配置将在下次 Docker 启动时生效"
  fi
}
configure_docker_mirrors

# ---------- 6. .env 配置 ----------
step "配置环境变量（.env）"
GENERATE_ENV=1
if [ -f "$ENV_FILE" ]; then
  read -r -p "  检测到已有 .env，是否保留现有配置？[Y/n]: " KEEP || true
  case "${KEEP:-Y}" in
    y|Y|yes|YES|"") GENERATE_ENV=0 ;;
    *) backup="$ENV_FILE.bak.$(date +%Y%m%d%H%M%S)"; cp -f "$ENV_FILE" "$backup"; info "已备份原配置到 $backup"; GENERATE_ENV=1 ;;
  esac
fi
if [ "$GENERATE_ENV" = "0" ]; then
  ok "保留现有 .env 配置"
else
  cp -f .env.example "$ENV_FILE" || die "无法创建 .env"
  chmod 600 "$ENV_FILE"
  DEF_HOST="$(detect_primary_ip)"
  read -r -p "  平台访问地址 PUBLIC_HOST（浏览器访问用的服务器 IP/域名）[$DEF_HOST]: " IN_HOST || true
  IN_HOST="${IN_HOST:-$DEF_HOST}"
  while true; do
    read -r -p "  平台访问端口 API_PORT（80 被占用可改如 8080）[80]: " IN_PORT || true
    IN_PORT="${IN_PORT:-80}"
    case "$IN_PORT" in
      ''|*[!0-9]*) warn "端口必须是数字，请重新输入"; continue ;;
    esac
    if [ "$IN_PORT" -lt 1 ] || [ "$IN_PORT" -gt 65535 ]; then warn "端口范围 1-65535"; continue; fi
    if [ "$IN_PORT" != "80" ] && port_in_use "$IN_PORT"; then warn "端口 $IN_PORT 已被占用，请换一个"; continue; fi
    break
  done
  read -r -p "  管理员账号 ADMIN_USER [admin]: " IN_ADMIN || true
  IN_ADMIN="${IN_ADMIN:-admin}"
  read -r -s -p "  管理员密码 ADMIN_PASSWORD [留空使用默认 admin706，建议登录后修改]: " IN_PW; printf '\n'
  IN_PW="${IN_PW:-admin706}"
  read -r -p "  是否现在构建 GNOME 桌面镜像（a=全部4个 / u=Ubuntu 22.04+24.04 / c=CentOS 7+Rocky 9 / N=跳过）[N]: " BUILD_DESKTOP_CHOICE || true
  case "${BUILD_DESKTOP_CHOICE:-}" in
    a|A|all|ALL|y|Y|yes|YES) BUILD_DESKTOP_TARGETS="24.04 22.04 centos7 rocky9" ;;
    u|U|ubuntu|UBUNTU) BUILD_DESKTOP_TARGETS="24.04 22.04" ;;
    c|C|centos|CENTOS|rocky|ROCKY) BUILD_DESKTOP_TARGETS="centos7 rocky9" ;;
    *) BUILD_DESKTOP_TARGETS="" ;;
  esac
  JWT="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  set_env_value PUBLIC_HOST "$IN_HOST"
  set_env_value API_PORT "$IN_PORT"
  set_env_value ADMIN_USER "$IN_ADMIN"
  set_env_value ADMIN_PASSWORD "$IN_PW"
  set_env_value JWT_SECRET "$JWT"
  set_env_value HOST_DATA_DIR "$PROJECT_DIR/data"
  ok "已生成 $ENV_FILE（实例网络参数留空，平台启动时自动探测）"
fi
PUBLIC_HOST="$(read_env_value PUBLIC_HOST 127.0.0.1)"
API_PORT="$(read_env_value API_PORT 80)"
PRESET_REGISTRY="$(read_env_value PRESET_REGISTRY docker.m.daocloud.io)"
HOST_DATA_DIR="$(read_env_value HOST_DATA_DIR ./data)"
mkdir -p "$PROJECT_DIR/data" 2>/dev/null || true

# 校验镜像站可用性：不可用时自动换成其他可用的国内镜像站（构建基础镜像、拉取预设/桌面镜像都走它）
registry_reachable() {
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 6 "https://$1/v2/" 2>/dev/null || true)"
  case "$code" in 200|401) return 0 ;; *) return 1 ;; esac
}
if ! registry_reachable "$PRESET_REGISTRY"; then
  for cand in docker.m.daocloud.io docker.1ms.run docker.xuanyuan.me; do
    if registry_reachable "$cand"; then
      info "镜像站 $PRESET_REGISTRY 当前不可用，自动改用 $cand"
      set_env_value PRESET_REGISTRY "$cand"
      PRESET_REGISTRY="$cand"
      break
    fi
  done
fi
ok "镜像站：$PRESET_REGISTRY"

# ---------- 7. 预检 ----------
step "运行部署预检（deploy/preflight.sh）"
chmod +x "$PROJECT_DIR/deploy/preflight.sh" "$PROJECT_DIR/deploy/autostart.sh" "$PROJECT_DIR/deploy/install.sh" "$PROJECT_DIR/deploy/pull-presets.sh" "$PROJECT_DIR/deploy/desktop/build.sh" 2>/dev/null || true
# preflight 会用 docker 命令；当前会话的 docker 组尚未生效，所以以 root 权限运行
if ! sudo_run env ENV_FILE="$ENV_FILE" bash "$PROJECT_DIR/deploy/preflight.sh"; then
  echo ""
  read -r -p "  预检存在 FAIL 项。输入 y 忽略并继续尝试启动，其他键退出并修复: " FORCE || true
  case "${FORCE:-}" in y|Y|yes|YES) warn "已选择忽略预检失败项继续" ;; *) die "预检未通过，已停止" ;; esac
fi

# ---------- 8. 构建并启动平台 ----------
step "构建并启动 706 算力平台（首次构建需要几分钟）"
info "执行 docker compose up -d --build ..."
if ! (cd "$PROJECT_DIR" && sudo_run docker compose up -d --build); then
  die "平台构建/启动失败，请查看上方 Docker 输出"
fi

info "等待平台就绪（http://127.0.0.1:${API_PORT}/）..."
READY=0
for i in $(seq 1 60); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${API_PORT}/" 2>/dev/null || true)"
  if [ "$CODE" = "200" ] || [ "$CODE" = "302" ]; then
    READY=1
    break
  fi
  sleep 2
done
if [ "$READY" != "1" ]; then
  echo "  platform 日志（最后 30 行）："
  (cd "$PROJECT_DIR" && sudo_run docker compose logs --tail 30 compute 2>&1) | sed 's/^/    /'
  die "平台启动后 120 秒内未能访问，请检查上方日志"
fi
ok "平台已响应（HTTP $CODE）"

# ---------- 8.5 预拉取平台预设镜像（含 Ubuntu / CentOS 7 / Rocky 9 与 YOLO 全系列） ----------
if [ "${SKIP_PREPULL:-0}" = "1" ]; then
  info "已设置 SKIP_PREPULL=1，跳过预设镜像预拉取（稍后可执行 sudo bash deploy/pull-presets.sh）"
else
  step "预拉取平台预设镜像（含 Ubuntu / CentOS 7 / Rocky Linux 9 与 YOLO 训练镜像）"
  if (cd "$PROJECT_DIR" && sudo_run env ENV_FILE="$ENV_FILE" PRESET_REGISTRY="$PRESET_REGISTRY" bash "$PROJECT_DIR/deploy/pull-presets.sh"); then
    ok "所有预设镜像已预拉取到宿主机本地缓存"
  else
    warn "部分预设镜像拉取失败，平台已正常运行，稍后可执行 sudo bash deploy/pull-presets.sh 重试"
  fi
fi

# ---------- 9. 可选：构建 GNOME 桌面镜像（Ubuntu 22.04/24.04 / CentOS 7 / Rocky Linux 9） ----------
if [ -n "${BUILD_DESKTOP_TARGETS:-}" ]; then
  step "构建预装 GNOME 桌面镜像（目标：$BUILD_DESKTOP_TARGETS）"
  # shellcheck disable=SC2086
  if (cd "$PROJECT_DIR" && sudo_run env PRESET_REGISTRY="$PRESET_REGISTRY" sh deploy/desktop/build.sh $BUILD_DESKTOP_TARGETS); then
    ok "桌面镜像构建完成（$BUILD_DESKTOP_TARGETS）"
  else
    warn "桌面镜像构建失败，可稍后手动执行：PRESET_REGISTRY=$PRESET_REGISTRY sh deploy/desktop/build.sh $BUILD_DESKTOP_TARGETS"
  fi
else
  info "未构建桌面镜像；需要时可执行："
  info "  全部 4 个：PRESET_REGISTRY=$PRESET_REGISTRY sh deploy/desktop/build.sh"
  info "  仅 CentOS 7 + Rocky 9：sudo bash deploy/pull-presets.sh centos --with-desktop"
fi

# ---------- 10. 开机自启动 ----------
step "安装开机自启动（crontab @reboot）"
CRON_LINE="@reboot /bin/bash $PROJECT_DIR/deploy/autostart.sh >> $PROJECT_DIR/autostart.log 2>&1"
install_crontab() {
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ]; then
    if crontab -u "$SUDO_USER" -l 2>/dev/null | grep -qF "$PROJECT_DIR/deploy/autostart.sh"; then
      ok "用户 $SUDO_USER 的开机自启动已存在，跳过"
    else
      (crontab -u "$SUDO_USER" -l 2>/dev/null; echo "$CRON_LINE") | crontab -u "$SUDO_USER" - && ok "已为用户 $SUDO_USER 安装开机自启动"
    fi
  else
    if crontab -l 2>/dev/null | grep -qF "$PROJECT_DIR/deploy/autostart.sh"; then
      ok "开机自启动已存在，跳过"
    else
      (crontab -l 2>/dev/null; echo "$CRON_LINE") | crontab - && ok "已安装开机自启动"
    fi
  fi
}
if command -v crontab >/dev/null 2>&1; then
  sudo_run systemctl enable cron >/dev/null 2>&1 || true
  install_crontab || warn "crontab 安装失败，请手动添加：$CRON_LINE"
else
  warn "系统缺少 crontab（cron 未安装），跳过开机自启动"
fi

# 防火墙：如启用了 ufw，放行平台端口（实例直接接入局域网不经过宿主机映射）
if command -v ufw >/dev/null 2>&1; then
  if sudo_run ufw status 2>/dev/null | grep -q "Status: active"; then
    sudo_run ufw allow "${API_PORT}/tcp" >/dev/null 2>&1 && ok "已在 ufw 中放行平台端口 ${API_PORT}/tcp"
  fi
fi

# ---------- 11. 完成 ----------
URL="http://${PUBLIC_HOST}"
[ "$API_PORT" = "80" ] || URL="http://${PUBLIC_HOST}:${API_PORT}"
printf '\n============================================================\n'
printf '  部署完成！\n'
printf '  平台地址：%s\n' "$URL"
printf '  使用文档：%s/guide\n' "$URL"
printf '  MCP 端点：%s/mcp\n' "$URL"
printf '  本机地址：http://127.0.0.1:%s\n' "$API_PORT"
printf '  管理员账号：%s\n' "$(read_env_value ADMIN_USER admin)"
printf '  实例网络：留空自动探测（/24 网络下默认使用 .100–.199，shim 使用 .250）\n'
printf '  预设镜像：已预拉取缓存（补拉全部：sudo bash deploy/pull-presets.sh）\n'
printf '  CentOS/Rocky 一键拉取+桌面：sudo bash deploy/pull-presets.sh centos --with-desktop\n'
printf '  开机自启动：crontab @reboot → deploy/autostart.sh\n'
printf '  提示：当前用户加入 docker 组后需重新登录才能免 sudo 使用 docker 命令。\n'
printf '  提示：请在路由器/DHCP 上预留实例 IP 池，避免与自动分配地址冲突。\n'
printf '============================================================\n'
