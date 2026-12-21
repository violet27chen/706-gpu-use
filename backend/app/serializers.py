from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List, Optional

from . import config, vgpu
from .models import ImageResource, Instance, OperationLog, User


def user_out(
    user: User,
    *,
    instance_count: Optional[int] = None,
    gpu_count: Optional[int] = None,
) -> Dict[str, Any]:
    max_instances = user.max_instances if user.max_instances is not None else 0
    max_gpus = user.max_gpus if user.max_gpus is not None else 0
    data: Dict[str, Any] = {
        "id": user.id,
        "username": user.username,
        "display_name": user.display_name or "",
        "avatar": user.avatar or "",
        "role": user.role,
        "is_active": user.is_active,
        "max_instances": max_instances,
        "max_gpus": max_gpus,
        "max_instances_label": "不限制" if max_instances <= 0 else f"{max_instances} 个",
        "max_gpus_label": "不限制",
        "quota_note": "max_instances / max_gpus 为 0 表示不限制（并非禁止创建）",
        "created_at": user.created_at.strftime("%Y-%m-%d %H:%M") if user.created_at else "",
    }
    if instance_count is not None:
        data["instance_count"] = instance_count
    if gpu_count is not None:
        data["gpu_count"] = gpu_count
    return data


def instance_out(
    instance: Instance,
    owner: User,
    admin: bool = False,
    can_manage: bool = True,
    *,
    is_owner: bool = True,
    is_collaborator: bool = False,
    my_collab_status: str = "",
    viewer_id: Optional[int] = None,
    collaborators: Optional[List[Dict[str, Any]]] = None,
    pending_requests: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    ip = (instance.ip_address or "").strip()
    host = ip or config.PUBLIC_HOST
    windows = config.is_windows_image(instance.image)
    ssh_port = 0 if windows else config.INSTANCE_SSH_PORT if ip else instance.ssh_port
    desktop_port = (
        config.WINDOWS_VM_WEB_PORT if windows else config.INSTANCE_DESKTOP_PORT if ip else (instance.desktop_port or 0)
    )
    user = instance.ssh_user or "root"
    now = datetime.utcnow()
    idle_minutes = 0
    if instance.idle_since and instance.status == "running":
        idle_minutes = max(0, int((now - instance.idle_since).total_seconds() // 60))
    expires_in_seconds = (
        max(0, int((instance.expires_at - now).total_seconds()))
        if instance.expires_at is not None
        else None
    )
    retain_in_seconds = (
        max(0, int((instance.retain_until - now).total_seconds()))
        if instance.retain_until is not None
        else None
    )

    show_private = bool(admin or can_manage)
    data: Dict[str, Any] = {
        "id": instance.id,
        "name": instance.name,
        "note": (instance.note or "") if show_private else "",
        "image": instance.image,
        "runtime": "windows" if windows else "linux",
        "icon_key": config.infer_image_icon(instance.image),
        "gpu_ids": instance.gpu_ids or [],
        "gpu_allocations": instance.gpu_allocations if isinstance(instance.gpu_allocations, list) else [],
        "gpu_summary": vgpu.format_vgpu_summary(instance.gpu_allocations if isinstance(instance.gpu_allocations, list) else []),
        "gpu_shared": bool(instance.gpu_shared),
        "cpu_limit": int(instance.cpu_limit or 0),
        "memory_limit_gb": int(instance.memory_limit_gb or 0),
        "shm_size_gb": int(instance.shm_size_gb or 0),
        "devices": (instance.devices if isinstance(instance.devices, list) else []) if show_private else [],
        "mounts": (instance.mounts if isinstance(instance.mounts, list) else []) if show_private else [],
        "ip_address": ip if show_private else "",
        "ssh_port": ssh_port if show_private else 0,
        "ssh_host": host if show_private else "",
        "ssh_user": user if show_private else "",
        "desktop_enabled": bool(instance.desktop_enabled),
        "desktop_port": (desktop_port if instance.desktop_enabled else 0) if show_private else 0,
        "desktop_url": (
            f"http://{host}:{desktop_port}/" + ("" if windows else "vnc.html?autoconnect=1&resize=scale")
            if show_private and instance.desktop_enabled and desktop_port
            else ""
        ),
        "ssh_command": (
            (f"ssh {user}@{host}" if ssh_port == 22 else f"ssh {user}@{host} -p {ssh_port}")
            if show_private and not windows
            else ""
        ),
        "status": instance.status,
        "error": (instance.error or "") if show_private else "",
        "oom_killed": bool(instance.oom_killed),
        "exit_reason": (instance.exit_reason or "") if show_private else "",
        "idle_minutes": idle_minutes,
        "expires_at": instance.expires_at.strftime("%Y-%m-%d %H:%M") if instance.expires_at else "",
        "retain_until": instance.retain_until.strftime("%Y-%m-%d %H:%M") if instance.retain_until else "",
        "expires_in_seconds": expires_in_seconds,
        "retain_in_seconds": retain_in_seconds,
        "needs_recreate": bool(instance.needs_recreate),
        "progress": int(instance.progress or 0),
        "progress_stage": instance.progress_stage or "",
        "host_dir": instance.host_dir if show_private else "",
        "created_at": instance.created_at.strftime("%Y-%m-%d %H:%M") if instance.created_at else "",
        "owner_id": owner.id,
        "owner": owner.username,
        "owner_display_name": owner.display_name or "",
        "owner_avatar": owner.avatar or "",
        "is_owner": bool(is_owner),
        "can_manage": show_private,
        "can_admin_instance": bool(admin or is_owner),
        "is_collaborator": bool(is_collaborator),
        "my_collab_status": my_collab_status,
        "my_collab_request": next((item for item in pending_requests or [] if item["id"] == viewer_id), None),
        "collaborators": collaborators or [],
        "pending_requests": (pending_requests or []) if (admin or is_owner) else [],
    }
    return data




def image_out(
    img: ImageResource,
    *,
    owner: Optional[User] = None,
    local_exists: bool = False,
    local_size: Optional[int] = None,
    progress: int = 0,
    progress_stage: str = "",
) -> Dict[str, Any]:
    size_bytes = local_size if local_size is not None else int(img.size_bytes or 0)
    windows = config.is_windows_image(img.image_ref)
    return {
        "id": img.id,
        "name": img.name,
        "label": img.name,
        "image": img.image_ref,
        "image_ref": img.image_ref,
        "runtime": "windows" if windows else "linux",
        "unavailable_reason": config.windows_vm_unavailable_reason() if windows else "",
        "software_emulation": windows and not config.windows_vm_has_kvm(),
        "icon_key": img.icon_key or config.infer_image_icon(img.image_ref),
        "description": img.description or "",
        "desktop_image": img.desktop_image or "",
        "visibility": img.visibility or "private",
        "source": img.source or "custom",
        "owner_id": img.owner_id,
        "owner": owner.username if owner else "",
        "owner_display_name": (owner.display_name or "") if owner else "",
        "source_instance_name": img.source_instance_name or "",
        "status": img.status or "ready",
        "error": img.error or "",
        "progress": int(progress or 0),
        "progress_stage": progress_stage or "",
        "local_exists": local_exists,
        "size_bytes": size_bytes,
        "created_at": img.created_at.strftime("%Y-%m-%d %H:%M") if img.created_at else "",
    }


def log_out(log: OperationLog) -> Dict[str, Any]:
    return {
        "id": log.id,
        "actor_name": log.actor_name,
        "action": log.action,
        "target": log.target,
        "detail": log.detail,
        "created_at": log.created_at.strftime("%Y-%m-%d %H:%M:%S") if log.created_at else "",
    }
