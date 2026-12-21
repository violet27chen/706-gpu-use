from __future__ import annotations

import glob
import os
import shutil
import subprocess
from typing import Any, Dict, List

from . import config

QUERY = "index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,pstate"
PROC_QUERY = "gpu_uuid,pid,process_name,used_memory"


def _parse_float(value: str, default: float = 0.0) -> float:
    text = (value or "").strip()
    if not text or text.upper() in ("N/A", "[N/A]", "[NOT SUPPORTED]"):
        return default
    try:
        return float(text)
    except ValueError:
        return default


def _parse_int(value: str, default: int = 0) -> int:
    return int(round(_parse_float(value, float(default))))


def collect_gpu_processes() -> Dict[str, List[Dict[str, Any]]]:
    """按 GPU UUID 采集当前显卡上的计算进程及显存占用。"""
    if shutil.which("nvidia-smi") is None:
        return {}
    try:
        proc = subprocess.run(
            [
                "nvidia-smi",
                f"--query-compute-apps={PROC_QUERY}",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return {}
    if proc.returncode != 0:
        return {}
    by_uuid: Dict[str, List[Dict[str, Any]]] = {}
    for line in proc.stdout.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 4:
            continue
        uuid = parts[0]
        pid = _parse_int(parts[1], 0)
        raw_name = parts[2]
        name = os.path.basename(raw_name) if raw_name else "unknown"
        mem = _parse_int(parts[3], 0)
        if uuid and pid > 0:
            by_uuid.setdefault(uuid, []).append(
                {
                    "pid": pid,
                    "name": name,
                    "full_name": raw_name,
                    "memory_used": mem,
                }
            )
    return by_uuid


def collect_gpus() -> List[Dict[str, Any]]:
    """读取宿主机物理 GPU 状态（含功耗、P-State 及进程级显存）。"""
    if shutil.which("nvidia-smi") is None:
        return []
    try:
        proc = subprocess.run(
            [
                "nvidia-smi",
                f"--query-gpu={QUERY}",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError):
        return []

    if proc.returncode != 0:
        return []

    proc_map = collect_gpu_processes()
    gpus: List[Dict[str, Any]] = []
    for line in proc.stdout.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 7:
            continue
        try:
            idx = int(parts[0])
            uuid = parts[1]
            name = parts[2]
            util = _parse_int(parts[3], 0)
            mem_used = _parse_int(parts[4], 0)
            mem_total = _parse_int(parts[5], 0)
            temp = _parse_int(parts[6], 0)
            power_draw = round(_parse_float(parts[7], 0.0), 1) if len(parts) > 7 else 0.0
            power_limit = round(_parse_float(parts[8], 0.0), 1) if len(parts) > 8 else 0.0
            pstate = parts[9] if len(parts) > 9 and not parts[9].startswith("[") else ""
            gpus.append(
                {
                    "index": idx,
                    "uuid": uuid,
                    "name": name,
                    "utilization": util,
                    "memory_used": mem_used,
                    "memory_total": mem_total,
                    "temperature": temp,
                    "power_draw": power_draw,
                    "power_limit": power_limit,
                    "pstate": pstate,
                    "processes": proc_map.get(uuid, []),
                }
            )
        except ValueError:
            continue
    return gpus


def list_host_devices() -> List[Dict[str, str]]:
    """扫描宿主机可透传的具身智能/机器人外设（摄像头、串口机械臂、CAN 总线等）。"""
    base = config.HOST_DEV_DIR if config.HOST_DEV_DIR.is_dir() else None
    if base is None:
        if os.name == "nt" or not os.path.isdir("/dev"):
            return []
        base_str = "/dev"
    else:
        base_str = str(base)

    patterns = [
        ("video*", "摄像头 / 视频设备"),
        ("ttyUSB*", "USB 串口（机械臂 / 传感器）"),
        ("ttyACM*", "ACM 串口（MCU / 舵机控制板）"),
        ("can*", "CAN 总线设备"),
        ("hidraw*", "HID 手柄 / 遥操作设备"),
    ]
    found: List[Dict[str, str]] = []
    seen = set()
    for pat, label in patterns:
        for match in sorted(glob.glob(os.path.join(base_str, pat))):
            name = os.path.basename(match)
            dev_path = f"/dev/{name}"
            if dev_path in seen:
                continue
            seen.add(dev_path)
            found.append({"path": dev_path, "name": name, "category": label})
    return found
