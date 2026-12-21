from __future__ import annotations

import logging
import os
import shutil
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Callable, Dict, List, Set, Tuple

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from .. import config, docker_client, network_shim, schemas, training_metrics, vgpu
from ..auth import get_current_user
from ..database import SessionLocal, get_db
from ..gpu import collect_gpus
from ..models import ImageResource, Instance, InstanceCollaborator, User
from ..serializers import instance_out
from ..utils import log_action
from .storage import safe_user_path

router = APIRouter(prefix="/api/instances", tags=["instances"])
log = logging.getLogger("workshop706")

_completion_cache: Dict[Tuple[int, str, str], Tuple[float, List[str]]] = {}

# 当前进程内正在后台创建/启动/重启/重建的实例 ID
_provisioning_lock = threading.Lock()
_provisioning: Set[int] = set()
# 创建实例时的 GPU / 配额 / IP 分配互斥锁，防止并发冲突
_create_lock = threading.Lock()

_FORBIDDEN_MOUNT_TARGETS = {
    "/", "/bin", "/boot", "/dev", "/etc", "/lib", "/lib64",
    "/proc", "/run", "/sbin", "/sys", "/usr", "/var", "/datasets", "/cache",
}


def _check_image_access(db: Session, image_ref: str, current_user: User) -> None:
    resource = db.query(ImageResource).filter_by(image_ref=image_ref).first()
    if resource is None and "/workshop706-recreate/" in f"/{image_ref}":
        raise HTTPException(status_code=404, detail="镜像不存在")
    if resource and resource.visibility == "private" and resource.owner_id != current_user.id and current_user.role != "admin":
        raise HTTPException(status_code=403, detail="无权使用该镜像")


def _normalize_mounts(username: str, raw_mounts: List[Any]) -> List[Dict[str, Any]]:
    result: List[Dict[str, Any]] = []
    seen_targets: Set[str] = set()
    for item in raw_mounts or []:
        if isinstance(item, dict):
            src_raw = str(item.get("source") or "")
            tgt_raw = str(item.get("target") or "")
            ro = bool(item.get("readonly"))
        else:
            src_raw = str(getattr(item, "source", "") or "")
            tgt_raw = str(getattr(item, "target", "") or "")
            ro = bool(getattr(item, "readonly", False))
        target = "/" + "/".join(p for p in tgt_raw.strip().replace("\\", "/").split("/") if p)
        if not tgt_raw.strip().startswith("/") or ".." in tgt_raw or "\x00" in tgt_raw or any(c.isspace() for c in target):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"非法容器挂载路径：{tgt_raw}")
        if target in _FORBIDDEN_MOUNT_TARGETS:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"禁止挂载到系统目录：{target}")
        if target in seen_targets:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"容器挂载路径重复：{target}")
        seen_targets.add(target)
        resolved = safe_user_path(username, src_raw)
        if not resolved.exists():
            resolved.mkdir(parents=True, exist_ok=True)
        cleaned_src = "/".join(p for p in src_raw.strip().replace("\\", "/").split("/") if p and p != ".")
        result.append({"source": cleaned_src, "target": target, "readonly": ro})
    return result


def _resolve_mounts_for_docker(username: str, mounts: List[Any]) -> List[Dict[str, Any]]:
    resolved: List[Dict[str, Any]] = []
    if not username:
        return resolved
    for item in mounts or []:
        if not isinstance(item, dict):
            continue
        src = str(item.get("source") or "")
        target = str(item.get("target") or "").strip()
        if not target:
            continue
        host_path = safe_user_path(username, src)
        if not host_path.exists():
            host_path.mkdir(parents=True, exist_ok=True)
        resolved.append(
            {"host_path": str(host_path), "target": target, "readonly": bool(item.get("readonly"))}
        )
    return resolved


def _is_approved_collaborator(db: Session, instance_id: int, user_id: int) -> bool:
    return (
        db.query(InstanceCollaborator)
        .filter(
            InstanceCollaborator.instance_id == instance_id,
            InstanceCollaborator.user_id == user_id,
            InstanceCollaborator.status == "approved",
        )
        .first()
        is not None
    )


def _serialize_instance(db: Session, instance: Instance, owner: User, current_user: User) -> Dict[str, Any]:
    rows = (
        db.query(InstanceCollaborator, User)
        .join(User, InstanceCollaborator.user_id == User.id)
        .filter(InstanceCollaborator.instance_id == instance.id)
        .order_by(InstanceCollaborator.created_at.asc())
        .all()
    )
    approved: List[Dict[str, Any]] = []
    pending: List[Dict[str, Any]] = []
    my_status = ""
    for col, usr in rows:
        if col.user_id == current_user.id:
            my_status = col.status
        item = {
            "id": usr.id,
            "username": usr.username,
            "display_name": usr.display_name or "",
            "avatar": usr.avatar or "",
        }
        if col.status == "approved":
            approved.append(item)
        elif col.status == "pending":
            pending.append(
                {
                    **item,
                    "note": col.note or "",
                    "created_at": col.created_at.strftime("%Y-%m-%d %H:%M") if col.created_at else "",
                }
            )
    is_admin = current_user.role == "admin"
    is_owner = owner.id == current_user.id
    is_collab = my_status == "approved" and not is_owner
    return instance_out(
        instance,
        owner,
        admin=is_admin,
        can_manage=(is_admin or is_owner or is_collab),
        is_owner=is_owner,
        is_collaborator=is_collab,
        my_collab_status=my_status,
        viewer_id=current_user.id,
        collaborators=approved,
        pending_requests=pending,
    )


def _get_owned(
    instance_id: int,
    current_user: User,
    db: Session,
    *,
    allow_collaborator: bool = True,
) -> tuple[Instance, User]:
    row = db.query(Instance, User).join(User, Instance.owner_id == User.id).filter(Instance.id == instance_id).first()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="实例不存在")
    instance, owner = row
    if current_user.role == "admin" or instance.owner_id == current_user.id:
        return instance, owner
    if allow_collaborator and _is_approved_collaborator(db, instance.id, current_user.id):
        return instance, owner
    detail = "只能操作自己名下或参与共创的实例" if allow_collaborator else "仅实例创建者或管理员可执行此操作"
    raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)


def _gpu_locks(db: Session, exclude_instance_id: int | None = None) -> tuple[set[int], set[int]]:
    """返回 (独占占用卡, 共享占用卡)。"""
    exclusive: set[int] = set()
    shared: set[int] = set()
    for instance in db.query(Instance).filter(Instance.status.in_(["running", "initializing"])).all():
        if exclude_instance_id is not None and instance.id == exclude_instance_id:
            continue
        if instance.gpu_shared:
            shared.update(instance.gpu_ids or [])
        else:
            exclusive.update(instance.gpu_ids or [])
    return exclusive, shared


def _check_gpu_conflict(
    db: Session,
    gpu_ids: List[int],
    gpu_shared: bool,
    exclude_instance_id: int | None = None,
) -> set[int]:
    # 全部 GPU 规格均为无限制共享模式，不拦截占用冲突
    return set()


def _check_user_gpu_quota(
    db: Session,
    user: User,
    new_gpu_ids: List[int],
    exclude_instance_id: int | None = None,
) -> None:
    # 全部改为无限制，不拦截个人 GPU 数量上限
    return


def _progress_reporter(db: Session, instance_id: int) -> Callable[[int, str], None]:
    """把后台线程里的真实阶段进度写回数据库，供列表轮询展示。"""
    state = {"p": -1, "s": ""}

    def report(percent: int, stage: str) -> None:
        percent = max(0, min(100, int(percent)))
        stage = (stage or "")[:64]
        if percent == state["p"] and stage == state["s"]:
            return
        state["p"], state["s"] = percent, stage
        try:
            db.query(Instance).filter(Instance.id == instance_id).update(
                {Instance.progress: percent, Instance.progress_stage: stage}
            )
            db.commit()
        except Exception:
            db.rollback()

    return report


def _heal_initializing(db: Session) -> None:
    """自愈：修正因创建进程中断而停留在 initializing 的实例。"""
    rows = db.query(Instance).filter(Instance.status == "initializing").all()
    if not rows:
        return
    with _provisioning_lock:
        active = set(_provisioning)
    changed = False
    now = datetime.utcnow()
    for instance in rows:
        if instance.id in active:
            continue
        if instance.created_at and now - instance.created_at < timedelta(seconds=20):
            continue
        container = docker_client.find_container(instance)
        if container is not None and container.status in ("running", "restarting"):
            state, _, pct, stage, _ = docker_client.read_state(container)
            if state == "ok":
                instance.container_id = container.id
                instance.status = "running"
                instance.error = ""
                instance.progress = 100
                instance.progress_stage = "就绪"
                changed = True
            elif state.startswith("error:"):
                instance.container_id = container.id
                instance.status = "error"
                instance.error = state[len("error:"):].strip()[:500]
                instance.progress_stage = "失败"
                changed = True
            elif instance.created_at and now - instance.created_at > timedelta(seconds=config.INSTANCE_INIT_TIMEOUT):
                instance.container_id = container.id
                instance.status = "error"
                instance.error = "初始化超时"
                instance.progress_stage = "失败"
                changed = True
            elif stage:
                instance.container_id = container.id
                instance.progress = pct
                instance.progress_stage = stage
                changed = True
        elif container is not None:
            instance.container_id = container.id
            instance.status = "stopped"
            changed = True
        else:
            instance.status = "error"
            instance.error = "初始化中断"
            instance.progress_stage = "失败"
            changed = True
    if changed:
        db.commit()


def _provision_instance(instance_id: int) -> None:
    """后台完成镜像拉取 + 容器创建/启动，并持续写回真实进度。"""
    db = SessionLocal()
    try:
        instance = db.get(Instance, instance_id)
        if instance is None:
            return
        owner_id = instance.owner_id
        owner_row = db.get(User, owner_id)
        owner_name = owner_row.username if owner_row else ""
        report = _progress_reporter(db, instance_id)
        old_container = None
        container = None
        promoted = False
        try:
            report(0, "准备创建")

            def image_progress(pct: int, stage: str) -> None:
                report(int(pct * 35 / 100), stage)

            temp_tag = ""
            launch_image = instance.image if instance.desktop_enabled else docker_client.headless_image_for(instance.image)
            previous_image = instance.recreate_from_image or instance.image
            new_base_image = config.base_image_for(previous_image) != config.base_image_for(instance.image)
            if instance.needs_recreate:
                old_container = docker_client.find_container(instance)
                if old_container is not None:
                    docker_client.remove_pending_replacements(instance.id, old_container.id)
                    report(15, "保存原容器环境")
                    if old_container.status in ("running", "restarting"):
                        old_container.stop(timeout=120 if config.is_windows_image(previous_image) else 15)
                    temp_repo = f"workshop706-recreate/inst-{instance.id}"
                    snapshot_version = old_container.id[:12]
                    temp_tag = f"{temp_repo}:{snapshot_version}"
                    snapshot_size = docker_client.commit_container(old_container, temp_repo, snapshot_version, "before-recreate")
                    if not new_base_image and not config.is_windows_image(instance.image):
                        launch_image = temp_tag
                elif instance.container_id:
                    raise RuntimeError("原容器不可用，已暂停重建")
            if launch_image != temp_tag:
                docker_client.ensure_image(launch_image, progress=image_progress)
            report(35, "镜像就绪")
            report(38, "创建容器")
            # 宿主机 shim 路由先就绪，容器启动后平台即可通过实例独立 IP 连接
            if instance.ip_address:
                network_shim.ensure_shim()
                network_shim.add_route(instance.ip_address)
            container = docker_client.create_container(
                instance_id=instance.id,
                owner=owner_name,
                name=instance.name,
                image=launch_image,
                gpu_ids=list(instance.gpu_ids or []),
                ip_address=instance.ip_address or "",
                ssh_user=instance.ssh_user or "root",
                desktop_enabled=bool(instance.desktop_enabled),
                ssh_password=instance.ssh_password,
                host_dir=instance.host_dir,
                cpu_limit=int(instance.cpu_limit or 0),
                memory_limit_gb=int(instance.memory_limit_gb or 0),
                shm_size_gb=int(instance.shm_size_gb or 0),
                devices=list(instance.devices or []),
                mounts=_resolve_mounts_for_docker(owner_name, list(instance.mounts or [])),
                gpu_allocations=list(instance.gpu_allocations or []),
                replaces=old_container.id if old_container is not None else "",
                preserved_mounts=old_container.attrs.get("Mounts") if old_container is not None and not new_base_image else None,
                service_key=docker_client.service_instance_key(instance),
            )
            report(42, "启动容器")
            container.start()
            started_at = docker_client._container_started_epoch(container)

            def init_progress(pct: int, stage: str) -> None:
                report(45 + int(pct * 0.55), stage)

            ready, reason = docker_client.wait_init(
                container,
                config.INSTANCE_INIT_TIMEOUT,
                on_progress=init_progress,
                started_at=started_at,
            )
            if not ready:
                raise RuntimeError(reason)
            if instance.desktop_enabled and not config.is_windows_image(instance.image):
                docker_client.ensure_desktop_ui(container)
            if old_container is not None and not config.is_windows_image(instance.image):
                if not docker_client.apply_container_login(container, instance.ssh_user, instance.ssh_password):
                    raise RuntimeError("新容器的 SSH 登录信息未生效")
            docker_client.ensure_instance_services(container, instance)
            db.expire_all()
            current = db.get(Instance, instance_id)
            if current is None:
                try:
                    container.remove(force=True)
                except Exception:
                    pass
                return
            current.container_id = container.id
            current.status = "running"
            current.error = ""
            current.oom_killed = False
            current.exit_reason = ""
            current.idle_since = None
            current.needs_recreate = False
            current.recreate_from_image = ""
            current.progress = 100
            current.progress_stage = "就绪"
            if temp_tag and new_base_image and owner_row is not None:
                if db.query(ImageResource).filter_by(image_ref=temp_tag).first() is None:
                    db.add(ImageResource(
                        name=f"{current.name[:48]} · 旧环境快照",
                        image_ref=temp_tag,
                        icon_key=config.infer_image_icon(previous_image),
                        description="更换基础镜像前保存的容器环境。",
                        visibility="private",
                        owner_id=owner_id,
                        source="committed",
                        source_instance_name=current.name,
                        status="ready",
                        size_bytes=snapshot_size,
                    ))
            db.commit()
            promoted = True
            if old_container is not None:
                try:
                    old_container.remove()
                except Exception as exc:
                    log.warning("保留实例 #%s 的旧容器：%s", instance.id, exc)
            owner = db.get(User, owner_id)
            if owner is not None:
                log_action(
                    db,
                    owner,
                    "创建实例",
                    current.name,
                    f"GPU {','.join(str(g) for g in (current.gpu_ids or []))} · {current.image}",
                )
        except Exception as exc:
            if promoted:
                log.warning("实例 #%s 已就绪，记录操作日志失败：%s", instance_id, exc)
                return
            tail = ""
            try:
                if container is not None:
                    tail = docker_client.init_log_tail(container)
            except Exception:
                pass
            try:
                if container is not None:
                    container.remove(force=True)
            except Exception:
                pass
            db.rollback()
            current = db.get(Instance, instance_id)
            if current is not None:
                reason = str(exc)
                if docker_client.is_timeout_error(exc):
                    reason = (
                        "创建实例超时：Docker 服务处理耗时过长（多 GPU 容器创建或镜像解压较慢）。"
                        f"请稍后重试。原始错误：{reason}"
                    )
                if tail and tail not in reason:
                    reason = f"{reason} · 日志：{tail}"
                current.status = "error"
                current.error = reason[:800]
                if old_container is not None:
                    current.container_id = old_container.id
                    current.error = ("原容器已保留 · " + current.error)[:800]
                current.progress_stage = "失败"
                db.commit()
                owner = db.get(User, owner_id)
                if owner is not None:
                    log_action(db, owner, "实例创建失败", current.name, current.error[:200])
            log.warning("实例 #%s 初始化失败：%s", instance_id, exc)
    finally:
        db.close()
        with _provisioning_lock:
            _provisioning.discard(instance_id)


def _resume_instance(instance_id: int, action: str) -> None:
    """后台启动/重启容器并等待初始化完成，真实进度写回数据库。"""
    db = SessionLocal()
    try:
        instance = db.get(Instance, instance_id)
        if instance is None:
            return
        report = _progress_reporter(db, instance_id)
        label = "启动" if action == "start" else "重启"
        try:
            report(8, "启动容器" if action == "start" else "重启容器")
            if action == "start":
                docker_client.start_container(instance)
            else:
                docker_client.restart_container(instance)
            container = docker_client.find_container(instance)
            if container is None:
                raise RuntimeError("容器不存在")
            started_at = docker_client._container_started_epoch(container)

            def init_progress(pct: int, stage: str) -> None:
                report(10 + int(pct * 0.88), stage)

            ready, reason = docker_client.wait_init(
                container,
                config.INSTANCE_INIT_TIMEOUT,
                on_progress=init_progress,
                started_at=started_at,
            )
            if not ready:
                raise RuntimeError(reason)
            if not config.is_windows_image(instance.image):
                if instance.desktop_enabled:
                    docker_client.ensure_desktop_ui(container)
                # 容器停止期间编辑过的 SSH 用户名 / 密码在这里落到容器内
                docker_client.apply_container_login(container, instance.ssh_user or "root", instance.ssh_password)
            docker_client.ensure_instance_services(container, instance)
            db.expire_all()
            current = db.get(Instance, instance_id)
            if current is None:
                return
            current.container_id = container.id
            current.status = "running"
            current.error = ""
            current.progress = 100
            current.progress_stage = "就绪"
            db.commit()
            actor = db.get(User, current.owner_id)
            if actor is not None:
                log_action(db, actor, f"{label}实例", current.name, "")
        except Exception as exc:
            db.rollback()
            current = db.get(Instance, instance_id)
            if current is not None:
                current.status = "error"
                current.error = f"{label}失败：{exc}"[:500]
                current.progress_stage = "失败"
                db.commit()
                actor = db.get(User, current.owner_id)
                if actor is not None:
                    log_action(db, actor, f"{label}实例失败", current.name, current.error[:200])
            log.warning("实例 #%s %s失败：%s", instance_id, label, exc)
    finally:
        db.close()
        with _provisioning_lock:
            _provisioning.discard(instance_id)


def resume_unhealthy() -> None:
    """启动自愈：保留原有环境并重新初始化不可连接的容器。"""
    db = SessionLocal()
    try:
        rows = (
            db.query(Instance)
            .filter(Instance.status.in_(["running", "initializing"]))
            .all()
        )
        for instance in rows:
            if config.is_windows_image(instance.image):
                continue
            with _provisioning_lock:
                if instance.id in _provisioning:
                    continue
            container = docker_client.find_container(instance)
            if container is None or container.status not in ("running", "restarting"):
                continue
            state = docker_client.init_status(container)
            reason = ""
            if state == "ok":
                if instance.desktop_enabled and not docker_client.has_gnome_desktop(container):
                    reason = "桌面环境升级为 Ubuntu GNOME"
                else:
                    if instance.desktop_enabled and instance.status == "running":
                        docker_client.ensure_desktop_ui(container)
                    continue
            elif state.startswith("error:"):
                continue
            elif docker_client.init_busy(container):
                continue
            else:
                desktop = bool(instance.desktop_enabled)
                if instance.status == "running":
                    fresh = instance.created_at and datetime.utcnow() - instance.created_at < timedelta(seconds=30)
                    if fresh or docker_client.probe_ready(container, desktop):
                        continue
                elif docker_client.probe_ready(container, desktop):
                    continue
            with _provisioning_lock:
                _provisioning.add(instance.id)
            if not instance.needs_recreate:
                instance.recreate_from_image = instance.image
            instance.needs_recreate = True
            instance.status = "initializing"
            instance.error = ""
            instance.progress = 0
            instance.progress_stage = "重建容器"
            db.commit()
            log.info(
                "自愈：实例 #%s（%s）%s，按最新初始化脚本重建容器",
                instance.id,
                instance.name,
                reason or "容器未就绪",
            )
            threading.Thread(
                target=_provision_instance,
                args=(instance.id,),
                daemon=True,
                name=f"heal-{instance.id}",
            ).start()
    finally:
        db.close()


def _allocate_ip(db: Session, exclude_instance_id: int | None = None) -> str | None:
    """从实例 IP 池分配一个空闲地址：跳过数据库中已占用以及局域网里能 ping 通的地址。"""
    used: Set[str] = set()
    for instance in db.query(Instance).all():
        if exclude_instance_id is not None and instance.id == exclude_instance_id:
            continue
        ip = (instance.ip_address or "").strip()
        if ip:
            used.add(ip)
    for ip in network_shim.pool_ips():
        if ip in used:
            continue
        if network_shim.ping_alive(ip):
            log.info("IP %s 已被局域网其他设备占用，跳过", ip)
            continue
        return ip
    return None


def _reset_foreign_ips(db: Session) -> None:
    """换服务器或调整实例网段后：清空不属于当前 IP 池的旧实例 IP，交由网络迁移重新分配并重建。"""
    pool = set(network_shim.pool_ips())
    if not pool:
        return
    changed = False
    for instance in db.query(Instance).all():
        ip = (instance.ip_address or "").strip()
        if not ip or ip in pool:
            continue
        with _provisioning_lock:
            if instance.id in _provisioning:
                continue
        log.info(
            "实例 #%s（%s）的 IP %s 不在当前实例 IP 池内，重置以在当前网络重新分配",
            instance.id, instance.name, ip,
        )
        network_shim.del_route(ip)
        instance.ip_address = ""
        changed = True
    if changed:
        db.commit()


def migrate_legacy_instances() -> None:
    """将旧版实例迁移到独立 IP 网络并保留容器环境。"""
    db = SessionLocal()
    try:
        rows = (
            db.query(Instance)
            .filter((Instance.ip_address == "") | (Instance.ip_address.is_(None)))
            .all()
        )
        for instance in rows:
            with _provisioning_lock:
                if instance.id in _provisioning:
                    continue
            ip = _allocate_ip(db, exclude_instance_id=instance.id)
            if not ip:
                log.warning("迁移实例 #%s 失败：实例 IP 池已耗尽", instance.id)
                continue
            if not instance.needs_recreate:
                instance.recreate_from_image = instance.image
            instance.needs_recreate = True
            instance.ip_address = ip
            windows = config.is_windows_image(instance.image)
            instance.ssh_port = 0 if windows else config.INSTANCE_SSH_PORT
            if instance.desktop_enabled:
                instance.desktop_port = config.WINDOWS_VM_WEB_PORT if windows else config.INSTANCE_DESKTOP_PORT
            instance.status = "initializing"
            instance.error = ""
            instance.progress = 0
            instance.progress_stage = "迁移到独立 IP 网络"
            db.commit()
            with _provisioning_lock:
                _provisioning.add(instance.id)
            log.info("迁移实例 #%s（%s）到 ipvlan 网络，IP=%s", instance.id, instance.name, ip)
            threading.Thread(
                target=_provision_instance,
                args=(instance.id,),
                daemon=True,
                name=f"migrate-{instance.id}",
            ).start()
    finally:
        db.close()


def startup_recover() -> None:
    """启动恢复：先重置不属于当前网段的旧 IP，再迁移旧版网络实例，最后执行常规自愈。"""
    try:
        db = SessionLocal()
        try:
            _reset_foreign_ips(db)
        finally:
            db.close()
    except Exception as exc:  # noqa: BLE001
        log.warning("检查旧实例 IP 归属失败：%s", exc)
    try:
        migrate_legacy_instances()
    except Exception as exc:  # noqa: BLE001
        log.warning("迁移旧版实例失败：%s", exc)
    resume_unhealthy()


@router.get("")
def list_instances(
    db: Session = Depends(get_db), current_user: User = Depends(get_current_user)
) -> List[Dict[str, Any]]:
    _heal_initializing(db)
    query = db.query(Instance, User).join(User, Instance.owner_id == User.id)
    rows = query.order_by(Instance.id.desc()).all()
    is_admin = current_user.role == "admin"
    collab_rows = (
        db.query(InstanceCollaborator, User)
        .join(User, InstanceCollaborator.user_id == User.id)
        .order_by(InstanceCollaborator.created_at.asc())
        .all()
    )
    approved_map: Dict[int, List[Dict[str, Any]]] = {}
    pending_map: Dict[int, List[Dict[str, Any]]] = {}
    my_status_map: Dict[int, str] = {}
    for col, usr in collab_rows:
        if col.user_id == current_user.id:
            my_status_map[col.instance_id] = col.status
        item = {
            "id": usr.id,
            "username": usr.username,
            "display_name": usr.display_name or "",
            "avatar": usr.avatar or "",
        }
        if col.status == "approved":
            approved_map.setdefault(col.instance_id, []).append(item)
        elif col.status == "pending":
            pending_map.setdefault(col.instance_id, []).append(
                {
                    **item,
                    "note": col.note or "",
                    "created_at": col.created_at.strftime("%Y-%m-%d %H:%M") if col.created_at else "",
                }
            )
    result: List[Dict[str, Any]] = []
    for instance, owner in rows:
        is_owner = owner.id == current_user.id
        my_status = my_status_map.get(instance.id, "")
        is_collab = my_status == "approved" and not is_owner
        result.append(
            instance_out(
                instance,
                owner,
                admin=is_admin,
                can_manage=(is_admin or is_owner or is_collab),
                is_owner=is_owner,
                is_collaborator=is_collab,
                my_collab_status=my_status,
                viewer_id=current_user.id,
                collaborators=approved_map.get(instance.id, []),
                pending_requests=pending_map.get(instance.id, []),
            )
        )
    return result


@router.get("/collaboration/requests")
def list_collaboration_requests(
    current_user: User = Depends(get_current_user), db: Session = Depends(get_db),
) -> Dict[str, List[Dict[str, Any]]]:
    incoming, outgoing = [], []
    for row in list_instances(db=db, current_user=current_user):
        instance = {"instance_id": row["id"], "instance_name": row["name"], "owner": row["owner"]}
        for request in row["pending_requests"]:
            if request["id"] != current_user.id:
                incoming.append({**instance, **request})
        if row["my_collab_request"]:
            outgoing.append({**instance, **row["my_collab_request"]})
    return {"incoming": incoming, "outgoing": outgoing}


@router.post("", status_code=status.HTTP_201_CREATED)
def create_instance(
    payload: schemas.CreateInstanceRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    if config.is_windows_image(payload.image):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Windows 镜像已下架")
    _check_image_access(db, payload.image, current_user)
    raw_gpu_requests = [
        {"profile_id": item.profile_id, "count": item.count}
        for item in (payload.gpu_requests or [])
        if item.count > 0
    ]
    gpu_ids = sorted(set(payload.gpu_ids or []))
    if not raw_gpu_requests and len(payload.gpu_ids or []) != len(gpu_ids):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="GPU 编号不能重复")

    gpus: List[Dict[str, Any]] = []
    if raw_gpu_requests or gpu_ids:
        gpus = collect_gpus()
        if not gpus:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="未读取到 GPU 信息",
            )
        if not raw_gpu_requests:
            max_index = max(gpu["index"] for gpu in gpus)
            if any(g < 0 or g > max_index for g in gpu_ids):
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="GPU 编号超出物理卡范围")

    clean_devices = [d.strip() for d in (payload.devices or []) if d.strip().startswith("/dev/")]
    clean_mounts = _normalize_mounts(current_user.username, payload.mounts or [])
    gpu_allocations: List[Dict[str, Any]] = []
    resolved_gpu_shared = bool(payload.gpu_shared) if gpu_ids else False

    with _create_lock:
        owned_count = (
            db.query(Instance)
            .filter(Instance.owner_id == current_user.id, Instance.status != "error")
            .count()
        )
        if current_user.max_instances and current_user.max_instances > 0 and owned_count >= current_user.max_instances:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"最多创建 {current_user.max_instances} 个实例",
            )
        duplicate = (
            db.query(Instance)
            .filter(
                Instance.owner_id == current_user.id,
                Instance.name == payload.name,
                Instance.status != "error",
            )
            .first()
        )
        if duplicate is not None:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="同名实例已存在")

        if raw_gpu_requests:
            gpu_allocations, gpu_ids, resolved_gpu_shared = vgpu.plan_vgpu_allocations(
                db, gpus, raw_gpu_requests
            )
            _check_user_gpu_quota(db, current_user, gpu_ids)
        else:
            _check_user_gpu_quota(db, current_user, gpu_ids)
            conflict = _check_gpu_conflict(db, gpu_ids, bool(payload.gpu_shared))
            if conflict:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"GPU {', '.join(str(g) for g in sorted(conflict))} 已被占用",
                )

        ssh_user = (payload.ssh_user or "root").strip() or "root"
        ip_address = _allocate_ip(db)
        if not ip_address:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="实例 IP 地址池已耗尽，请联系管理员扩容",
            )

        image = payload.image
        if payload.desktop_enabled:
            image = config.desktop_image_for(image)

        ssh_password = payload.ssh_password
        host_dir = str(config.GPU_USER_DIR / current_user.username / payload.name)
        try:
            os.makedirs(host_dir, mode=0o775, exist_ok=True)
            os.chmod(host_dir, 0o775)
        except OSError as exc:
            raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"创建数据目录失败：{exc}")

        duration_days = max(
            1,
            min(
                config.INSTANCE_MAX_DURATION_DAYS,
                int(payload.duration_days or config.INSTANCE_DEFAULT_DURATION_DAYS),
            ),
        )
        instance = Instance(
            name=payload.name,
            owner_id=current_user.id,
            image=image,
            note=payload.note,
            gpu_ids=gpu_ids,
            gpu_allocations=gpu_allocations,
            gpu_shared=resolved_gpu_shared,
            cpu_limit=int(payload.cpu_limit or 0),
            memory_limit_gb=int(payload.memory_limit_gb or 0),
            shm_size_gb=int(payload.shm_size_gb or 0),
            devices=clean_devices,
            mounts=clean_mounts,
            ssh_port=config.INSTANCE_SSH_PORT,
            ip_address=ip_address,
            ssh_user=ssh_user,
            desktop_enabled=payload.desktop_enabled,
            desktop_port=config.INSTANCE_DESKTOP_PORT if payload.desktop_enabled else 0,
            ssh_password=ssh_password,
            status="initializing",
            error="",
            progress=0,
            progress_stage="准备创建",
            expires_at=datetime.utcnow() + timedelta(days=duration_days),
            retain_until=None,
            host_dir=host_dir,
        )
        db.add(instance)
        db.commit()
        db.refresh(instance)

    with _provisioning_lock:
        _provisioning.add(instance.id)
    try:
        threading.Thread(
            target=_provision_instance,
            args=(instance.id,),
            daemon=True,
            name=f"provision-{instance.id}",
        ).start()
    except Exception as exc:
        with _provisioning_lock:
            _provisioning.discard(instance.id)
        instance.status = "error"
        instance.error = f"无法启动初始化任务：{exc}"
        instance.progress_stage = "失败"
        db.commit()

    result = instance_out(instance, current_user)
    result["ssh_password"] = ssh_password
    return result


@router.patch("/{instance_id}")
def update_instance(
    instance_id: int,
    payload: schemas.UpdateInstanceRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, owner = _get_owned(instance_id, current_user, db)
    if payload.image and config.is_windows_image(payload.image):
        raise HTTPException(status_code=400, detail="Windows 镜像已下架")
    if config.is_windows_image(instance.image):
        raise HTTPException(status_code=400, detail="请在 Windows 桌面中修改设置")
    if instance.status == "initializing":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例正在初始化")
    with _provisioning_lock:
        if instance.id in _provisioning:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例正在处理中")

    changed: List[str] = []
    hardware_changed = False
    was_running = instance.status == "running"

    orig_allocs = list(instance.gpu_allocations or []) if isinstance(instance.gpu_allocations, list) else []
    new_gpu_allocations = list(orig_allocs)
    new_gpu_ids = sorted(set(instance.gpu_ids or []))
    new_gpu_shared = bool(instance.gpu_shared)
    using_vgpu_update = payload.gpu_requests is not None

    if using_vgpu_update:
        raw_reqs = [
            {"profile_id": item.profile_id, "count": item.count}
            for item in (payload.gpu_requests or [])
            if item.count > 0
        ]
        old_sig = sorted(
            (str(a.get("profile_id") or ""), int(a.get("memory_gb") or 0))
            for a in orig_allocs
            if isinstance(a, dict)
        )
        if raw_reqs:
            gpus = collect_gpus()
            planned_allocs, planned_ids, planned_shared = vgpu.plan_vgpu_allocations(
                db, gpus, raw_reqs, exclude_instance_id=instance.id
            )
            new_sig = sorted((str(a["profile_id"]), int(a["memory_gb"])) for a in planned_allocs)
            if new_sig != old_sig or not orig_allocs:
                new_gpu_allocations = planned_allocs
                new_gpu_ids = planned_ids
                new_gpu_shared = planned_shared
                hardware_changed = True
                changed.append("GPU")
        else:
            if orig_allocs or (instance.gpu_ids or []):
                new_gpu_allocations = []
                new_gpu_ids = []
                new_gpu_shared = False
                hardware_changed = True
                changed.append("GPU")
    else:
        if payload.gpu_ids is not None:
            new_gpu_ids = sorted(set(payload.gpu_ids))
            if new_gpu_ids != sorted(instance.gpu_ids or []):
                if new_gpu_ids:
                    gpus = collect_gpus()
                    max_index = max((gpu["index"] for gpu in gpus), default=-1)
                    if any(g < 0 or g > max_index for g in new_gpu_ids):
                        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="GPU 编号超出物理卡范围")
                new_gpu_allocations = []
                hardware_changed = True
                changed.append("GPU")
        new_gpu_shared = bool(payload.gpu_shared) if payload.gpu_shared is not None else bool(instance.gpu_shared)
        if not new_gpu_ids:
            new_gpu_shared = False
        if new_gpu_shared != bool(instance.gpu_shared):
            hardware_changed = True
            changed.append("共享模式")

    new_cpu = int(payload.cpu_limit) if payload.cpu_limit is not None else int(instance.cpu_limit or 0)
    if payload.cpu_limit is not None and new_cpu != int(instance.cpu_limit or 0):
        hardware_changed = True
        changed.append("CPU 限制")

    new_mem = int(payload.memory_limit_gb) if payload.memory_limit_gb is not None else int(instance.memory_limit_gb or 0)
    if payload.memory_limit_gb is not None and new_mem != int(instance.memory_limit_gb or 0):
        hardware_changed = True
        changed.append("内存限制")

    new_shm = int(payload.shm_size_gb) if payload.shm_size_gb is not None else int(instance.shm_size_gb or 0)
    if payload.shm_size_gb is not None and new_shm != int(instance.shm_size_gb or 0):
        hardware_changed = True
        changed.append("共享内存")

    new_devices = (
        [d.strip() for d in payload.devices if d.strip().startswith("/dev/")]
        if payload.devices is not None
        else list(instance.devices or [])
    )
    if payload.devices is not None and new_devices != (instance.devices or []):
        hardware_changed = True
        changed.append("外设透传")

    new_mounts = (
        _normalize_mounts(owner.username, payload.mounts)
        if payload.mounts is not None
        else list(instance.mounts or [])
    )
    if payload.mounts is not None and new_mounts != (instance.mounts or []):
        hardware_changed = True
        changed.append("文件挂载")

    new_desktop = bool(payload.desktop_enabled) if payload.desktop_enabled is not None else bool(instance.desktop_enabled)
    new_image = payload.image.strip() if payload.image is not None else instance.image
    if new_desktop and (payload.image is not None or payload.desktop_enabled is not None):
        new_image = config.desktop_image_for(new_image)

    if new_desktop != bool(instance.desktop_enabled):
        hardware_changed = True
        changed.append("远程桌面")

    if new_image != instance.image:
        _check_image_access(db, new_image, current_user)
        hardware_changed = True
        changed.append("镜像")

    if payload.name is not None and payload.name != instance.name:
        duplicate = (
            db.query(Instance)
            .filter(
                Instance.owner_id == instance.owner_id,
                Instance.name == payload.name,
                Instance.id != instance.id,
                Instance.status != "error",
            )
            .first()
        )
        if duplicate is not None:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="同名实例已存在")
        changed.append("名称")

    note_changed = payload.note is not None and payload.note != (instance.note or "")

    old_ssh_user = instance.ssh_user or "root"
    new_ssh_user = old_ssh_user
    if payload.ssh_user is not None and payload.ssh_user != old_ssh_user:
        new_ssh_user = payload.ssh_user
        changed.append("SSH 用户")

    if payload.ssh_password is not None and not payload.ssh_password:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="SSH 密码不能为空")
    new_password = payload.ssh_password if payload.ssh_password is not None else instance.ssh_password
    password_changed = new_password != instance.ssh_password
    if password_changed:
        changed.append("SSH 密码")

    if not changed and not note_changed:
        return instance_out(instance, owner, admin=(current_user.role == "admin"))

    if hardware_changed and instance.status != "stopped":
        if not payload.apply_restart:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="修改硬件、挂载或镜像配置需要重启实例生效",
            )
        _check_user_gpu_quota(db, owner, new_gpu_ids, exclude_instance_id=instance.id)
        if not using_vgpu_update:
            conflict = _check_gpu_conflict(db, new_gpu_ids, new_gpu_shared, exclude_instance_id=instance.id)
            if conflict:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"GPU {', '.join(str(g) for g in sorted(conflict))} 已被占用",
                )

    instance.name = payload.name if payload.name is not None else instance.name
    if payload.note is not None:
        instance.note = payload.note
    instance.ssh_user = new_ssh_user
    instance.ssh_password = new_password
    instance.gpu_ids = new_gpu_ids
    instance.gpu_allocations = new_gpu_allocations
    instance.gpu_shared = new_gpu_shared
    instance.cpu_limit = new_cpu
    instance.memory_limit_gb = new_mem
    instance.shm_size_gb = new_shm
    instance.devices = new_devices
    instance.mounts = new_mounts
    if hardware_changed and not instance.needs_recreate:
        instance.recreate_from_image = instance.image
    instance.image = new_image
    instance.desktop_enabled = new_desktop
    instance.desktop_port = config.INSTANCE_DESKTOP_PORT if new_desktop else 0

    if hardware_changed:
        instance.needs_recreate = True
        if was_running and payload.apply_restart:
            with _provisioning_lock:
                if instance.id in _provisioning:
                    raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例正在处理中")
                _provisioning.add(instance.id)
            instance.status = "initializing"
            instance.error = ""
            instance.oom_killed = False
            instance.exit_reason = ""
            instance.idle_since = None
            instance.progress = 5
            instance.progress_stage = "按新配置重建容器"
            db.commit()
            threading.Thread(
                target=_provision_instance,
                args=(instance.id,),
                daemon=True,
                name=f"recreate-{instance.id}",
            ).start()
            log_action(db, current_user, "编辑并重启实例", instance.name, "、".join(changed))
            db.refresh(instance)
            return instance_out(instance, owner, admin=(current_user.role == "admin"))
    else:
        login_changed = new_ssh_user != old_ssh_user or password_changed
        if login_changed:
            container = docker_client.find_container(instance)
            if container is not None and container.status == "running":
                if not docker_client.apply_container_login(
                    container, new_ssh_user, new_password, old_username=old_ssh_user
                ):
                    raise HTTPException(
                        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                        detail="SSH 登录信息修改失败",
                    )

    db.commit()
    log_action(db, current_user, "编辑实例", instance.name, "、".join(changed) or "备注")
    db.refresh(instance)
    return instance_out(instance, owner, admin=(current_user.role == "admin"))


@router.get("/{instance_id}/shell/complete")
def shell_complete(
    instance_id: int,
    q: str = Query(default=""),
    kind: str = Query(default="cmd", pattern="^(cmd|file|dir)$"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """用容器内 bash 的 compgen 提供真实命令 / 文件 / 目录补全。"""
    instance, _ = _get_owned(instance_id, current_user, db)
    container = docker_client.find_container(instance)
    if container is None or container.status != "running":
        return {"suggestions": []}

    cache_key = (instance_id, kind, q)
    cached = _completion_cache.get(cache_key)
    if cached and time.monotonic() - cached[0] < 60:
        return {"suggestions": cached[1]}

    if kind == "cmd":
        script = 'compgen -c -- "$1" 2>/dev/null | sort -u | head -120'
    elif kind == "dir":
        script = 'cd /; compgen -d -- "$1" 2>/dev/null | head -120'
    else:
        script = 'cd /; compgen -f -- "$1" 2>/dev/null | head -120'
    try:
        result = container.exec_run(["/bin/bash", "-c", script, "706", q])
        text = result.output.decode("utf-8", errors="replace")
        items = [line.strip() for line in text.splitlines() if line.strip()][:120]
    except Exception:
        items = []
    _completion_cache[cache_key] = (time.monotonic(), items)
    return {"suggestions": items}


def _queue_resume(instance: Instance, action: str, current_user: User, owner: User, db: Session) -> Dict[str, Any]:
    with _provisioning_lock:
        if instance.id in _provisioning:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例正在处理中")
        _provisioning.add(instance.id)
    instance.status = "initializing"
    instance.error = ""
    instance.progress = 8
    instance.progress_stage = "启动容器" if action == "start" else "重启容器"
    db.commit()
    try:
        threading.Thread(
            target=_resume_instance,
            args=(instance.id, action),
            daemon=True,
            name=f"{action}-{instance.id}",
        ).start()
    except Exception as exc:
        with _provisioning_lock:
            _provisioning.discard(instance.id)
        instance.status = "error"
        instance.error = f"无法启动任务：{exc}"
        instance.progress_stage = "失败"
        db.commit()
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=instance.error)
    log_action(db, current_user, "启动实例" if action == "start" else "重启实例", instance.name, "")
    db.refresh(instance)
    return instance_out(instance, owner, admin=(current_user.role == "admin"))


@router.post("/{instance_id}/start")
def start_instance(
    instance_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, owner = _get_owned(instance_id, current_user, db)
    if instance.status == "running" and not instance.needs_recreate:
        return instance_out(instance, owner, admin=(current_user.role == "admin"))
    if instance.status == "initializing":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例正在初始化")
    _check_user_gpu_quota(db, owner, list(instance.gpu_ids or []), exclude_instance_id=instance.id)
    allocs = instance.gpu_allocations if isinstance(instance.gpu_allocations, list) else []
    if allocs:
        gpus = collect_gpus()
        err_msg = vgpu.check_existing_allocations_fit(db, gpus, allocs, exclude_instance_id=instance.id)
        if err_msg:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=err_msg)
    else:
        conflict = _check_gpu_conflict(
            db, list(instance.gpu_ids or []), bool(instance.gpu_shared), exclude_instance_id=instance.id
        )
        if conflict:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"GPU {', '.join(str(g) for g in sorted(conflict))} 已被占用，可在编辑中停机换卡后再启动",
            )
    now = datetime.utcnow()
    if instance.status == "expired" or (instance.expires_at is not None and instance.expires_at <= now):
        instance.expires_at = now + timedelta(days=config.INSTANCE_DEFAULT_DURATION_DAYS)
        instance.retain_until = None
    container = docker_client.find_container(instance)
    if container is None and instance.container_id:
        raise HTTPException(status_code=409, detail="原容器不可用，已暂停启动以保留实例数据")
    if instance.needs_recreate or container is None:
        with _provisioning_lock:
            if instance.id in _provisioning:
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例正在处理中")
            _provisioning.add(instance.id)
        instance.status = "initializing"
        instance.error = ""
        instance.oom_killed = False
        instance.exit_reason = ""
        instance.idle_since = None
        instance.progress = 5
        instance.progress_stage = "按新配置重建容器"
        db.commit()
        threading.Thread(
            target=_provision_instance,
            args=(instance.id,),
            daemon=True,
            name=f"recreate-{instance.id}",
        ).start()
        log_action(db, current_user, "换卡启动实例", instance.name, f"GPU {instance.gpu_ids}")
        db.refresh(instance)
        return instance_out(instance, owner, admin=(current_user.role == "admin"))
    instance.oom_killed = False
    instance.exit_reason = ""
    instance.idle_since = None
    db.commit()
    return _queue_resume(instance, "start", current_user, owner, db)


@router.post("/{instance_id}/renew")
def renew_instance(
    instance_id: int,
    payload: schemas.RenewInstanceRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, owner = _get_owned(instance_id, current_user, db)
    if instance.status == "initializing":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例正在初始化")
    days = int(payload.days)
    if days < 1 or days > config.INSTANCE_MAX_DURATION_DAYS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"续期天数需在 1 ～ {config.INSTANCE_MAX_DURATION_DAYS} 天（最长 10 年）之间",
        )
    now = datetime.utcnow()
    base = (
        instance.expires_at
        if instance.status != "expired" and instance.expires_at is not None and instance.expires_at > now
        else now
    )
    new_expires = base + timedelta(days=days)
    max_expires = now + timedelta(days=config.INSTANCE_MAX_DURATION_DAYS)
    if new_expires > max_expires:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"续期后总剩余时长不能超过 10 年（{config.INSTANCE_MAX_DURATION_DAYS} 天）",
        )
    was_expired = instance.status == "expired"
    instance.expires_at = new_expires
    instance.retain_until = None
    if was_expired:
        instance.status = "stopped"
        instance.exit_reason = ""
    db.commit()
    log_action(
        db,
        current_user,
        "复原续期实例" if was_expired else "续期实例",
        instance.name,
        f"+{days} 天，到期 {new_expires.strftime('%Y-%m-%d %H:%M')} UTC",
    )
    if payload.start_after and instance.status != "running":
        return start_instance(instance_id, current_user, db)
    db.refresh(instance)
    return instance_out(instance, owner, admin=(current_user.role == "admin"))


@router.post("/{instance_id}/transfer")
def transfer_instance(
    instance_id: int,
    payload: schemas.TransferInstanceRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, owner = _get_owned(instance_id, current_user, db, allow_collaborator=False)
    if instance.status == "initializing":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例正在初始化")
    target = db.get(User, payload.target_user_id)
    if target is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="目标用户不存在")
    if not target.is_active:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="目标用户已被禁用")
    if target.id == instance.owner_id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="该实例已属于此用户")
    dup = (
        db.query(Instance)
        .filter(
            Instance.owner_id == target.id,
            Instance.name == instance.name,
            Instance.status != "error",
            Instance.id != instance.id,
        )
        .first()
    )
    if dup is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="目标成员名下已存在同名实例，请先重命名后再转移",
        )
    if current_user.role != "admin":
        max_instances = target.max_instances if target.max_instances is not None else 0
        if max_instances > 0:
            target_count = (
                db.query(Instance)
                .filter(Instance.owner_id == target.id, Instance.status != "error")
                .count()
            )
            if target_count >= max_instances:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail=f"目标成员已达实例上限（{max_instances} 个）",
                )
        if instance.status in ("running", "initializing") and instance.gpu_ids:
            _check_user_gpu_quota(db, target, list(instance.gpu_ids), exclude_instance_id=instance.id)
    old_username = owner.username if owner else str(instance.owner_id)
    db.query(InstanceCollaborator).filter(
        InstanceCollaborator.instance_id == instance.id,
        InstanceCollaborator.user_id == target.id,
    ).delete()
    instance.owner_id = target.id
    db.commit()
    db.refresh(instance)
    log_action(db, current_user, "转移实例", instance.name, f"{old_username} -> {target.username}")
    return _serialize_instance(db, instance, target, current_user)


@router.post("/{instance_id}/collaborators")
def add_collaborator(
    instance_id: int,
    payload: schemas.AddCollaboratorRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, owner = _get_owned(instance_id, current_user, db, allow_collaborator=False)
    target = db.get(User, payload.user_id)
    if target is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="目标用户不存在")
    if not target.is_active:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="目标用户已被禁用")
    if target.id == instance.owner_id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="该成员已是实例创建者")
    existing = (
        db.query(InstanceCollaborator)
        .filter(
            InstanceCollaborator.instance_id == instance.id,
            InstanceCollaborator.user_id == target.id,
        )
        .first()
    )
    if existing is not None:
        if existing.status == "approved":
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="该成员已是共创成员")
        existing.status = "approved"
        existing.invited_by = current_user.id
    else:
        db.add(
            InstanceCollaborator(
                instance_id=instance.id,
                user_id=target.id,
                status="approved",
                invited_by=current_user.id,
            )
        )
    db.commit()
    log_action(db, current_user, "添加共创成员", instance.name, target.username)
    return _serialize_instance(db, instance, owner, current_user)


@router.post("/{instance_id}/collaborators/request")
def request_collaboration(
    instance_id: int,
    payload: schemas.RequestCollaborationRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    row = (
        db.query(Instance, User)
        .join(User, Instance.owner_id == User.id)
        .filter(Instance.id == instance_id)
        .first()
    )
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="实例不存在")
    instance, owner = row
    if instance.owner_id == current_user.id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="你已是该实例创建者")
    existing = (
        db.query(InstanceCollaborator)
        .filter(
            InstanceCollaborator.instance_id == instance.id,
            InstanceCollaborator.user_id == current_user.id,
        )
        .first()
    )
    if existing is not None:
        if existing.status == "approved":
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="你已是该实例共创成员")
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="已提交合作申请，等待创建者审批")
    note = (payload.note or "").strip()
    db.add(
        InstanceCollaborator(
            instance_id=instance.id,
            user_id=current_user.id,
            status="pending",
            note=note,
        )
    )
    db.commit()
    log_action(db, current_user, "申请实例合作", instance.name, note)
    return _serialize_instance(db, instance, owner, current_user)


@router.post("/{instance_id}/collaborators/{target_user_id}/approve")
def approve_collaborator(
    instance_id: int,
    target_user_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, owner = _get_owned(instance_id, current_user, db, allow_collaborator=False)
    record = (
        db.query(InstanceCollaborator)
        .filter(
            InstanceCollaborator.instance_id == instance.id,
            InstanceCollaborator.user_id == target_user_id,
        )
        .first()
    )
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="未找到该合作申请")
    record.status = "approved"
    record.invited_by = current_user.id
    db.commit()
    target = db.get(User, target_user_id)
    log_action(db, current_user, "同意实例合作", instance.name, target.username if target else str(target_user_id))
    return _serialize_instance(db, instance, owner, current_user)


@router.delete("/{instance_id}/collaborators/request")
def cancel_collaboration_request(
    instance_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    row = db.query(Instance, User).join(User, Instance.owner_id == User.id).filter(Instance.id == instance_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="实例不存在")
    instance, owner = row
    removed = db.query(InstanceCollaborator).filter_by(
        instance_id=instance_id, user_id=current_user.id, status="pending",
    ).delete(synchronize_session=False)
    if not removed:
        raise HTTPException(status_code=409, detail="申请已处理或撤回")
    db.commit()
    log_action(db, current_user, "取消合作申请", instance.name, "")
    return _serialize_instance(db, instance, owner, current_user)


@router.delete("/{instance_id}/collaborators/{target_user_id}")
def remove_collaborator(
    instance_id: int,
    target_user_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    row = (
        db.query(Instance, User)
        .join(User, Instance.owner_id == User.id)
        .filter(Instance.id == instance_id)
        .first()
    )
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="实例不存在")
    instance, owner = row
    is_admin_or_owner = current_user.role == "admin" or instance.owner_id == current_user.id
    if not is_admin_or_owner and target_user_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="仅创建者或管理员可移除其他成员")
    record = (
        db.query(InstanceCollaborator)
        .filter(
            InstanceCollaborator.instance_id == instance.id,
            InstanceCollaborator.user_id == target_user_id,
        )
        .first()
    )
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="未找到共创或申请记录")
    was_pending = record.status == "pending"
    db.delete(record)
    db.commit()
    target = db.get(User, target_user_id)
    target_name = target.username if target else str(target_user_id)
    if target_user_id == current_user.id:
        action_name = "取消合作申请" if was_pending else "退出实例共创"
    else:
        action_name = "拒绝合作申请" if was_pending else "移除共创成员"
    log_action(db, current_user, action_name, instance.name, target_name)
    return _serialize_instance(db, instance, owner, current_user)


@router.post("/{instance_id}/stop")
def stop_instance(
    instance_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, owner = _get_owned(instance_id, current_user, db)
    if instance.status == "initializing":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例正在初始化")
    if instance.status != "stopped":
        try:
            docker_client.stop_container(instance)
        except Exception as exc:
            raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"停止失败：{exc}")
    instance.status = "stopped"
    instance.progress = 0
    instance.progress_stage = ""
    db.commit()
    log_action(db, current_user, "停止实例", instance.name, "")
    return instance_out(instance, owner, admin=(current_user.role == "admin"))


@router.post("/{instance_id}/restart")
def restart_instance(
    instance_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, owner = _get_owned(instance_id, current_user, db)
    if instance.status == "initializing":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例正在初始化")
    if instance.needs_recreate:
        return start_instance(instance_id=instance_id, current_user=current_user, db=db)
    if docker_client.find_container(instance) is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="容器不存在")
    return _queue_resume(instance, "restart", current_user, owner, db)


@router.delete("/{instance_id}")
def destroy_instance(
    instance_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, owner = _get_owned(instance_id, current_user, db, allow_collaborator=False)
    with _provisioning_lock:
        if instance.id in _provisioning:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例正在处理中")
    host_dir = (instance.host_dir or "").strip()
    name = instance.name
    ip_address = (instance.ip_address or "").strip()
    try:
        docker_client.remove_container(instance)
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"销毁容器失败：{exc}")
    if ip_address:
        network_shim.del_route(ip_address)
    if host_dir:
        try:
            root = config.GPU_USER_DIR.resolve()
            target = Path(host_dir).resolve()
            if target != root and root in target.parents:
                shutil.rmtree(target, ignore_errors=True)
        except OSError:
            pass
    db.query(InstanceCollaborator).filter(InstanceCollaborator.instance_id == instance.id).delete()
    db.delete(instance)
    db.commit()
    log_action(db, current_user, "销毁实例", name, "已清理容器及实例数据")
    return {"ok": True}


def _running_linux_container(instance_id: int, current_user: User, db: Session):
    instance, _owner = _get_owned(instance_id, current_user, db)
    if config.is_windows_image(instance.image):
        raise HTTPException(status_code=400, detail="请通过 Windows 桌面运行命令")
    if instance.status != "running":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"实例当前状态为「{instance.status}」，请先启动实例后再执行命令",
        )
    container = docker_client.find_container(instance)
    if container is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例容器不存在或未运行")
    try:
        container.reload()
        if (container.status or "").lower() != "running":
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例容器当前未运行")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"检查容器状态失败：{exc}")
    return instance, container


def _run_instance_command(instance: Instance, container, exec_argv: List[str], workdir: str) -> Dict[str, Any]:
    try:
        res = container.exec_run(
            exec_argv,
            workdir=workdir,
            user=instance.ssh_user or "root",
            demux=True,
        )
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"执行命令失败：{exc}")

    exit_code = int(res.exit_code if res.exit_code is not None else -1)
    raw_out, raw_err = res.output if isinstance(res.output, tuple) else (res.output, b"")
    max_bytes = 65536
    stdout_bytes = raw_out or b""
    stderr_bytes = raw_err or b""
    truncated = len(stdout_bytes) > max_bytes or len(stderr_bytes) > max_bytes
    stdout = stdout_bytes[:max_bytes].decode("utf-8", errors="replace")
    stderr = stderr_bytes[:max_bytes].decode("utf-8", errors="replace")

    return {
        "exit_code": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "timed_out": exit_code == 124,
        "truncated": truncated,
        "workdir": workdir,
    }


@router.get("/{instance_id}/services")
def get_instance_services(
    instance_id: int,
    name: str | None = Query(default=None, pattern=schemas.INSTANCE_SERVICE_NAME_PATTERN),
    logs: bool = Query(default=False),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    if logs and name is None:
        raise HTTPException(status_code=400, detail="查看日志时需要指定服务名")
    instance, container = _running_linux_container(instance_id, current_user, db)
    args = ["timeout", "-k", "2", "15", "/usr/local/bin/706-service", "logs" if logs else "status"]
    if name is not None:
        args.append(name)
    return _run_instance_command(instance, container, args, "/")


@router.post("/{instance_id}/services")
def manage_instance_service(
    instance_id: int,
    payload: schemas.InstanceServiceRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, container = _running_linux_container(instance_id, current_user, db)
    args = ["timeout", "-k", "2", "15", "/usr/local/bin/706-service", payload.action, payload.name]
    workdir = "/"
    if payload.action == "enable":
        args.extend(["--", *payload.command])
        workdir = payload.workdir
    result = _run_instance_command(instance, container, args, workdir)
    if result["exit_code"] == 0:
        log_action(db, current_user, "管理实例服务", instance.name, f"{payload.action} {payload.name}")
    return result


@router.post("/{instance_id}/exec")
def exec_in_instance(
    instance_id: int,
    payload: schemas.ExecInstanceRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """以实例 SSH 用户身份执行 Bash 命令。"""
    instance, container = _running_linux_container(instance_id, current_user, db)
    workdir = (payload.workdir or "/data").strip() or "/data"
    cmd = payload.command
    args = [
        "sh",
        "-c",
        'if command -v timeout >/dev/null 2>&1; then exec timeout -k 5 "$1" bash -lc "$2"; else exec bash -lc "$2"; fi',
        "_",
        str(payload.timeout),
        cmd,
    ]
    result = _run_instance_command(instance, container, args, workdir)
    log_action(db, current_user, "执行实例命令", instance.name, cmd.replace("\n", " ")[:180])
    return result


@router.get("/{instance_id}/loss")
def get_instance_loss(
    instance_id: int,
    source: str = Query(default=""),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    row = (
        db.query(Instance, User)
        .join(User, Instance.owner_id == User.id)
        .filter(Instance.id == instance_id)
        .first()
    )
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="实例不存在")
    instance, owner = row
    return training_metrics.read_instance_loss(instance, owner, requested_source=source.strip())


@router.post("/{instance_id}/loss")
def push_instance_loss(
    instance_id: int,
    payload: schemas.PushLossRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, _owner = _get_owned(instance_id, current_user, db)
    if payload.train_loss is None and payload.val_loss is None and not payload.reset:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="至少提供 train_loss 或 val_loss")
    training_metrics.append_loss_point(
        instance,
        step=payload.step,
        epoch=payload.epoch,
        train_loss=payload.train_loss,
        val_loss=payload.val_loss,
        reset=payload.reset,
    )
    return {"ok": True}


@router.delete("/{instance_id}/loss")
def clear_instance_loss(
    instance_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance, _owner = _get_owned(instance_id, current_user, db)
    removed = training_metrics.clear_api_loss(instance)
    return {"ok": True, "removed": removed}
