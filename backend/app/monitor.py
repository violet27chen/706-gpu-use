from __future__ import annotations

import logging
import os
import shutil
import threading
import time
from collections import deque
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Deque, Dict, List, Set

from sqlalchemy.orm import Session

from . import config, docker_client, network_shim
from .database import SessionLocal, get_registration_settings
from .gpu import collect_gpus
from .models import Instance, User
from .utils import log_action

log = logging.getLogger("workshop706")

# 最近 120 次采样（每 15 秒一次，覆盖约 30 分钟实时趋势）
_HISTORY_MAX = 120
_history_lock = threading.Lock()
_gpu_history: Deque[Dict[str, Any]] = deque(maxlen=_HISTORY_MAX)
_monitor_started = False
_wakeup = threading.Event()


def trigger_dispatch() -> None:
    _wakeup.set()


def get_gpu_history() -> List[Dict[str, Any]]:
    with _history_lock:
        return list(_gpu_history)


def _record_gpu_sample(gpus: List[Dict[str, Any]]) -> None:
    if not gpus:
        return
    ts = datetime.now().strftime("%H:%M:%S")
    sample = {
        "time": ts,
        "gpus": [
            {
                "index": g["index"],
                "utilization": g["utilization"],
                "memory_percent": round(
                    (g["memory_used"] * 100.0 / g["memory_total"]) if g["memory_total"] > 0 else 0.0,
                    1,
                ),
                "temperature": g["temperature"],
                "power_draw": g.get("power_draw", 0.0),
            }
            for g in gpus
        ],
    }
    with _history_lock:
        _gpu_history.append(sample)


def _purge_expired_instance(db: Session, inst: Instance) -> None:
    """超过保留期后彻底清理实例：删除容器、移除路由、删除实例 /data 目录及数据库记录。"""
    host_dir = (inst.host_dir or "").strip()
    name = inst.name
    ip_address = (inst.ip_address or "").strip()
    owner = db.get(User, inst.owner_id)
    try:
        docker_client.remove_container(inst)
    except Exception as exc:
        log.warning("超期清理容器 #%s 失败：%s", inst.id, exc)
        return
    if ip_address:
        try:
            network_shim.del_route(ip_address)
        except Exception:
            pass
    if host_dir:
        try:
            root = config.GPU_USER_DIR.resolve()
            target = Path(host_dir).resolve()
            if target != root and root in target.parents:
                shutil.rmtree(target, ignore_errors=True)
        except OSError as exc:
            log.warning("超期清理实例 #%s 数据目录失败：%s", inst.id, exc)
    db.delete(inst)
    if owner is not None:
        log_action(db, owner, "超期自动销毁", name, f"超过 {config.INSTANCE_RETENTION_DAYS} 天保留期，已连同 /data 目录一并删除")


def _check_instances(db: Session, gpu_map: Dict[int, Dict[str, Any]]) -> None:
    settings = get_registration_settings(db)
    idle_stop_hours = int(settings.get("idle_stop_hours", 0) or 0)
    now = datetime.utcnow()

    running = db.query(Instance).filter(Instance.status == "running").all()
    changed = False
    for inst in running:
        container = docker_client.find_container(inst)
        if container is None:
            inst.status = "stopped"
            inst.exit_reason = "容器不存在"
            inst.idle_since = None
            changed = True
            continue
        c_status, exit_code, oom_killed = docker_client.inspect_container_exit(container)
        if c_status not in ("running", "restarting"):
            inst.status = "stopped"
            inst.idle_since = None
            inst.oom_killed = oom_killed
            if oom_killed or exit_code == 137:
                inst.exit_reason = "触发系统 OOM（内存不足被强杀）"
            elif exit_code != 0:
                inst.exit_reason = f"容器异常退出（退出码 {exit_code}）"
            else:
                inst.exit_reason = "容器已退出"
            owner = db.get(User, inst.owner_id)
            if owner is not None:
                log_action(db, owner, "实例异常退出", inst.name, inst.exit_reason)
            changed = True
            continue

        if c_status == "running":
            docker_client.ensure_instance_services(container, inst)

        # 空闲 GPU 检测（仅对挂载了 GPU 的运行中实例）
        gids = inst.gpu_ids or []
        if gids and gpu_map:
            all_idle = True
            for gid in gids:
                info = gpu_map.get(gid)
                if info is None:
                    all_idle = False
                    break
                if (
                    info["utilization"] >= config.IDLE_GPU_UTIL_THRESHOLD
                    or info["memory_used"] >= config.IDLE_GPU_MEM_MB_THRESHOLD
                ):
                    all_idle = False
                    break
            if all_idle:
                if inst.idle_since is None:
                    inst.idle_since = now
                    changed = True
                elif idle_stop_hours > 0 and (now - inst.idle_since) >= timedelta(hours=idle_stop_hours):
                    try:
                        docker_client.stop_container(inst)
                        inst.status = "stopped"
                        inst.idle_since = None
                        inst.exit_reason = f"GPU 连续闲置超过 {idle_stop_hours} 小时，已自动停止释放显卡"
                        owner = db.get(User, inst.owner_id)
                        if owner is not None:
                            log_action(db, owner, "空闲自动停止", inst.name, inst.exit_reason)
                        changed = True
                    except Exception as exc:
                        log.warning("空闲自动停止实例 #%s 失败：%s", inst.id, exc)
            else:
                if inst.idle_since is not None:
                    inst.idle_since = None
                    changed = True

    # 1. 到期检查：到达 expires_at 后自动关机并进入 14 天保留期（容器环境与 /data 保持不变）
    due_instances = (
        db.query(Instance)
        .filter(
            Instance.status.in_(("running", "stopped")),
            Instance.expires_at.isnot(None),
            Instance.expires_at <= now,
        )
        .all()
    )
    for inst in due_instances:
        if inst.status == "running":
            try:
                docker_client.stop_container(inst)
            except Exception as exc:
                log.warning("到期停机实例 #%s 失败：%s", inst.id, exc)
                continue
        inst.status = "expired"
        inst.idle_since = None
        inst.retain_until = now + timedelta(days=config.INSTANCE_RETENTION_DAYS)
        inst.exit_reason = f"实例已到期停机，数据保留 {config.INSTANCE_RETENTION_DAYS} 天（超期将连同 /data 删除）"
        owner = db.get(User, inst.owner_id)
        if owner is not None:
            log_action(db, owner, "实例到期停机", inst.name, f"保留至 {inst.retain_until.strftime('%Y-%m-%d %H:%M')} UTC")
        changed = True

    # 2. 保留期到期清理：超过 retain_until 后删除容器及 /data 目录
    purge_instances = (
        db.query(Instance)
        .filter(
            Instance.status == "expired",
            Instance.retain_until.isnot(None),
            Instance.retain_until <= now,
        )
        .all()
    )
    for inst in purge_instances:
        _purge_expired_instance(db, inst)
        changed = True

    if changed:
        db.commit()


def _loop() -> None:
    while True:
        try:
            gpus = collect_gpus()
            _record_gpu_sample(gpus)
            gpu_map = {g["index"]: g for g in gpus}
            with SessionLocal() as db:
                _check_instances(db, gpu_map)
        except Exception as exc:
            log.debug("后台监控周期异常：%s", exc)
        _wakeup.wait(timeout=15)
        _wakeup.clear()


def start_monitor() -> None:
    global _monitor_started
    if _monitor_started:
        return
    _monitor_started = True
    threading.Thread(target=_loop, daemon=True, name="gpu-monitor").start()
    log.info("GPU 监控、OOM 检测、空闲回收与离线任务调度线程已启动")
