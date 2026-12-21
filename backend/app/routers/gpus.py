from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from .. import docker_client, monitor, system_metrics, vgpu
from ..auth import get_current_user, require_admin
from ..database import get_db
from ..gpu import collect_gpus, list_host_devices
from ..models import Instance, User

router = APIRouter(prefix="/api/gpus", tags=["gpus"])


@router.get("")
def list_gpus(
    exclude_instance_id: Optional[int] = Query(default=None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    gpus = collect_gpus()
    profiles = vgpu.available_profiles(db, gpus, exclude_instance_id=exclude_instance_id)
    vgpu_enabled = bool(vgpu.host_vgpu_lib_path())

    # 普通成员仅返回可申请的 GPU 规格与当前可开张数，不暴露宿主机物理卡、进程和主机硬件指标
    if current_user.role != "admin":
        return {
            "available": bool(gpus),
            "docker_available": docker_client.docker_available(),
            "vgpu_enabled": vgpu_enabled,
            "vgpu_profiles": profiles,
            "gpus": [],
            "system": None,
            "thresholds": {},
            "alerts": [],
        }

    occupancy: Dict[int, List[Dict[str, Any]]] = {}
    exclusive_set = set()
    now = datetime.utcnow()

    active = db.query(Instance, User).join(User, Instance.owner_id == User.id).all()
    for instance, owner in active:
        if instance.status not in ("running", "initializing"):
            continue
        idle_min = (
            max(0, int((now - instance.idle_since).total_seconds() // 60))
            if instance.idle_since and instance.status == "running"
            else 0
        )
        alloc_map: Dict[int, Dict[str, Any]] = {}
        if isinstance(instance.gpu_allocations, list):
            for a in instance.gpu_allocations:
                if isinstance(a, dict) and a.get("physical_gpu_id") is not None:
                    alloc_map[int(a["physical_gpu_id"])] = a
        for gpu_id in instance.gpu_ids or []:
            if not instance.gpu_shared:
                exclusive_set.add(gpu_id)
            alloc = alloc_map.get(gpu_id)
            occupancy.setdefault(gpu_id, []).append(
                {
                    "username": owner.username,
                    "display_name": owner.display_name or "",
                    "avatar": owner.avatar or "",
                    "instance": instance.name,
                    "shared": bool(instance.gpu_shared),
                    "idle_minutes": idle_min,
                    "kind": "instance",
                    "memory_gb": int(alloc["memory_gb"]) if alloc and alloc.get("memory_gb") else 0,
                    "model_name": str(alloc.get("model_name") or "") if alloc else "",
                }
            )

    mem_state = vgpu.compute_gpu_memory_state(db, gpus)

    result = []
    for gpu in gpus:
        idx = gpu["index"]
        holders = occupancy.get(idx, [])
        ms = mem_state.get(idx, {})
        is_exclusive = (idx in exclusive_set) or bool(ms.get("exclusive"))
        shared_only = bool(holders) and not is_exclusive
        result.append(
            {
                **gpu,
                "occupied": bool(holders),
                "exclusive": is_exclusive,
                "shared_only": shared_only,
                "occupants": holders,
                "total_gb": int(ms.get("total_gb") or 0),
                "allocated_gb": int(ms.get("allocated_gb") or 0),
                "free_gb": int(ms.get("free_gb") or 0),
                "slices": ms.get("slices", []),
            }
        )

    snapshot = system_metrics.overview(gpus)

    return {
        "available": bool(gpus),
        "docker_available": docker_client.docker_available(),
        "vgpu_enabled": vgpu_enabled,
        "vgpu_profiles": profiles,
        "gpus": result,
        "system": snapshot["system"],
        "thresholds": snapshot["thresholds"],
        "alerts": snapshot["alerts"],
    }


@router.get("/history")
def gpu_history(_admin: User = Depends(require_admin)) -> Dict[str, Any]:
    return {"history": monitor.get_gpu_history()}


@router.get("/devices")
def host_devices(_current_user: User = Depends(get_current_user)) -> Dict[str, Any]:
    return {"devices": list_host_devices()}
