"""宿主机 ipvlan shim：让宿主机（以及运行在宿主机网络命名空间的平台）能直连 ipvlan 实例。

ipvlan 子接口之间（容器与容器、容器与宿主机 shim）可以二层互通，但宿主机原网卡地址无法直接
访问 ipvlan 容器。这里在宿主机上创建同名 ipvlan 接口并配置独立 shim 地址，再为每个实例 IP
添加 /32 路由，平台即可通过 SSH/SFTP 连接实例，实例回包也能回到 shim 地址。

平台容器以 host 网络 + NET_ADMIN 运行，所以下面的 ip 命令直接作用于宿主机网络命名空间。
"""
from __future__ import annotations

import ipaddress
import logging
import os
import shutil
import subprocess
from typing import Iterable, List

from . import config

log = logging.getLogger("workshop706")

_available_cache: bool | None = None


def available() -> bool:
    global _available_cache
    if _available_cache is None:
        _available_cache = os.name != "nt" and shutil.which("ip") is not None
    return _available_cache


def _run(args: List[str], timeout: float = 5.0) -> tuple[int, str]:
    if not available():
        return 127, "ip 命令不可用"
    try:
        proc = subprocess.run(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout,
        )
        return proc.returncode, (proc.stdout or "").strip()
    except Exception as exc:  # noqa: BLE001
        return 1, str(exc)


def pool_ips() -> List[str]:
    """实例可用的静态 IP 列表（按配置的起止地址顺序）。"""
    try:
        start = ipaddress.ip_address(config.INSTANCE_IP_START)
        end = ipaddress.ip_address(config.INSTANCE_IP_END)
    except ValueError:
        log.warning("实例 IP 池配置无效：%s - %s", config.INSTANCE_IP_START, config.INSTANCE_IP_END)
        return []
    if start.version != 4 or end.version != 4 or int(start) > int(end):
        log.warning("实例 IP 池配置无效：%s - %s", config.INSTANCE_IP_START, config.INSTANCE_IP_END)
        return []
    return [str(ipaddress.ip_address(int(start) + offset)) for offset in range(int(end) - int(start) + 1)]


def ping_alive(ip: str) -> bool:
    """探测局域网中该 IP 是否已有主机响应，避免与 DHCP 设备冲突。"""
    ping = shutil.which("ping")
    if not ping:
        return False
    try:
        proc = subprocess.run(
            [ping, "-c", "1", "-W", "1", "-q", ip],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=3,
        )
        return proc.returncode == 0
    except Exception:  # noqa: BLE001
        return False


def ensure_shim() -> bool:
    """确保宿主机 shim 接口存在、地址正确且已启用。"""
    if not available():
        return False
    iface = config.INSTANCE_SHIM_IFACE
    shim_ip = config.INSTANCE_SHIM_IP
    code, _ = _run(["ip", "link", "show", "dev", iface])
    if code != 0:
        code, out = _run(
            [
                "ip", "link", "add", iface,
                "link", config.INSTANCE_NET_PARENT,
                "type", "ipvlan", "mode", "l2",
            ]
        )
        if code != 0 and "File exists" not in out:
            log.warning("创建 ipvlan shim 接口 %s 失败：%s", iface, out)
            return False
    code, out = _run(["ip", "-4", "addr", "show", "dev", iface])
    if f"{shim_ip}/" not in out:
        code, out = _run(["ip", "addr", "add", f"{shim_ip}/32", "dev", iface])
        if code != 0 and "File exists" not in out:
            log.warning("配置 shim 地址 %s 失败：%s", shim_ip, out)
            return False
    _run(["ip", "link", "set", iface, "up"])
    return True


def add_route(ip: str) -> bool:
    if not ip or not available():
        return False
    ensure_shim()
    code, out = _run(["ip", "route", "replace", f"{ip}/32", "dev", config.INSTANCE_SHIM_IFACE])
    if code != 0:
        log.warning("添加实例路由 %s 失败：%s", ip, out)
        return False
    return True


def del_route(ip: str) -> None:
    if not ip or not available():
        return
    _run(["ip", "route", "del", f"{ip}/32", "dev", config.INSTANCE_SHIM_IFACE])


def sync_routes(ips: Iterable[str]) -> None:
    """平台启动时重建 shim 并按数据库中的实例 IP 补齐路由。"""
    if not available():
        return
    if not ensure_shim():
        return
    count = 0
    for ip in ips:
        if ip and add_route(ip):
            count += 1
    log.info("ipvlan shim 就绪：%s=%s，已同步 %s 条实例路由", config.INSTANCE_SHIM_IFACE, config.INSTANCE_SHIM_IP, count)
