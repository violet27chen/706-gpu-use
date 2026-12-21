from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from .. import docker_client, monitor, system_metrics
from ..auth import get_current_user
from ..database import get_db
from ..gpu import collect_gpus, list_host_devices
from ..models import Instance, User

router = APIRouter(prefix="/api/gpus", tags=["gpus"])


@router.get("")
def list_gpus(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)) -> Dict[str, Any]:
    gpus = collect_gpus()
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
        for gpu_id in instance.gpu_ids or []:
            if not instance.gpu_shared:
                exclusive_set.add(gpu_id)
            occupancy.setdefault(gpu_id, []).append(
                {
                    "username": owner.username,
                    "display_name": owner.display_name or "",
                    "avatar": owner.avatar or "",
                    "instance": instance.name,
                    "shared": bool(instance.gpu_shared),
                    "idle_minutes": idle_min,
                    "kind": "instance",
                }
            )


    result = []
    for gpu in gpus:
        holders = occupancy.get(gpu["index"], [])
        shared_only = bool(holders) and gpu["index"] not in exclusive_set
        result.append(
            {
                **gpu,
                "occupied": bool(holders),
                "exclusive": gpu["index"] in exclusive_set,
                "shared_only": shared_only,
                "occupants": holders,
            }
        )

    snapshot = system_metrics.overview(gpus)

    return {
        "available": bool(gpus),
        "docker_available": docker_client.docker_available(),
        "gpus": result,
        "system": snapshot["system"],
        "thresholds": snapshot["thresholds"],
        "alerts": snapshot["alerts"],
    }


@router.get("/history")
def gpu_history(_current_user: User = Depends(get_current_user)) -> Dict[str, Any]:
    return {"history": monitor.get_gpu_history()}


@router.get("/devices")
def host_devices(_current_user: User = Depends(get_current_user)) -> Dict[str, Any]:
    return {"devices": list_host_devices()}
