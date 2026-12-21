from __future__ import annotations

import os
import shutil
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

from . import config

_lock = threading.Lock()
# (monotonic 时间, idle 累计, total 累计)
_prev_cpu: Optional[Tuple[float, int, int]] = None

GIB = 1024 ** 3


def _read_cpu_times() -> Tuple[int, int]:
    with open("/proc/stat", "r", encoding="utf-8") as fh:
        parts = fh.readline().split()
    values = [int(v) for v in parts[1:]]
    while len(values) < 8:
        values.append(0)
    idle = values[3] + values[4]
    total = sum(values[:8])
    return idle, total


def _cpu_percent() -> float:
    global _prev_cpu
    with _lock:
        idle, total = _read_cpu_times()
        if _prev_cpu is None:
            # 首次采样没有历史值，短暂采样 0.15 秒得到真实占用
            time.sleep(0.15)
            idle2, total2 = _read_cpu_times()
            d_idle, d_total = idle2 - idle, total2 - total
            _prev_cpu = (time.monotonic(), idle2, total2)
        else:
            _, p_idle, p_total = _prev_cpu
            d_idle, d_total = idle - p_idle, total - p_total
            if d_total <= 0:
                time.sleep(0.15)
                idle2, total2 = _read_cpu_times()
                d_idle, d_total = idle2 - idle, total2 - total
                _prev_cpu = (time.monotonic(), idle2, total2)
            else:
                _prev_cpu = (time.monotonic(), idle, total)
    if d_total <= 0:
        return 0.0
    return round(max(0.0, min(100.0, (1.0 - d_idle / d_total) * 100.0)), 1)


def _meminfo() -> Dict[str, int]:
    info: Dict[str, int] = {}
    with open("/proc/meminfo", "r", encoding="utf-8") as fh:
        for line in fh:
            key, _, rest = line.partition(":")
            parts = rest.split()
            if not parts:
                continue
            try:
                info[key.strip()] = int(parts[0]) * 1024
            except ValueError:
                continue
    return info


def _disk_usage() -> Dict[str, Any]:
    path = str(config.GPU_USER_DIR) if os.path.isdir(str(config.GPU_USER_DIR)) else "/"
    try:
        usage = shutil.disk_usage(path)
    except OSError:
        path = "/"
        usage = shutil.disk_usage(path)
    percent = round(usage.used / usage.total * 100.0, 1) if usage.total else 0.0
    return {
        "path": path,
        "total": int(usage.total),
        "used": int(usage.used),
        "free": int(usage.free),
        "percent": percent,
    }


def _uptime() -> float:
    try:
        with open("/proc/uptime", "r", encoding="utf-8") as fh:
            return round(float(fh.read().split()[0]), 1)
    except (OSError, ValueError, IndexError):
        return 0.0


def collect_system_metrics() -> Dict[str, Any]:
    """读取宿主机级别的 CPU / 内存 / 磁盘 / 负载 / 运行时间等指标。"""
    mem = _meminfo()
    mem_total = mem.get("MemTotal", 0)
    mem_available = mem.get("MemAvailable")
    if mem_available is None:
        mem_available = (
            mem.get("MemFree", 0) + mem.get("Buffers", 0) + mem.get("Cached", 0)
        )
    mem_used = max(0, mem_total - mem_available)
    mem_percent = round(mem_used / mem_total * 100.0, 1) if mem_total else 0.0

    swap_total = mem.get("SwapTotal", 0)
    swap_free = mem.get("SwapFree", 0)
    swap_used = max(0, swap_total - swap_free)

    try:
        load = [round(v, 2) for v in os.getloadavg()]
    except OSError:
        load = [0.0, 0.0, 0.0]

    return {
        "cpu": {
            "percent": _cpu_percent(),
            "cores": os.cpu_count() or 0,
            "load": load,
        },
        "memory": {
            "total": int(mem_total),
            "used": int(mem_used),
            "available": int(mem_available),
            "percent": mem_percent,
            "swap_total": int(swap_total),
            "swap_used": int(swap_used),
        },
        "disk": _disk_usage(),
        "uptime": _uptime(),
        "kernel": os.uname().release,
    }


def thresholds() -> Dict[str, Dict[str, float]]:
    return {
        "cpu": {
            "warning": float(os.getenv("ALERT_CPU_WARN", "85")),
            "critical": float(os.getenv("ALERT_CPU_CRIT", "95")),
        },
        "memory": {
            "warning": float(os.getenv("ALERT_MEM_WARN", "85")),
            "critical": float(os.getenv("ALERT_MEM_CRIT", "95")),
        },
        "disk": {
            "warning": float(os.getenv("ALERT_DISK_WARN", "85")),
            "critical": float(os.getenv("ALERT_DISK_CRIT", "95")),
        },
        "gpu_temp": {
            "warning": float(os.getenv("ALERT_GPU_TEMP_WARN", "80")),
            "critical": float(os.getenv("ALERT_GPU_TEMP_CRIT", "88")),
        },
        "gpu_memory": {
            "warning": float(os.getenv("ALERT_GPU_MEM_WARN", "90")),
            "critical": float(os.getenv("ALERT_GPU_MEM_CRIT", "96")),
        },
        "load": {
            "warning": float(os.getenv("ALERT_LOAD_WARN", "1.5")),
            "critical": float(os.getenv("ALERT_LOAD_CRIT", "2.5")),
        },
    }


def _level(value: float, limits: Dict[str, float]) -> str:
    if value >= limits["critical"]:
        return "critical"
    if value >= limits["warning"]:
        return "warning"
    return ""


def _fmt_gib(value: float) -> str:
    return f"{value / GIB:.1f} GB"


def build_alerts(system: Dict[str, Any], gpus: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    limits = thresholds()
    alerts: List[Dict[str, Any]] = []

    def add(key: str, level: str, title: str, message: str, value: float, threshold: float) -> None:
        if not level:
            return
        alerts.append(
            {
                "key": key,
                "level": level,
                "title": title,
                "message": message,
                "value": round(value, 1),
                "threshold": threshold,
            }
        )

    cpu = system["cpu"]
    cpu_limits = limits["cpu"]
    level = _level(cpu["percent"], cpu_limits)
    threshold = cpu_limits["critical"] if level == "critical" else cpu_limits["warning"]
    add(
        "cpu",
        level,
        "CPU 使用率过高",
        f"当前 {cpu['percent']:.1f}%，预警阈值 {threshold:g}%",
        cpu["percent"],
        threshold,
    )

    cores = cpu.get("cores") or 0
    load1 = cpu["load"][0] if cpu.get("load") else 0.0
    if cores:
        ratio = load1 / cores
        load_limits = limits["load"]
        level = _level(ratio, load_limits)
        threshold = load_limits["critical"] if level == "critical" else load_limits["warning"]
        add(
            "load",
            level,
            "系统平均负载过高",
            f"1 分钟负载 {load1:.2f}，{cores} 核（每核 {ratio:.2f}，阈值 {threshold:g}）",
            ratio,
            threshold,
        )

    mem = system["memory"]
    mem_limits = limits["memory"]
    level = _level(mem["percent"], mem_limits)
    threshold = mem_limits["critical"] if level == "critical" else mem_limits["warning"]
    add(
        "memory",
        level,
        "内存使用率过高",
        f"已用 {_fmt_gib(mem['used'])} / {_fmt_gib(mem['total'])}（{mem['percent']:.1f}%），预警阈值 {threshold:g}%",
        mem["percent"],
        threshold,
    )

    disk = system["disk"]
    disk_limits = limits["disk"]
    level = _level(disk["percent"], disk_limits)
    threshold = disk_limits["critical"] if level == "critical" else disk_limits["warning"]
    add(
        "disk",
        level,
        "磁盘空间不足",
        f"已用 {_fmt_gib(disk['used'])} / {_fmt_gib(disk['total'])}（{disk['percent']:.1f}%），剩余 {_fmt_gib(disk['free'])}，预警阈值 {threshold:g}%",
        disk["percent"],
        threshold,
    )

    temp_limits = limits["gpu_temp"]
    mem_limits = limits["gpu_memory"]
    for gpu in gpus:
        idx = gpu.get("index", 0)
        temp = float(gpu.get("temperature", 0))
        level = _level(temp, temp_limits)
        threshold = temp_limits["critical"] if level == "critical" else temp_limits["warning"]
        add(
            f"gpu-temp-{idx}",
            level,
            f"GPU {idx} 温度过高",
            f"当前 {temp:.0f}°C，预警阈值 {threshold:g}°C",
            temp,
            threshold,
        )
        total = float(gpu.get("memory_total", 0))
        used = float(gpu.get("memory_used", 0))
        if total > 0:
            percent = round(used / total * 100.0, 1)
            level = _level(percent, mem_limits)
            threshold = mem_limits["critical"] if level == "critical" else mem_limits["warning"]
            add(
                f"gpu-mem-{idx}",
                level,
                f"GPU {idx} 显存占用过高",
                f"已用 {used / 1024:.1f} / {total / 1024:.1f} GB（{percent:.1f}%），预警阈值 {threshold:g}%",
                percent,
                threshold,
            )

    alerts.sort(key=lambda item: 0 if item["level"] == "critical" else 1)
    return alerts


def overview(gpus: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    """系统指标 + GPU 预警的快照，供总览接口与顶部预警提示复用。"""
    from .gpu import collect_gpus

    system = collect_system_metrics()
    gpu_list = gpus if gpus is not None else collect_gpus()
    return {
        "system": system,
        "thresholds": thresholds(),
        "alerts": build_alerts(system, gpu_list),
    }
