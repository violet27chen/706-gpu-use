from __future__ import annotations

import ipaddress
import logging
import os
import re
import shlex
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Set, Tuple

import docker
from docker.errors import APIError, DockerException, ImageNotFound, NotFound
from docker.models.containers import Container
from docker.types import DeviceRequest, Mount, Ulimit
from sqlalchemy.orm import Session

from . import config, vgpu
from .models import Instance

LABEL_MANAGED = "workshop706.managed"
LABEL_INSTANCE_ID = "workshop706.instance_id"
LABEL_OWNER = "workshop706.owner"
LABEL_GPU_IDS = "workshop706.gpu_ids"
LABEL_SSH_PORT = "workshop706.ssh_port"
LABEL_DESKTOP_PORT = "workshop706.desktop_port"
LABEL_DESKTOP_ENABLED = "workshop706.desktop_enabled"
LABEL_IP = "workshop706.ip"
LABEL_RUNTIME = "workshop706.runtime"
LABEL_REPLACES = "workshop706.replaces"

_client: Optional[docker.DockerClient] = None
_image_locks: Dict[str, threading.Lock] = {}
_image_locks_guard = threading.Lock()
_services_ready: Dict[int, Tuple[str, str, str]] = {}
log = logging.getLogger("workshop706")

# Docker API 读超时：创建带多张 GPU 的容器、commit 大镜像、拉取镜像层时，
# daemon 可能数分钟无响应。默认 30s 过短，会把"仍在处理"误判为失败。
DOCKER_API_TIMEOUT = int(os.environ.get("DOCKER_API_TIMEOUT", "300"))


def get_client() -> docker.DockerClient:
    global _client
    if _client is None:
        _client = docker.from_env(timeout=DOCKER_API_TIMEOUT)
    return _client


def is_timeout_error(exc: BaseException) -> bool:
    """判断是否为 Docker/HTTP 读超时异常。"""
    if isinstance(exc, (TimeoutError,)):
        return True
    text = f"{type(exc).__name__}: {exc}".lower()
    return "timed out" in text or "timeout" in text


def docker_available() -> bool:
    try:
        get_client().ping()
        return True
    except (DockerException, APIError, OSError):
        return False


def headless_image_for(image: str) -> str:
    prepared = config.HEADLESS_IMAGE_MAP.get(image)
    if not prepared:
        return image
    try:
        get_client().images.get(prepared)
    except NotFound:
        return image
    return prepared


def container_name(owner: str, name: str) -> str:
    raw = re.sub(r"[^A-Za-z0-9_-]", "-", f"706-{owner}-{name}")
    return raw[:80]


def managed_containers() -> List[Container]:
    try:
        return get_client().containers.list(
            all=True, filters={"label": [f"{LABEL_MANAGED}=true"]}
        )
    except (DockerException, APIError, OSError):
        return []


def _same_subnet(left: str, right: str) -> bool:
    try:
        return ipaddress.ip_network(left, strict=False) == ipaddress.ip_network(right, strict=False)
    except ValueError:
        return (left or "").strip() == (right or "").strip()


def ensure_lan_network():
    """确保 ipvlan L2 实例网络存在：容器直接接入宿主机所在局域网，独立 IP、无需端口映射。

    如果已存在的同名网络与当前配置的网卡/子网/网关不一致（常见于换机器或调整网段后残留的
    Docker 网络），未挂载容器时自动重建；仍在使用中则明确报错，避免静默用错网络。
    """
    client = get_client()
    existing = None
    try:
        existing = client.networks.get(config.INSTANCE_NETWORK)
    except NotFound:
        existing = None
    except (DockerException, APIError) as exc:
        log.warning("查询实例网络 %s 失败：%s", config.INSTANCE_NETWORK, exc)
    if existing is not None:
        attrs = existing.attrs or {}
        options = attrs.get("Options") or {}
        ipam_cfg = ((attrs.get("IPAM") or {}).get("Config") or [{}])[0]
        same = (
            attrs.get("Driver") == "ipvlan"
            and (options.get("parent") or "") == config.INSTANCE_NET_PARENT
            and (options.get("ipvlan_mode") or "l2") == "l2"
            and _same_subnet(ipam_cfg.get("Subnet") or "", config.INSTANCE_SUBNET)
            and str(ipam_cfg.get("Gateway") or "").strip() == config.INSTANCE_GATEWAY
        )
        if same:
            return existing
        conflict = (
            f"已存在的实例网络 {config.INSTANCE_NETWORK} 配置不一致（现有 parent={options.get('parent')}, "
            f"subnet={ipam_cfg.get('Subnet')}, gateway={ipam_cfg.get('Gateway')}；当前配置 parent="
            f"{config.INSTANCE_NET_PARENT}, subnet={config.INSTANCE_SUBNET}, gateway={config.INSTANCE_GATEWAY}）"
        )
        attached = attrs.get("Containers") or {}
        if not attached:
            try:
                existing.remove()
                log.warning("%s，已无容器使用，自动重建", conflict)
                existing = None
            except (DockerException, APIError) as exc:
                raise RuntimeError(f"{conflict}，且自动删除失败：{exc}") from exc
        else:
            raise RuntimeError(
                f"{conflict}。请停止并移除使用该网络的旧容器后执行 docker network rm {config.INSTANCE_NETWORK}"
            )
    if existing is not None:
        return existing
    try:
        return client.api.create_network(
            config.INSTANCE_NETWORK,
            driver="ipvlan",
            options={
                "parent": config.INSTANCE_NET_PARENT,
                "ipvlan_mode": "l2",
            },
            ipam={
                "Driver": "default",
                "Config": [
                    {
                        "Subnet": config.INSTANCE_SUBNET,
                        "Gateway": config.INSTANCE_GATEWAY,
                    }
                ],
            },
            check_duplicate=True,
        )
    except APIError as exc:
        # 并发创建时可能已被其他线程创建
        if "already exists" in str(exc).lower():
            return client.networks.get(config.INSTANCE_NETWORK)
        raise RuntimeError(f"创建实例网络 {config.INSTANCE_NETWORK} 失败：{exc}") from exc


SERVICE_MANAGER_INSTALL = r"""
install_706_service() {
  mkdir -p /usr/local/bin /etc || return 1
  service_id_tmp=$(mktemp /etc/.706-service-id.XXXXXX) || return 1
  service_bin_tmp=$(mktemp /usr/local/bin/.706-service.XXXXXX) || { rm -f "$service_id_tmp"; return 1; }
  if ! cat > "$service_bin_tmp" <<'__706_SERVICE_MANAGER_EOF__'
__706_SERVICE_MANAGER_SOURCE__
__706_SERVICE_MANAGER_EOF__
  then
    rm -f "$service_bin_tmp" "$service_id_tmp"
    return 1
  fi
  if printf '%s\n' "$1" > "$service_id_tmp" &&
     chmod 755 "$service_bin_tmp" && chmod 644 "$service_id_tmp" &&
     mv -f "$service_id_tmp" /etc/706-service-id &&
     mv -f "$service_bin_tmp" /usr/local/bin/706-service; then
    return 0
  fi
  rm -f "$service_bin_tmp" "$service_id_tmp"
  return 1
}
""".replace("__706_SERVICE_MANAGER_SOURCE__", Path(__file__).with_name("instance_service.sh").read_text(encoding="utf-8").rstrip())


INIT_SCRIPT = r"""#!/bin/sh
export DEBIAN_FRONTEND=noninteractive
LOG=/var/log/706-init.log
STATUS=/var/log/706-init.status
PROGRESS=/var/log/706-init.progress
mkdir -p /run/sshd /var/run/sshd /var/log
: > "$LOG"
[ "$NO_KEEPALIVE" = "1" ] || rm -f "$STATUS"
echo "0|启动容器" > "$PROGRESS"
log() { echo "[706-init] $*" >> "$LOG"; }
set_progress() { echo "$1|$2" > "$PROGRESS"; log "progress $1% $2"; }
__706_SERVICE_MANAGER_INSTALL__
proc_alive() {
  ps -eo stat=,comm= 2>/dev/null | awk -v c="$1" '$1 !~ /^Z/ && $2 == c {f=1} END {exit !f}'
}

# 探测容器内本地端口是否已在监听（优先 bash /dev/tcp，没有 bash 时退回 nc）
port_open() {
  if command -v bash >/dev/null 2>&1; then
    timeout 2 bash -c "exec 3<>/dev/tcp/127.0.0.1/$1" >/dev/null 2>&1
    return $?
  fi
  if command -v nc >/dev/null 2>&1; then
    nc -z 127.0.0.1 "$1" >/dev/null 2>&1
    return $?
  fi
  return 1
}

# 内网无海外环境：apt 全部走国内镜像（只用 http，精简镜像通常没有 ca-certificates）
APT_OPTS="-o Acquire::http::Timeout=10 -o Acquire::https::Timeout=15 -o Acquire::Retries=1 -o Acquire::ForceIPv4=true -o Acquire::Languages=none -o Acquire::Check-Valid-Until=false -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold"

DISTRO=ubuntu
CODENAME=""
if [ -r /etc/os-release ]; then
  . /etc/os-release
  [ "${ID:-}" = "debian" ] && DISTRO=debian
  CODENAME="${VERSION_CODENAME:-${UBUNTU_CODENAME:-}}"
fi
[ -n "$CODENAME" ] || CODENAME=jammy

# 统一改用一份精简源（主仓 + 安全仓），并停用镜像自带的所有源
# （PyTorch/CUDA 等镜像常带 nvidia 海外源，不关掉会导致 apt update 整体失败）
configure_apt() {
  BASE="$1"
  mkdir -p /etc/apt/sources.list.d /var/lib/apt/lists/partial
  for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
    [ -f "$f" ] || continue
    case "$f" in *706-mirror.list) continue ;; esac
    mv "$f" "$f.706orig" 2>/dev/null || true
  done
  rm -rf /var/lib/apt/lists/* 2>/dev/null || true
  mkdir -p /var/lib/apt/lists/partial
  rm -f /etc/apt/sources.list.d/706-mirror.list
  if [ "$DISTRO" = "debian" ]; then
    printf 'deb %s/debian %s main contrib non-free\n' "$BASE" "$CODENAME" > /etc/apt/sources.list.d/706-mirror.list
  else
    printf 'deb %s/ubuntu %s main universe\ndeb %s/ubuntu %s-security main universe\ndeb %s/ubuntu %s-updates main universe\n' "$BASE" "$CODENAME" "$BASE" "$CODENAME" "$BASE" "$CODENAME" > /etc/apt/sources.list.d/706-mirror.list
  fi
}

apt_ready_check() {
  if [ "$NEED_SSHD" = "1" ] && ! apt-cache show openssh-server >/dev/null 2>&1; then return 1; fi
  if [ "$NEED_DESKTOP" = "1" ]; then
    if [ "$DISTRO" = "ubuntu" ]; then
      apt-cache show ubuntu-session >/dev/null 2>&1 || return 1
    else
      apt-cache show gnome-shell >/dev/null 2>&1 || return 1
    fi
  fi
  return 0
}

apt_update() {
  set_progress 5 "更新软件源"
  # 服务器实测：中科大 / 华为云 / 清华 / 北外速度 5-29MB/s，阿里云被限速到 ~150KB/s，放最后兜底
  for BASE in "http://mirrors.ustc.edu.cn" "http://repo.huaweicloud.com" "http://mirrors.tuna.tsinghua.edu.cn" "http://mirrors.bfsu.edu.cn" "http://mirrors.aliyun.com"; do
    configure_apt "$BASE"
    log "apt-get update via $BASE"
    if timeout 120 apt-get $APT_OPTS update -qq >> "$LOG" 2>&1 && apt_ready_check; then
      log "apt index ready via $BASE"
      set_progress 20 "软件源就绪"
      return 0
    fi
    log "apt update failed/incomplete via $BASE"
  done
  return 1
}

NEED_SSHD=0
[ -x /usr/sbin/sshd ] || NEED_SSHD=1
NEED_DESKTOP=0
if [ "$DESKTOP_ENABLED" = "1" ]; then
  for b in Xvfb x11vnc websockify gnome-shell gnome-session gnome-terminal; do
    command -v "$b" >/dev/null 2>&1 || NEED_DESKTOP=1
  done
  [ -d /usr/share/novnc ] || NEED_DESKTOP=1
fi

__706_INSTALL_RPM_SSH__

APT_READY=0
PKG_MGR=""
if [ "$NEED_SSHD" = "1" ] || [ "$NEED_DESKTOP" = "1" ]; then
  if command -v apt-get >/dev/null 2>&1; then
    PKG_MGR="apt"
    if apt_update; then APT_READY=1; fi
  elif command -v dnf >/dev/null 2>&1; then
    PKG_MGR="dnf"
  elif command -v yum >/dev/null 2>&1; then
    PKG_MGR="yum"
  else
    log "container has no supported package manager (apt-get/dnf/yum), cannot install sshd/desktop"
  fi
fi

if [ "$NEED_SSHD" = "1" ]; then
  if [ "$PKG_MGR" = "apt" ] && [ "$APT_READY" = "1" ]; then
    set_progress 25 "安装 OpenSSH"
    log "installing openssh-server via apt-get"
    timeout 300 apt-get $APT_OPTS install -y -qq --no-install-recommends openssh-server >> "$LOG" 2>&1 || log "openssh-server install failed"
  elif [ "$PKG_MGR" = "dnf" ] || [ "$PKG_MGR" = "yum" ]; then
    set_progress 25 "安装 OpenSSH"
    if ! install_rpm_ssh "$PKG_MGR" "${ID:-}" "${VERSION_ID:-}" >> "$LOG" 2>&1; then
      tail -n 6 "$LOG" | sed 's/^/[706-init] /' >> "$LOG"
      echo "error:无法从软件源安装 OpenSSH" > "$STATUS"
      [ "$NO_KEEPALIVE" = "1" ] && exit 1
      exec tail -f /dev/null
    fi
  fi
else
  set_progress 45 "OpenSSH 已安装"
fi
[ -x /usr/sbin/sshd ] && set_progress 50 "OpenSSH 已安装"

# ---------- 桌面（GNOME：Ubuntu / CentOS / Rocky）配置与启动 ----------
write_desktop_scripts() {
  mkdir -p /usr/local/bin
  cat > /usr/local/bin/706-start-desktop <<'DESKTOP_EOF'
#!/bin/sh
# 706 工坊：在 Xvfb 上启动真实 GNOME 桌面（兼容 Ubuntu / CentOS / Rocky），并对外提供 noVNC
export DISPLAY=:1
export XDG_RUNTIME_DIR=/run/user/0
export XDG_SESSION_TYPE=x11
export LIBGL_ALWAYS_SOFTWARE=1
export NO_AT_BRIDGE=1
[ -n "$LANG" ] || export LANG=C.UTF-8
if [ -f /usr/share/gnome-session/sessions/ubuntu.session ]; then
  SESSION=ubuntu
  export XDG_SESSION_DESKTOP=ubuntu
  export XDG_CURRENT_DESKTOP=ubuntu:GNOME
  export GNOME_SHELL_SESSION_MODE=ubuntu
elif [ -f /usr/share/gnome-session/sessions/gnome-classic.session ]; then
  SESSION=gnome-classic
  export XDG_SESSION_DESKTOP=gnome-classic
  export XDG_CURRENT_DESKTOP=GNOME-Classic:GNOME
  export GNOME_SHELL_SESSION_MODE=classic
else
  SESSION=gnome
  export XDG_SESSION_DESKTOP=gnome
  export XDG_CURRENT_DESKTOP=GNOME
  export GNOME_SHELL_SESSION_MODE=user
fi
mkdir -p /run/user/0 /run/dbus /tmp/.X11-unix
chmod 700 /run/user/0 2>/dev/null || true
port_open() {
  timeout 2 bash -c "exec 3<>/dev/tcp/127.0.0.1/$1" >/dev/null 2>&1
}
proc_alive() {
  ps -eo stat=,comm= 2>/dev/null | awk -v c="$1" '$1 !~ /^Z/ && $2 == c {f=1} END {exit !f}'
}
system_dbus_alive() {
  ps -eo stat=,comm=,args= 2>/dev/null | awk '$1 !~ /^Z/ && $2 == "dbus-daemon" && /--system/ {f=1} END {exit !f}'
}

# gnome-session / gnome-shell 需要系统 D-Bus；容器重启后 /run 里可能残留旧 pid/socket
if ! system_dbus_alive; then
  rm -f /run/dbus/pid /run/dbus/system_bus_socket
  dbus-daemon --system --fork >/var/log/706-dbus.log 2>&1 || true
fi

# 容器内没有 logind；若存在 /run/systemd/seats，GNOME Shell 会误判并崩溃
rm -rf /run/systemd/seats /run/systemd/sessions /run/systemd/users 2>/dev/null || true

# 网络：实例 eth0 是 ipvlan 类型，NetworkManager 不托管 ipvlan 网卡；为了让 GNOME 顶部显示“已联网”，
# 在容器内建一对 veth 作为 NM 托管的占位连接（只配私有地址、不设默认路由，不影响 eth0 的真实业务流量）
setup_network() {
  command -v NetworkManager >/dev/null 2>&1 || return 0
  mkdir -p /etc/NetworkManager/conf.d /etc/NetworkManager/system-connections /run/NetworkManager
  ip link show vethnm >/dev/null 2>&1 || ip link add vethnm type veth peer name vethpeer 2>/dev/null || true
  ip link set vethnm up 2>/dev/null || true
  ip link set vethpeer up 2>/dev/null || true
  printf '[main]\ndns=none\nplugins=keyfile\n[keyfile]\nunmanaged-devices=interface-name:vethpeer\n' > /etc/NetworkManager/conf.d/99-706.conf
  rm -f /etc/NetworkManager/system-connections/706-*.nmconnection
  cat > /etc/NetworkManager/system-connections/706-nm.nmconnection <<'NM_EOF'
[connection]
id=706-nm
type=ethernet
interface-name=vethnm
autoconnect=true

[ethernet]

[ipv4]
method=manual
address1=10.250.250.250/24
never-default=true
ignore-auto-dns=true
may-fail=false

[ipv6]
method=ignore
NM_EOF
  chmod 600 /etc/NetworkManager/system-connections/706-nm.nmconnection
  if proc_alive NetworkManager; then
    nmcli con reload >/dev/null 2>&1 || true
  else
    rm -f /run/NetworkManager/NetworkManager.pid
    nohup NetworkManager --no-auto-default="*" >/var/log/706-nm.log 2>&1 < /dev/null &
  fi
  i=0
  while [ $i -lt 30 ]; do
    case "$(nmcli -t -f STATE general status 2>/dev/null | head -1)" in
      connected*) break;;
    esac
    sleep 0.5
    i=$((i+1))
  done
}
setup_network

# Xvfb（GLX + 软件渲染，供 GNOME Shell 使用）
if ! proc_alive Xvfb; then
  rm -f /tmp/.X1-lock /tmp/.X11-unix/X1
  nohup Xvfb :1 -screen 0 1600x900x24 -ac +extension GLX +render -noreset >/var/log/706-xvfb.log 2>&1 < /dev/null &
  i=0
  while [ $i -lt 50 ]; do
    [ -S /tmp/.X11-unix/X1 ] && break
    sleep 0.3
    i=$((i+1))
  done
fi

# GNOME Shell 会话（按上方探测的 ubuntu / gnome-classic / gnome 启动）
if ! proc_alive gnome-shell && ! proc_alive gnome-session-binary && ! proc_alive gnome-session-b; then
  if command -v gnome-session >/dev/null 2>&1; then
    nohup dbus-run-session -- gnome-session --session="$SESSION" >/var/log/706-gnome.log 2>&1 < /dev/null &
  fi
fi

# VNC 服务（x11vnc 只监听本机，由 websockify 转成 WebSocket）
if ! proc_alive x11vnc; then
  nohup x11vnc -display :1 -nopw -forever -shared -rfbport 5900 -noxdamage -quiet >/var/log/706-vnc.log 2>&1 < /dev/null &
  i=0
  while [ $i -lt 50 ]; do
    if port_open 5900; then break; fi
    sleep 0.3
    i=$((i+1))
  done
fi

if ! port_open 6080; then
  nohup websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 >/var/log/706-novnc.log 2>&1 < /dev/null &
fi
DESKTOP_EOF
  chmod +x /usr/local/bin/706-start-desktop 2>/dev/null || true
}

configure_desktop() {
  [ ! -f /etc/706-desktop ] || return 0
  # 容器内没有 systemd-logind / UPower：Power 与 UsbProtection 组件会退出或崩溃，
  # 导致 gnome-session 弹出 “Oh no! Something has gone wrong.”，这里把它们从会话与自启里去掉
  mkdir -p /root/.config/autostart
  for f in org.gnome.SettingsDaemon.Power.desktop org.gnome.SettingsDaemon.UsbProtection.desktop org.gnome.SettingsDaemon.Wwan.desktop; do
    if [ -f "/etc/xdg/autostart/$f" ]; then
      printf '[Desktop Entry]\nType=Application\nName=%s\nHidden=true\n' "$f" > "/root/.config/autostart/$f"
    fi
  done
  for sess in /usr/share/gnome-session/sessions/*.session; do
    [ -f "$sess" ] || continue
    sed -i -e 's/org.gnome.SettingsDaemon.Power;//g' -e 's/org.gnome.SettingsDaemon.UsbProtection;//g' "$sess" 2>/dev/null || true
  done

  # 关闭息屏/锁屏，设置 Ubuntu 默认壁纸（浅色/深色都指定）
  BG=""
  for cand in /usr/share/backgrounds/warty-final-ubuntu.png /usr/share/backgrounds/Numbat_wallpaper_dimmed_3480x2160.png /usr/share/backgrounds/*numbat*.png /usr/share/backgrounds/*ubuntu*.png /usr/share/backgrounds/*.jpg; do
    if [ -f "$cand" ]; then BG="$cand"; break; fi
  done
  MONO_FONT="DejaVu Sans Mono 11"
  if command -v fc-list >/dev/null 2>&1; then
    if fc-list 2>/dev/null | grep -qi "Ubuntu Sans Mono"; then MONO_FONT="Ubuntu Sans Mono 11"
    elif fc-list 2>/dev/null | grep -qi "Ubuntu Mono"; then MONO_FONT="Ubuntu Mono 12"; fi
  fi
  mkdir -p /usr/share/glib-2.0/schemas
  {
    printf '[org.gnome.desktop.session]\nidle-delay=uint32 0\n\n'
    printf '[org.gnome.desktop.screensaver]\nlock-enabled=false\nidle-activation-enabled=false\n\n'
    if [ -n "$BG" ]; then
      printf "[org.gnome.desktop.background]\npicture-uri='file://%s'\npicture-uri-dark='file://%s'\n\n" "$BG" "$BG"
    fi
    printf "[org.gnome.desktop.interface]\ngtk-theme='Yaru'\nicon-theme='Yaru'\ncursor-theme='Yaru'\nenable-hot-corners=false\nmonospace-font-name='%s'\n\n" "$MONO_FONT"
    # Dock 只放已安装的常用应用（默认收藏里有 Firefox/LibreOffice 等未安装项，会显示空图标）
    printf "[org.gnome.shell]\nfavorite-apps=['org.gnome.Nautilus.desktop', 'org.gnome.Terminal.desktop', 'org.gnome.TextEditor.desktop', 'org.gnome.Settings.desktop']\n"
  } > /usr/share/glib-2.0/schemas/90_706-desktop.gschema.override
  if command -v glib-compile-schemas >/dev/null 2>&1; then
    glib-compile-schemas /usr/share/glib-2.0/schemas >>"$LOG" 2>&1 || true
  fi
  if [ ! -e /root/.config/user-dirs.dirs ] && command -v xdg-user-dirs-update >/dev/null 2>&1; then
    xdg-user-dirs-update >/dev/null 2>&1 || true
  fi
  echo gnome > /etc/706-desktop
}

if [ "$DESKTOP_ENABLED" = "1" ]; then
  if [ "$NEED_DESKTOP" = "1" ]; then
    if [ "$APT_READY" = "1" ]; then
      set_progress 52 "安装 GNOME 桌面"
      log "installing GNOME desktop packages (this takes a few minutes)"
      if [ "$DISTRO" = "ubuntu" ]; then
        DESKTOP_PKGS="ubuntu-session ubuntu-settings gnome-shell-extension-ubuntu-dock yaru-theme-gtk yaru-theme-icon yaru-theme-sound ubuntu-wallpapers gnome-terminal nautilus gnome-control-center gnome-text-editor fonts-noto-cjk fonts-dejavu-core fonts-ubuntu network-manager iproute2 curl iputils-ping ca-certificates xdg-user-dirs xvfb x11vnc novnc websockify dbus-x11 x11-xserver-utils"
      else
        DESKTOP_PKGS="gnome-core gnome-terminal nautilus gnome-control-center gnome-text-editor fonts-noto-cjk fonts-dejavu-core network-manager iproute2 curl iputils-ping ca-certificates xdg-user-dirs xvfb x11vnc novnc websockify dbus-x11 x11-xserver-utils"
      fi
      timeout 900 apt-get $APT_OPTS install -y -qq --no-install-recommends $DESKTOP_PKGS >> "$LOG" 2>&1 || log "GNOME desktop packages install failed"
      # 预生成字体缓存 / 编译 schema，避免首次启动 GNOME 时卡在缓存构建上
      if command -v fc-cache >/dev/null 2>&1; then fc-cache -f >> "$LOG" 2>&1 || true; fi
      if command -v glib-compile-schemas >/dev/null 2>&1; then glib-compile-schemas /usr/share/glib-2.0/schemas >> "$LOG" 2>&1 || true; fi
    fi
  else
    set_progress 78 "GNOME 桌面已安装"
  fi
  if command -v gnome-shell >/dev/null 2>&1 && command -v Xvfb >/dev/null 2>&1 && command -v x11vnc >/dev/null 2>&1 && command -v websockify >/dev/null 2>&1 && [ -d /usr/share/novnc ]; then
    configure_desktop
    set_progress 80 "GNOME 桌面已安装"
  fi
fi

# pip 全局镜像：容器内 pip install 直接走国内源，无需用户再手动配置
configure_pip() {
  cat > /etc/pip.conf <<'EOF'
[global]
index-url = https://pypi.tuna.tsinghua.edu.cn/simple
extra-index-url = https://mirrors.aliyun.com/pypi/simple/
timeout = 60
EOF
}
[ -e /etc/pip.conf ] || configure_pip

SSH_OK=0
if [ -x /usr/sbin/sshd ]; then
  SSH_USER="${SSH_USER:-root}"
  # 凭据只在容器首次初始化时写入；之后修改密码由平台在容器内直接 chpasswd，
  # 容器重启不会再用旧的环境变量覆盖新密码
  if [ ! -f /etc/706-credentials ] ||
     { [ -n "$LOGIN_INSTANCE_ID" ] && [ "$(cat /etc/706-credentials)" != "$LOGIN_INSTANCE_ID" ]; }; then
    if [ "$SSH_USER" = "root" ]; then
      printf 'root:%s\n' "$SSH_PASSWORD" | chpasswd 2>>"$LOG" || log "chpasswd root failed"
    else
      if ! id -u "$SSH_USER" >/dev/null 2>&1; then
        if command -v useradd >/dev/null 2>&1; then
          useradd -m -s /bin/bash "$SSH_USER" 2>>"$LOG" || log "useradd $SSH_USER failed"
        elif command -v adduser >/dev/null 2>&1; then
          adduser -D -s /bin/bash "$SSH_USER" >>"$LOG" 2>&1 || log "adduser $SSH_USER failed"
        fi
      fi
      printf '%s:%s\n' "$SSH_USER" "$SSH_PASSWORD" | chpasswd 2>>"$LOG" || log "chpasswd $SSH_USER failed"
      for grp in sudo wheel; do
        if getent group "$grp" >/dev/null 2>&1; then
          usermod -aG "$grp" "$SSH_USER" >/dev/null 2>&1 || true
        fi
      done
      chown "$SSH_USER":"$SSH_USER" /data 2>/dev/null || true
    fi
    printf '%s\n' "$LOGIN_INSTANCE_ID" > /etc/706-credentials 2>/dev/null || true
  fi
  # 必须确认预加载成功，避免按虚拟规格申请的实例直接使用整张物理卡。
  if [ -n "$VGPU_SPECS" ]; then
    printf '%s\n' "$VGPU_SPECS" > /etc/706-vgpu.conf
    chmod 644 /etc/706-vgpu.conf 2>/dev/null || true
    if VGPU_ERR=$(LD_PRELOAD=/usr/local/lib/lib706vgpu.so /bin/true 2>&1) && [ -z "$VGPU_ERR" ]; then
      grep -qxF '/usr/local/lib/lib706vgpu.so' /etc/ld.so.preload 2>/dev/null || echo '/usr/local/lib/lib706vgpu.so' >> /etc/ld.so.preload
      mkdir -p /etc/profile.d
      printf 'export VGPU_SPECS="%s"\n' "$VGPU_SPECS" > /etc/profile.d/706-vgpu.sh
      chmod 644 /etc/profile.d/706-vgpu.sh 2>/dev/null || true
      grep -v '^VGPU_SPECS=' /etc/environment 2>/dev/null > /etc/environment.tmp || true
      printf 'VGPU_SPECS="%s"\n' "$VGPU_SPECS" >> /etc/environment.tmp
      mv /etc/environment.tmp /etc/environment 2>/dev/null || true
      for rc in /etc/bash.bashrc /etc/bashrc /root/.bashrc; do
        if [ -f "$rc" ]; then
          grep -v '^export VGPU_SPECS=' "$rc" > "${rc}.706tmp" 2>/dev/null && mv "${rc}.706tmp" "$rc" || true
          printf 'export VGPU_SPECS="%s"\n' "$VGPU_SPECS" >> "$rc"
        fi
      done
      log "vGPU interposer active: $VGPU_SPECS"
    else
      log "vGPU interposer failed: $VGPU_ERR"
      echo "error:vGPU 显存限额库无法加载，请联系管理员检查镜像兼容性" > "$STATUS"
      [ "$NO_KEEPALIVE" = "1" ] && exit 1
      exec tail -f /dev/null
    fi
  elif [ -f /etc/706-vgpu.conf ]; then
    rm -f /etc/706-vgpu.conf /etc/profile.d/706-vgpu.sh
    if [ -f /etc/ld.so.preload ]; then
      sed -i '\|^/usr/local/lib/lib706vgpu\.so$|d' /etc/ld.so.preload
    fi
    [ ! -f /etc/environment ] || sed -i '/^VGPU_SPECS=/d' /etc/environment
    for rc in /etc/bash.bashrc /etc/bashrc /root/.bashrc; do
      [ ! -f "$rc" ] || sed -i '/^export VGPU_SPECS=/d' "$rc"
    done
  fi
  mkdir -p /run/sshd /var/run/sshd /etc/ssh/sshd_config.d
  # Include /etc/ssh/sshd_config.d/*.conf 在 Ubuntu 配置顶部生效，00- 前缀优先于 cloud-init 等覆盖项
  cat > /etc/ssh/sshd_config.d/00-706.conf <<'EOF'
PermitRootLogin yes
PasswordAuthentication yes
PermitEmptyPasswords no
UsePAM no
EOF
  if [ -f /etc/ssh/sshd_config ]; then
    sed -i -e 's/^#*PermitRootLogin.*/PermitRootLogin yes/' -e 's/^#*PasswordAuthentication.*/PasswordAuthentication yes/' -e 's/^#*UsePAM.*/UsePAM no/' /etc/ssh/sshd_config 2>/dev/null || true
    grep -q '^UsePAM ' /etc/ssh/sshd_config || echo 'UsePAM no' >> /etc/ssh/sshd_config
  fi
  [ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -A >>"$LOG" 2>&1 || true
  rm -f /run/sshd.pid
  /usr/sbin/sshd >>"$LOG" 2>&1 || log "sshd start failed"
  i=0
  while [ $i -lt 10 ]; do
    if port_open 22; then SSH_OK=1; break; fi
    sleep 0.5
    i=$((i+1))
  done
  [ "$SSH_OK" = "1" ] && set_progress 88 "SSH 已启动"
fi

DESKTOP_OK=0
if [ "$DESKTOP_ENABLED" = "1" ]; then
  if command -v gnome-shell >/dev/null 2>&1 && command -v Xvfb >/dev/null 2>&1 && command -v x11vnc >/dev/null 2>&1 && command -v websockify >/dev/null 2>&1 && [ -d /usr/share/novnc ]; then
    set_progress 90 "启动 GNOME 桌面"
    configure_desktop
    write_desktop_scripts
    /usr/local/bin/706-start-desktop >>"$LOG" 2>&1
# GNOME Shell 在软件渲染下首次启动可能较慢，最多等待 180 秒；期间若会话异常退出会重新拉起
    i=0
    while [ $i -lt 360 ]; do
      if proc_alive gnome-shell && port_open 6080; then DESKTOP_OK=1; break; fi
      if [ $((i % 60)) -eq 59 ] && ! proc_alive gnome-shell; then
        if proc_alive gnome-session-binary || proc_alive gnome-session-b; then
          pkill -x gnome-session-b 2>/dev/null || true
          pkill -f gnome-session-binary 2>/dev/null || true
          sleep 1
        fi
        log "GNOME shell not running yet, retrying desktop start"
        /usr/local/bin/706-start-desktop >>"$LOG" 2>&1 || true
      fi
      sleep 0.5
      i=$((i+1))
    done
    if [ "$DESKTOP_OK" = "1" ]; then
      set_progress 98 "GNOME 桌面已启动"
    else
      log "GNOME desktop NOT ready"
      log "--- 706-gnome.log ---"
      tail -n 15 /var/log/706-gnome.log >>"$LOG" 2>/dev/null || true
      log "--- 706-xvfb.log ---"
      tail -n 5 /var/log/706-xvfb.log >>"$LOG" 2>/dev/null || true
      log "--- 706-vnc.log ---"
      tail -n 5 /var/log/706-vnc.log >>"$LOG" 2>/dev/null || true
    fi
  else
    log "desktop binaries missing after install"
  fi
fi

if [ "$SSH_OK" = "1" ] && { [ "$DESKTOP_ENABLED" != "1" ] || [ "$DESKTOP_OK" = "1" ]; }; then
  if [ "$NO_KEEPALIVE" != "1" ] && [ -n "$SERVICE_INSTANCE_ID" ]; then
    if install_706_service "$SERVICE_INSTANCE_ID"; then
      if [ "$SSH_USER" = "root" ]; then
        /usr/local/bin/706-service boot >>"$LOG" 2>&1 || log "service startup failed"
      elif command -v runuser >/dev/null 2>&1; then
        runuser -u "$SSH_USER" -- /usr/local/bin/706-service boot >>"$LOG" 2>&1 || log "service startup failed"
      fi
    else
      log "service manager installation failed"
    fi
  fi
  echo "ok" > "$STATUS"
  set_progress 100 "就绪"
  log "ready (sshd=ok desktop=${DESKTOP_ENABLED}/ok)"
elif [ "$SSH_OK" = "1" ]; then
  echo "error:SSH 已就绪，但 GNOME 桌面未就绪（查看容器内 /var/log/706-gnome.log 与 /var/log/706-init.log）" > "$STATUS"
  log "desktop NOT ready"
else
  echo "error:sshd/桌面组件未就绪（国内镜像安装或启动失败，查看容器内 /var/log/706-init.log）" > "$STATUS"
  log "sshd NOT ready"
fi
[ "$NO_KEEPALIVE" = "1" ] || exec tail -f /dev/null
""".replace(
    "__706_INSTALL_RPM_SSH__", Path(__file__).with_name("install_rpm_ssh.sh").read_text(encoding="utf-8")
).replace("__706_SERVICE_MANAGER_INSTALL__", SERVICE_MANAGER_INSTALL)


def _container_started_epoch(container) -> Optional[float]:
    try:
        container.reload()
        started = container.attrs.get("State", {}).get("StartedAt", "")
        if not started or started.startswith("0001-"):
            return None
        return datetime.fromisoformat(started.replace("Z", "+00:00")).timestamp()
    except (DockerException, APIError, ValueError, OSError):
        return None


def read_state(container) -> Tuple[str, int, int, str, int]:
    """一次读取状态与进度文件：返回 (status, status_mtime, progress, stage, progress_mtime)。"""
    if (container.labels or {}).get(LABEL_RUNTIME) == "windows":
        if probe_port(container, config.WINDOWS_VM_WEB_PORT):
            return "ok", 0, 100, "Windows 控制台已就绪", 0
        return "", 0, 15, "正在准备 Windows 控制台", 0
    cmd = (
        "{ stat -c '%Y' /var/log/706-init.status 2>/dev/null || echo 0; }; echo '|SEP|'; "
        "cat /var/log/706-init.status 2>/dev/null; echo; echo '|SEP|'; "
        "{ stat -c '%Y' /var/log/706-init.progress 2>/dev/null || echo 0; }; echo '|SEP|'; "
        "cat /var/log/706-init.progress 2>/dev/null; echo"
    )
    try:
        result = container.exec_run(["/bin/sh", "-c", cmd])
        text = (result.output or b"").decode("utf-8", "replace")
    except (DockerException, APIError, OSError):
        return "", 0, 0, "", 0
    parts = text.split("|SEP|")
    if len(parts) < 4:
        return "", 0, 0, "", 0
    try:
        status_mtime = int(parts[0].strip() or "0")
    except ValueError:
        status_mtime = 0
    status = parts[1].strip().splitlines()[0].strip() if parts[1].strip() else ""
    try:
        progress_mtime = int(parts[2].strip() or "0")
    except ValueError:
        progress_mtime = 0
    pct, stage = 0, ""
    raw = parts[3].strip()
    if raw and "|" in raw:
        left, right = raw.split("|", 1)
        try:
            pct = max(0, min(100, int(left.strip())))
            stage = right.strip()
        except ValueError:
            pct, stage = 0, ""
    return status, status_mtime, pct, stage, progress_mtime


def init_status(container) -> str:
    """读取容器初始化状态文件：ok / error:原因 / 空字符串（仍在初始化）。"""
    return read_state(container)[0]


def read_progress(container) -> Tuple[int, str]:
    """读取容器初始化脚本写出的真实阶段进度（0-100 与阶段名）。"""
    _, _, pct, stage, _ = read_state(container)
    return pct, stage


def init_log_tail(container, limit: int = 400) -> str:
    """取容器初始化日志最后几条 [706-init] 记录，用于把失败原因带回平台展示。"""
    try:
        cmd = "grep '\\[706-init\\]' /var/log/706-init.log 2>/dev/null | tail -n 5 || true"
        result = container.exec_run(["/bin/sh", "-c", cmd])
        text = (result.output or b"").decode("utf-8", "replace").strip()
        return text[-limit:]
    except (DockerException, APIError, OSError):
        return ""


def probe_port(container, port: int) -> bool:
    """在容器内探测本机端口是否在监听（bash /dev/tcp）。"""
    cmd = f"command -v bash >/dev/null 2>&1 && timeout 2 bash -c 'exec 3<>/dev/tcp/127.0.0.1/{int(port)}' >/dev/null 2>&1"
    try:
        return container.exec_run(["/bin/sh", "-c", cmd]).exit_code == 0
    except (DockerException, APIError, OSError):
        return False


def desktop_ready(container) -> bool:
    """桌面是否真正可用：GNOME Shell 在运行，且 noVNC 端口在监听。"""
    if not probe_port(container, 6080):
        return False
    cmd = "ps -eo stat=,comm= 2>/dev/null | awk '$1 !~ /^Z/ && $2 == \"gnome-shell\" {f=1} END {exit !f}'"
    try:
        return container.exec_run(["/bin/sh", "-c", cmd]).exit_code == 0
    except (DockerException, APIError, OSError):
        return False


def probe_ready(container, desktop_enabled: bool = False) -> bool:
    """探测已运行容器是否真正可连接：sshd 在监听；启用了桌面时 GNOME 与 noVNC 就绪。"""
    if (container.labels or {}).get(LABEL_RUNTIME) == "windows":
        return probe_port(container, config.WINDOWS_VM_WEB_PORT)
    if not probe_port(container, 22):
        return False
    if desktop_enabled and not desktop_ready(container):
        return False
    return True


def has_gnome_desktop(container) -> bool:
    """容器是否由新版脚本初始化出 Ubuntu GNOME 桌面（旧版为 fluxbox + xterm）。"""
    try:
        return container.exec_run(["/bin/sh", "-c", "test -f /etc/706-desktop"]).exit_code == 0
    except (DockerException, APIError, OSError):
        return False


def init_busy(container) -> bool:
    """容器内是否仍有 apt/dpkg 在运行（初始化脚本尚未结束，不要打断）。"""
    cmd = "pgrep -x apt-get >/dev/null 2>&1 || pgrep -x dpkg >/dev/null 2>&1 || pgrep -x apt >/dev/null 2>&1"
    try:
        return container.exec_run(["/bin/sh", "-c", cmd]).exit_code == 0
    except (DockerException, APIError, OSError):
        return False


def wait_init(
    container,
    timeout: int,
    on_progress: Optional[Callable[[int, str], None]] = None,
    started_at: Optional[float] = None,
) -> Tuple[bool, str]:
    """等待容器初始化完成（sshd 就绪）；通过 on_progress 回调真实阶段进度。"""
    deadline = time.time() + max(5, timeout)
    last_status = ""
    last_report: Optional[Tuple[int, str]] = None
    while time.time() < deadline:
        try:
            container.reload()
        except (DockerException, APIError, NotFound):
            return False, "容器已不存在"
        last_status = container.status
        if container.status not in ("running", "restarting"):
            return False, f"容器已退出（{container.status}）"
        state, state_mtime, pct, stage, progress_mtime = read_state(container)
        # 重启场景下旧的状态/进度文件可能尚未被新一次初始化清掉，按启动时间丢弃
        if started_at is not None:
            floor = int(started_at) - 1
            if state_mtime and state_mtime < floor:
                state = ""
            if progress_mtime and progress_mtime < floor:
                pct, stage = 0, ""
        if on_progress and stage:
            key = (pct, stage)
            if key != last_report:
                last_report = key
                on_progress(pct, stage)
        if state == "ok":
            if on_progress:
                on_progress(100, "就绪")
            return True, ""
        if state.startswith("error:"):
            reason = state[len("error:"):].strip() or "容器初始化失败"
            tail = init_log_tail(container)
            return False, reason + (f" · 日志：{tail}" if tail else "")
        if not state:
            # 兼容旧镜像 / 没有状态文件的容器：sshd（以及启用的桌面）已在监听即视为就绪
            try:
                desktop = (container.labels or {}).get(LABEL_DESKTOP_ENABLED) == "true"
                if probe_ready(container, desktop):
                    if on_progress:
                        on_progress(100, "就绪")
                    return True, ""
            except (DockerException, APIError, NotFound):
                return False, "容器已不存在"
        time.sleep(1.0)
    service = "Windows 控制台" if (container.labels or {}).get(LABEL_RUNTIME) == "windows" else "sshd"
    return False, f"容器初始化超时（{timeout} 秒内 {service} 未就绪，最后状态 {last_status or 'unknown'}）"


def has_credential_marker(container) -> bool:
    try:
        return container.exec_run(["/bin/sh", "-c", "test -f /etc/706-credentials"]).exit_code == 0
    except (DockerException, APIError, OSError):
        return False


def set_container_password(container, username: str, password: str) -> bool:
    """修改运行中容器内用户的登录密码（旧容器没有凭据标记时顺带补上，避免重启被旧环境变量覆盖）。"""
    return apply_container_login(container, username, password)


def apply_container_login(container, username: str, password: str, old_username: Optional[str] = None) -> bool:
    """在运行中的容器内确保登录用户存在并设置密码（不重建容器、不影响容器内数据）。"""
    user = shlex.quote(username or "root")
    pwd = shlex.quote(password)
    old = shlex.quote(old_username or "")
    script = (
        f"U={user}; "
        "if [ \"$U\" != \"root\" ] && ! id -u \"$U\" >/dev/null 2>&1; then "
        "  if command -v useradd >/dev/null 2>&1; then useradd -m -s /bin/bash \"$U\" || true; "
        "  elif command -v adduser >/dev/null 2>&1; then adduser -D -s /bin/bash \"$U\" || true; fi; "
        "fi; "
        f"printf '%s:%s\\n' \"$U\" {pwd} | chpasswd || exit 1; "
        "for grp in sudo wheel; do "
        "  if getent group \"$grp\" >/dev/null 2>&1; then usermod -aG \"$grp\" \"$U\" >/dev/null 2>&1 || true; fi; "
        "done; "
        f"O={old}; if [ -n \"$O\" ] && [ \"$O\" != \"$U\" ]; then "
        "  passwd -l \"$O\" >/dev/null 2>&1 || true; "
        "fi; "
        "if [ \"$U\" != \"root\" ]; then chown \"$U:$U\" /data 2>/dev/null || true; fi; "
        "touch /etc/706-credentials 2>/dev/null || true"
    )
    try:
        return container.exec_run(["/bin/sh", "-c", script]).exit_code == 0
    except (DockerException, APIError, OSError):
        return False


def ensure_desktop_ui(container) -> None:
    """确保 GNOME 桌面在运行：容器重启或会话异常退出后重新拉起 Xvfb / GNOME / VNC。"""
    script = "[ -x /usr/local/bin/706-start-desktop ] && /usr/local/bin/706-start-desktop >/dev/null 2>&1 || true"
    try:
        container.exec_run(["/bin/sh", "-c", script])
    except (DockerException, APIError, OSError):
        pass


def service_instance_key(instance: Instance) -> str:
    return f"{instance.id}-{instance.created_at:%Y%m%d%H%M%S%f}"


def ensure_instance_services(container, instance: Instance) -> None:
    """Give existing Linux containers the same service startup as newly created containers."""
    if config.is_windows_image(instance.image):
        return
    username = instance.ssh_user or "root"
    key = (container.id, container.attrs.get("State", {}).get("StartedAt", ""), username)
    if _services_ready.get(instance.id) == key:
        return

    try:
        install = container.exec_run(
            ["/bin/sh", "-c", SERVICE_MANAGER_INSTALL + '\ninstall_706_service "$1"', "706-service", service_instance_key(instance)],
            user="root",
        )
        if install.exit_code != 0:
            log.warning("实例 #%s 安装服务管理命令失败", instance.id)
            return
        boot = container.exec_run(["/usr/local/bin/706-service", "boot"], user=username)
        if boot.exit_code != 0:
            log.warning("实例 #%s 服务启动检查失败", instance.id)
            return
        _services_ready[instance.id] = key
    except (DockerException, OSError):
        log.warning("实例 #%s 服务启动暂不可用", instance.id)


def _is_mirror_ref(ref: str) -> bool:
    """判断镜像名是否已带镜像站 / 私有仓库前缀（Docker Hub 官方短名不算）。"""
    prefix = f"{config.PRESET_REGISTRY}/"
    if config.PRESET_REGISTRY and ref.startswith(prefix):
        return True
    for mirror in config.IMAGE_PULL_MIRRORS:
        if ref.startswith(f"{mirror}/"):
            return True
    first = ref.split("/", 1)[0]
    return "/" in ref and ("." in first or ":" in first or first == "localhost")


def _name_variants(ref: str) -> List[str]:
    """列出同一镜像可能登记在本地 Docker 里的等价名字（处理镜像站前缀与 Docker Hub 的 library/）。"""
    prefix = f"{config.PRESET_REGISTRY}/" if config.PRESET_REGISTRY else ""
    canonical = ref[len(prefix):] if prefix and ref.startswith(prefix) else ref
    core = canonical[len("library/"):] if canonical.startswith("library/") else canonical
    forms = {ref, canonical, core, f"library/{core}" if "/" not in core else core}
    if prefix:
        for form in list(forms):
            forms.add(f"{prefix}{form}")
    for mirror in config.IMAGE_PULL_MIRRORS:
        for form in list(forms):
            forms.add(f"{mirror}/{form}")
    ordered: List[str] = []
    for name in [ref, *sorted(forms)]:
        if name and name not in ordered:
            ordered.append(name)
    return ordered


def _local_aliases(image: str) -> List[str]:
    return _name_variants(image)


def _image_lock(image: str) -> threading.Lock:
    with _image_locks_guard:
        lock = _image_locks.get(image)
        if lock is None:
            lock = threading.Lock()
            _image_locks[image] = lock
        return lock


def _find_local_image(client: docker.DockerClient, image: str):
    for ref in _local_aliases(image):
        try:
            return ref, client.images.get(ref)
        except (ImageNotFound, NotFound):
            continue
        except (DockerException, APIError, OSError):
            continue
    return None, None


def _fmt_bytes(num: float) -> str:
    units = ("B", "KB", "MB", "GB", "TB")
    val = float(max(0.0, num))
    idx = 0
    while val >= 1024 and idx < len(units) - 1:
        val /= 1024
        idx += 1
    return f"{val:.1f} {units[idx]}" if idx >= 2 else f"{val:.0f} {units[idx]}"


def _pull_streaming(client: docker.DockerClient, candidate: str, progress: Optional[Callable[[int, str], None]]) -> None:
    """拉取镜像并按 Docker 返回的各层实际字节数/层数汇报真实进度。"""
    layers: Dict[str, Dict[str, Any]] = {}
    last: Optional[Tuple[int, str]] = None
    error_msg = ""
    short_ref = candidate.split("/")[-1]
    if progress:
        progress(0, f"连接镜像源：{short_ref}")
    stream = client.api.pull(candidate, stream=True, decode=True)
    for event in stream:
        if not isinstance(event, dict):
            continue
        if event.get("error") or (event.get("errorDetail") or {}).get("message"):
            error_msg = str(event.get("error") or event.get("errorDetail", {}).get("message"))
            continue
        status = str(event.get("status") or "")
        raw_id = event.get("id") or event.get("layer")
        layer_id = str(raw_id) if raw_id else ""
        detail = event.get("progressDetail") or {}
        current = detail.get("current")
        total = detail.get("total")
        if layer_id:
            info = layers.setdefault(layer_id, {"current": 0.0, "total": 0.0, "done": False, "status": ""})
            info["status"] = status
            if isinstance(total, (int, float)) and total > 0:
                info["total"] = max(info["total"], float(total))
            if isinstance(current, (int, float)):
                info["current"] = max(info["current"], float(current))
            if status in ("Pull complete", "Already exists", "Download complete"):
                info["done"] = True
                if info["total"] > 0:
                    info["current"] = info["total"]

        real_layers = [item for item in layers.values()]
        total_all = sum(item["total"] for item in real_layers if item["total"] > 0)
        current_all = sum(
            min(item["current"], item["total"]) for item in real_layers if item["total"] > 0
        )
        done_count = sum(1 for item in real_layers if item["done"])
        layer_count = len(real_layers)

        if total_all > 0:
            pct = int(current_all * 100 / total_all)
            note = f"下载中 {_fmt_bytes(current_all)} / {_fmt_bytes(total_all)}"
            if status == "Extracting":
                note = f"解压中 · {done_count}/{layer_count} 层"
        elif layer_count > 0:
            pct = int(done_count * 100 / layer_count)
            note = f"{status or '准备拉取'} · {done_count}/{layer_count} 层"
        else:
            pct = 0
            note = status or "正在解析镜像清单"

        if progress and (pct, note) != last:
            last = (pct, note)
            progress(pct, note)
    if error_msg:
        raise RuntimeError(error_msg)


def ensure_image(image: str, progress: Optional[Callable[[int, str], None]] = None) -> str:
    """本地已有镜像直接使用（绝不重复拉取）；只有本地确实不存在时才拉取。"""
    client = get_client()
    with _image_lock(image):
        # 先精确查本地，存在就立刻返回
        ref, local = _find_local_image(client, image)
        if local is not None:
            if ref != image:
                # 本地存在等价镜像（如只有无前缀的官方名），补打标签后直接使用
                try:
                    local.tag(image)
                    log.info("镜像已存在于本地（别名 %s），直接使用并补打标签 %s", ref, image)
                except (DockerException, APIError, OSError) as exc:
                    log.warning("本地镜像 %s 已存在，但补打标签 %s 失败：%s", ref, image, exc)
                    if progress:
                        progress(100, "镜像已存在")
                    return ref
            else:
                log.info("镜像已存在于本地，跳过拉取：%s", image)
            if progress:
                progress(100, "镜像已存在")
            return image

        prefix = f"{config.PRESET_REGISTRY}/" if config.PRESET_REGISTRY else ""
        canonical = image[len(prefix):] if prefix and image.startswith(prefix) else image
        mirrors = [f"{mirror}/{canonical}" for mirror in config.IMAGE_PULL_MIRRORS]

        # 拉取顺序：内网优先走镜像站，最后才回退 Docker Hub，避免无海外出口时卡在官方源
        if _is_mirror_ref(image):
            candidates = [image] + mirrors + [canonical]
        else:
            candidates = mirrors + ([image] if image != canonical else []) + [canonical]
        ordered: List[str] = []
        for candidate in candidates:
            if candidate and candidate not in ordered:
                ordered.append(candidate)

        errors: List[str] = []
        for candidate in ordered:
            try:
                log.info("本地无镜像，开始拉取：%s", candidate)
                if progress:
                    progress(0, "拉取镜像")
                _pull_streaming(client, candidate, progress)
                pulled = client.images.get(candidate)
                if candidate != image:
                    pulled.tag(image)
                log.info("镜像拉取完成：%s", candidate)
                if progress:
                    progress(100, "镜像就绪")
                return image
            except (DockerException, APIError, OSError, RuntimeError) as exc:
                errors.append(f"{candidate}: {exc}")
        raise RuntimeError("镜像拉取失败（已尝试 " + " | ".join(errors) + "）")


def _default_shm_gb(gpu_ids: List[int], shm_size_gb: int) -> int:
    if shm_size_gb and shm_size_gb > 0:
        return int(shm_size_gb)
    if len(gpu_ids) >= 4:
        return 32
    if len(gpu_ids) >= 2:
        return 16
    return 8


def _build_common_volumes(
    host_dir: str,
    extra_mounts: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Dict[str, str]]:
    volumes: Dict[str, Dict[str, str]] = {}
    has_custom_data = any(
        (m.get("target") or "").rstrip("/") == "/data"
        for m in (extra_mounts or [])
    )
    if not has_custom_data:
        volumes[host_dir] = {"bind": "/data", "mode": "rw"}
    # 自动确保公共只读数据集目录与公共缓存目录存在并挂载
    try:
        config.SHARED_DATASETS_DIR.mkdir(parents=True, exist_ok=True)
        volumes[str(config.SHARED_DATASETS_DIR)] = {"bind": "/datasets", "mode": "ro"}
    except OSError:
        pass
    try:
        config.SHARED_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        (config.SHARED_CACHE_DIR / "huggingface").mkdir(parents=True, exist_ok=True)
        (config.SHARED_CACHE_DIR / "torch").mkdir(parents=True, exist_ok=True)
        volumes[str(config.SHARED_CACHE_DIR)] = {"bind": "/cache", "mode": "rw"}
    except OSError:
        pass
    for item in extra_mounts or []:
        host_path = str(item.get("host_path") or "").strip()
        target = str(item.get("target") or "").strip()
        if not host_path or not target:
            continue
        volumes[host_path] = {
            "bind": target,
            "mode": "ro" if item.get("readonly") else "rw",
        }
    return volumes


def _build_accel_env() -> Dict[str, str]:
    env: Dict[str, str] = {
        "HF_HOME": "/cache/huggingface",
        "TORCH_HOME": "/cache/torch",
        "YOLO_CONFIG_DIR": "/data/.config/Ultralytics",
        "TZ": "Asia/Shanghai",
    }
    if config.PIP_INDEX_URL:
        env["PIP_INDEX_URL"] = config.PIP_INDEX_URL
    if config.PIP_TRUSTED_HOST:
        env["PIP_TRUSTED_HOST"] = config.PIP_TRUSTED_HOST
    if config.HF_ENDPOINT:
        env["HF_ENDPOINT"] = config.HF_ENDPOINT
    return env


def _build_ulimits() -> List[Ulimit]:
    return [
        Ulimit(name="memlock", soft=-1, hard=-1),
        Ulimit(name="stack", soft=67108864, hard=67108864),
        Ulimit(name="nofile", soft=65536, hard=65536),
    ]


def _normalize_devices(devices: Optional[List[str]]) -> Optional[List[str]]:
    if not devices:
        return None
    specs: List[str] = []
    for raw in devices:
        path = (raw or "").strip()
        if not path.startswith("/dev/") or ".." in path or ":" in path:
            continue
        specs.append(f"{path}:{path}:rwm")
    return specs or None


def create_container(
    *,
    instance_id: int,
    owner: str,
    name: str,
    image: str,
    gpu_ids: List[int],
    ip_address: str,
    ssh_user: str,
    desktop_enabled: bool,
    ssh_password: str,
    host_dir: str,
    cpu_limit: int = 0,
    memory_limit_gb: int = 0,
    shm_size_gb: int = 0,
    devices: Optional[List[str]] = None,
    mounts: Optional[List[Dict[str, Any]]] = None,
    gpu_allocations: Optional[List[Dict[str, Any]]] = None,
    replaces: str = "",
    preserved_mounts: Optional[List[Dict]] = None,
    service_key: str = "",
) -> Container:
    if not ip_address:
        raise RuntimeError("实例缺少内网 IP，无法创建容器")
    windows = config.is_windows_image(image)
    if windows:
        unavailable = config.windows_vm_unavailable_reason()
        if unavailable:
            raise RuntimeError(unavailable)
    ensure_lan_network()
    labels = {
        LABEL_MANAGED: "true",
        LABEL_INSTANCE_ID: str(instance_id),
        LABEL_OWNER: owner,
        "workshop706.name": name,
        LABEL_GPU_IDS: ",".join(str(g) for g in gpu_ids),
        LABEL_SSH_PORT: "" if windows else str(config.INSTANCE_SSH_PORT),
        LABEL_IP: ip_address,
        "workshop706.ssh_user": ssh_user,
        LABEL_DESKTOP_PORT: str(config.WINDOWS_VM_WEB_PORT) if windows else str(config.INSTANCE_DESKTOP_PORT) if desktop_enabled else "",
        LABEL_DESKTOP_ENABLED: "true" if desktop_enabled else "false",
        LABEL_RUNTIME: "windows" if windows else "linux",
        "workshop706.image": image,
    }
    if replaces:
        labels[LABEL_REPLACES] = replaces
    environment = {
        **_build_accel_env(),
        "SSH_USER": ssh_user or "root",
        "SSH_PASSWORD": ssh_password,
        "LOGIN_INSTANCE_ID": str(instance_id),
        "SERVICE_INSTANCE_ID": service_key,
        "DESKTOP_ENABLED": "1" if desktop_enabled else "0",
        "DESKTOP_PORT": str(config.INSTANCE_DESKTOP_PORT),
        "VGPU_SPECS": "",
        "NVIDIA_VISIBLE_DEVICES": "void",
    }
    device_requests = None
    volumes = {host_dir: {"bind": "/storage", "mode": "rw"}} if windows else _build_common_volumes(host_dir, mounts)
    bind_targets = {volume["bind"] for volume in volumes.values()}
    docker_mounts = [
        Mount(target=mount["Destination"], source=mount["Name"], type="volume", read_only=not mount["RW"])
        for mount in preserved_mounts or []
        if mount.get("Type") == "volume" and mount.get("Name") and mount["Destination"] not in bind_targets
    ]
    if gpu_ids:
        environment["NVIDIA_VISIBLE_DEVICES"] = ",".join(str(g) for g in gpu_ids)
        # 开放全部驱动能力（compute/utility/video/graphics/display），支持硬解与 MuJoCo/EGL/RViz
        environment["NVIDIA_DRIVER_CAPABILITIES"] = "all"
        device_requests = [
            DeviceRequest(
                driver="nvidia",
                device_ids=[str(g) for g in gpu_ids],
                capabilities=[["gpu", "compute", "utility", "graphics", "video", "display"]],
            )
        ]
        specs_env = vgpu.build_vgpu_specs_env(gpu_allocations or [])
        host_lib = vgpu.host_vgpu_lib_path()
        if specs_env:
            if not host_lib:
                raise RuntimeError("vGPU 显存限额库未就绪，请联系管理员")
            environment["VGPU_SPECS"] = specs_env
            volumes[host_lib] = {"bind": vgpu.VGPU_CONTAINER_LIB_PATH, "mode": "ro"}

    client = get_client()
    networking_config = {
        config.INSTANCE_NETWORK: client.api.create_endpoint_config(
            ipv4_address=ip_address
        )
    }

    kwargs: Dict[str, object] = {
        "image": image,
        "name": container_name(owner, f"{name}-{instance_id}" + (f"-r{replaces[:12]}" if replaces else "")),
        "entrypoint": ["/bin/sh", "-c", INIT_SCRIPT],
        "environment": environment,
        "network": config.INSTANCE_NETWORK,
        "networking_config": networking_config,
        "dns": list(config.INSTANCE_DNS),
        "volumes": volumes,
        "labels": labels,
        "cap_add": ["NET_ADMIN"] if desktop_enabled else None,
        "working_dir": "/",
        "shm_size": f"{_default_shm_gb(gpu_ids, shm_size_gb)}g",
        "ulimits": _build_ulimits(),
        "init": not windows,
        "restart_policy": {"Name": "unless-stopped"},
        "detach": True,
    }
    if device_requests:
        kwargs["device_requests"] = device_requests
    if docker_mounts:
        kwargs["mounts"] = docker_mounts
    if cpu_limit and cpu_limit > 0:
        kwargs["nano_cpus"] = int(cpu_limit) * 1_000_000_000
    if memory_limit_gb and memory_limit_gb > 0:
        kwargs["mem_limit"] = f"{int(memory_limit_gb)}g"
    dev_specs = _normalize_devices(devices)
    if dev_specs:
        kwargs["devices"] = dev_specs

    if windows:
        use_kvm = config.windows_vm_has_kvm()
        windows_devices = ["/dev/net/tun:/dev/net/tun:rwm"]
        if use_kvm:
            windows_devices.append("/dev/kvm:/dev/kvm:rwm")
        kwargs.pop("entrypoint")
        kwargs.update(
            environment={
                "VERSION": "11", "LANGUAGE": "Chinese", "USERNAME": ssh_user,
                "PASSWORD": ssh_password, "PROTECT": "Y", "AUTOLOGIN": "N",
                "KVM": "Y" if use_kvm else "N", "GPU": "N", "SAMBA": "N",
                "CPU_CORES": "2", "RAM_SIZE": "4G", "DISK_SIZE": "64G", "DISK_FMT": "qcow2",
            },
            devices=windows_devices,
            cap_add=["NET_ADMIN"],
            nano_cpus=2_000_000_000,
            mem_limit="6g",
        )

    container_name_value = str(kwargs["name"])
    # Docker API 读超时不代表创建失败：daemon 可能已建好容器，只是响应回来得慢。
    # 超时后复查同名容器，命中则直接复用，避免误判失败与重复创建触发 409 冲突。
    last_error: Optional[BaseException] = None
    for attempt in range(3):
        try:
            return client.containers.create(**kwargs)
        except (DockerException, APIError, OSError) as exc:
            last_error = exc
            if not is_timeout_error(exc) or attempt == 2:
                raise
            log.warning("创建容器 %s 第 %s 次超时，复查是否已创建：%s",
                        container_name_value, attempt + 1, exc)
            try:
                existing = client.containers.get(container_name_value)
                log.info("创建容器 %s 超时但复查发现已创建，直接复用", container_name_value)
                return existing
            except (NotFound, APIError, DockerException):
                time.sleep(2)
    raise last_error  # type: ignore[misc]


JOB_AUTO_ENTRYPOINT = r"""
set -e
cd /data

run_in_dir() {
  local dir="$1"
  for s in run.sh train.sh start.sh; do
    if [ -f "$dir/$s" ]; then
      echo "[706-job] 自动执行: bash $dir/$s"
      cd "$dir"
      exec bash "$s"
    fi
  done
  for p in train.py main.py run.py; do
    if [ -f "$dir/$p" ]; then
      echo "[706-job] 自动执行: python3 $dir/$p"
      cd "$dir"
      exec python3 "$p"
    fi
  done
}

run_in_dir /data

sh_files=$(find /data -maxdepth 1 -type f -name '*.sh' | sort)
if [ "$(printf '%s\n' "$sh_files" | sed '/^$/d' | wc -l)" -eq 1 ]; then
  f=$(printf '%s\n' "$sh_files" | head -n 1)
  echo "[706-job] 自动执行: bash $f"
  exec bash "$f"
fi

py_files=$(find /data -maxdepth 1 -type f -name '*.py' | sort)
if [ "$(printf '%s\n' "$py_files" | sed '/^$/d' | wc -l)" -eq 1 ]; then
  f=$(printf '%s\n' "$py_files" | head -n 1)
  echo "[706-job] 自动执行: python3 $f"
  exec python3 "$f"
fi

for sub in /data/*/; do
  [ -d "$sub" ] || continue
  run_in_dir "${sub%/}"
done

if command -v yolo >/dev/null 2>&1; then
  yaml_file=$(find /data -maxdepth 2 -type f \( -name 'data.yaml' -o -name 'dataset.yaml' -o -name '*.yaml' \) | head -n 1)
  if [ -n "$yaml_file" ]; then
    pt_file=$(find /data -maxdepth 2 -type f -name '*.pt' | head -n 1)
    model="${pt_file:-yolo11n.pt}"
    echo "[706-job] 检测到 YOLO 数据集: $yaml_file (模型: $model)"
    exec yolo detect train data="$yaml_file" model="$model" epochs=100 imgsz=640 project=/data/runs
  fi
fi

echo "[706-job] 未在 /data 目录检测到可执行的训练入口（train.py / main.py / run.sh 或 YOLO data.yaml）" >&2
exit 1
"""


def create_job_container(
    *,
    job_id: int,
    owner: str,
    name: str,
    image: str,
    command: str,
    gpu_ids: List[int],
    host_dir: str,
    cpu_limit: int = 0,
    memory_limit_gb: int = 0,
    shm_size_gb: int = 0,
) -> Container:
    """创建离线批处理训练任务容器（执行完毕自动退出，释放 GPU）。"""
    client = get_client()
    environment = _build_accel_env()
    device_requests = None
    if gpu_ids:
        environment["NVIDIA_VISIBLE_DEVICES"] = ",".join(str(g) for g in gpu_ids)
        environment["NVIDIA_DRIVER_CAPABILITIES"] = "all"
        device_requests = [
            DeviceRequest(
                driver="nvidia",
                device_ids=[str(g) for g in gpu_ids],
                capabilities=[["gpu", "compute", "utility", "graphics", "video", "display"]],
            )
        ]
    script = (command or "").strip() or JOB_AUTO_ENTRYPOINT
    kwargs: Dict[str, object] = {
        "image": image,
        "name": container_name(owner, f"job-{name}-{job_id}"),
        "entrypoint": ["/bin/sh", "-c", script],
        "environment": environment,
        "dns": list(config.INSTANCE_DNS),
        "volumes": _build_common_volumes(host_dir),
        "labels": {
            "workshop706.job": "true",
            "workshop706.job_id": str(job_id),
            LABEL_OWNER: owner,
        },
        "working_dir": "/data",
        "shm_size": f"{_default_shm_gb(gpu_ids, shm_size_gb)}g",
        "ulimits": _build_ulimits(),
        "detach": True,
    }
    if device_requests:
        kwargs["device_requests"] = device_requests
    if cpu_limit and cpu_limit > 0:
        kwargs["nano_cpus"] = int(cpu_limit) * 1_000_000_000
    if memory_limit_gb and memory_limit_gb > 0:
        kwargs["mem_limit"] = f"{int(memory_limit_gb)}g"
    return client.containers.create(**kwargs)


def inspect_container_exit(container: Container) -> Tuple[str, int, bool]:
    """返回 (status, exit_code, oom_killed)。"""
    try:
        container.reload()
        state = (container.attrs or {}).get("State") or {}
        return (
            str(state.get("Status") or container.status or ""),
            int(state.get("ExitCode") or 0),
            bool(state.get("OOMKilled")),
        )
    except (DockerException, APIError, OSError):
        return "", 0, False


def _extract_image_disk_size(item: Dict[str, Any]) -> int:
    """提取镜像真实磁盘占用（兼容 Docker 28/29 containerd 镜像存储的 Manifests.Size.Total）。"""
    base_size = int(item.get("Size") or 0)
    manifests = item.get("Manifests")
    if isinstance(manifests, list) and manifests:
        manifest_total = 0
        for m in manifests:
            if not isinstance(m, dict) or m.get("Available") is False:
                continue
            sz = m.get("Size")
            if isinstance(sz, dict):
                manifest_total += int(sz.get("Total") or 0)
        if manifest_total > base_size:
            return manifest_total
    return base_size


def list_local_images_map() -> Dict[str, int]:
    """返回本地 Docker 已存在镜像的 {repo_tag: size_bytes} 映射（单次 API 调用，含真实解压占用）。"""
    result: Dict[str, int] = {}
    try:
        client = get_client()
        raw_items: Optional[List[Dict[str, Any]]] = None
        try:
            url = client.api._url("/images/json")
            resp = client.api._get(url, params={"manifests": 1})
            parsed = client.api._result(resp, json=True)
            if isinstance(parsed, list):
                raw_items = parsed
        except Exception:  # noqa: BLE001
            raw_items = None

        if raw_items is not None:
            for item in raw_items:
                if not isinstance(item, dict):
                    continue
                size = _extract_image_disk_size(item)
                for tag in item.get("RepoTags") or []:
                    if tag and tag != "<none>:<none>":
                        result[tag] = size
            return result

        for img in client.images.list():
            size = _extract_image_disk_size(img.attrs or {})
            for tag in img.tags or []:
                result[tag] = size
    except (DockerException, APIError, OSError):
        pass
    return result


def match_local_image_size(image_ref: str, local_map: Dict[str, int]) -> Tuple[bool, int]:
    """结合别名规则判断镜像是否已在本地缓存并返回大小。"""
    for alias in _local_aliases(image_ref):
        if alias in local_map:
            return True, local_map[alias]
    return False, 0


def commit_container(container: Container, repository: str, tag: str, message: str = "") -> int:
    """将实例容器打包为本地 Docker 镜像，返回镜像真实大小（字节）。"""
    committed = container.commit(repository=repository, tag=tag, message=message)
    ref = f"{repository}:{tag}"
    try:
        exists, real_size = match_local_image_size(ref, list_local_images_map())
        if exists and real_size > 0:
            return real_size
        committed.reload()
        return _extract_image_disk_size(committed.attrs or {})
    except (DockerException, APIError, OSError):
        return 0


def remove_local_image(image_ref: str, force: bool = False) -> None:
    """删除本地 Docker 镜像（忽略不存在错误）。"""
    client = get_client()
    try:
        client.images.remove(image=image_ref, force=force)
    except (ImageNotFound, NotFound):
        pass


def find_container(instance: Instance) -> Optional[Container]:
    try:
        return get_client().containers.get(instance.container_id)
    except (NotFound, APIError, DockerException):
        candidates = [
            c
            for c in managed_containers()
            if c.labels.get(LABEL_INSTANCE_ID) == str(instance.id) and not c.labels.get(LABEL_REPLACES)
        ]
        return candidates[0] if candidates else None


def remove_pending_replacements(instance_id: int, source_id: str) -> None:
    for container in get_client().containers.list(
        all=True, filters={"label": [f"{LABEL_INSTANCE_ID}={instance_id}", f"{LABEL_REPLACES}={source_id}"]},
    ):
        container.remove(force=True)


def start_container(instance: Instance) -> None:
    container = find_container(instance)
    if container is None:
        raise RuntimeError("容器不存在，无法启动")
    container.start()


def stop_container(instance: Instance) -> None:
    container = find_container(instance)
    if container is None:
        raise RuntimeError("容器不存在，无法停止")
    container.stop(timeout=120 if config.is_windows_image(instance.image) else 15)


def restart_container(instance: Instance) -> None:
    container = find_container(instance)
    if container is None:
        raise RuntimeError("容器不存在，无法重启")
    container.restart(timeout=120 if config.is_windows_image(instance.image) else 15)


def remove_container(instance: Instance) -> None:
    container = find_container(instance)
    if container is not None:
        if config.is_windows_image(instance.image) and container.status == "running":
            container.stop(timeout=120)
        container.remove(force=True)


def sync_from_docker(db: Session) -> Dict[str, int]:
    """启动时用 Docker Labels 对账：修正数据库中的实例状态与容器 ID。"""
    stats = {"updated": 0, "missing": 0, "orphan": 0}
    containers = managed_containers()
    by_id: Dict[str, List[Container]] = {}
    for container in containers:
        iid = container.labels.get(LABEL_INSTANCE_ID)
        if iid:
            by_id.setdefault(iid, []).append(container)

    for instance in db.query(Instance).all():
        candidates = by_id.pop(str(instance.id), [])
        container = next((candidate for candidate in candidates if candidate.id == instance.container_id), None)
        if container is None:
            container = next((candidate for candidate in candidates if not candidate.labels.get(LABEL_REPLACES)), None)
        if container is None:
            if instance.status in ("running", "initializing"):
                instance.status = "stopped"
                instance.error = ""
                stats["missing"] += 1
            continue
        instance.container_id = container.id
        if container.status not in ("running", "restarting"):
            instance.status = "stopped"
            stats["updated"] += 1
            continue
        state, _, pct, stage, _ = read_state(container)
        if state == "ok":
            instance.status = "running"
            instance.error = ""
            instance.progress = 100
            instance.progress_stage = "就绪"
        elif state.startswith("error:"):
            instance.status = "error"
            instance.error = state[len("error:"):].strip()[:500]
        elif instance.status == "initializing":
            if stage:
                instance.progress = pct
                instance.progress_stage = stage
        else:
            desktop = bool(instance.desktop_enabled)
            if probe_ready(container, desktop):
                instance.status = "running"
                instance.error = ""
                instance.progress = 100
                instance.progress_stage = "就绪"
            else:
                # 旧版容器启动服务失败时，保留记录交给启动自愈。
                instance.status = "initializing"
                instance.error = ""
        stats["updated"] += 1

    stats["orphan"] = len(by_id)
    db.commit()
    return stats
