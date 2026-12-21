from __future__ import annotations

import logging
import re
import threading
import time
from typing import Any, Dict, List, Set

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from .. import config, docker_client, schemas
from ..auth import get_current_user
from ..database import SessionLocal, get_db
from ..models import ImageResource, Instance, InstanceCollaborator, User
from ..serializers import image_out
from ..utils import log_action

router = APIRouter(prefix="/api/images", tags=["images"])
log = logging.getLogger("workshop706.images")

_busy_lock = threading.Lock()
_busy_images: Set[int] = set()
_progress_map: Dict[int, tuple[int, str]] = {}


def _set_progress(image_id: int, pct: int, stage: str) -> None:
    with _busy_lock:
        _progress_map[image_id] = (max(0, min(100, int(pct))), str(stage or ""))


def _get_progress(image_id: int) -> tuple[int, str]:
    with _busy_lock:
        return _progress_map.get(image_id, (0, ""))


def reset_stale_images(db: Session) -> int:
    """启动时复位因服务重启中断而残留的 pulling / building 状态。"""
    stale = (
        db.query(ImageResource)
        .filter(ImageResource.status.in_(("pulling", "building")))
        .all()
    )
    if not stale:
        return 0
    for img in stale:
        if img.status == "building":
            img.status = "error"
            img.error = "服务重启中断，请重新打包"
        else:
            img.status = "ready"
            img.error = ""
    db.commit()
    return len(stale)


def _normalize_visibility(value: str | None, default: str = "private") -> str:
    raw = (value or default).strip().lower()
    if raw not in ("public", "private"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="可见性只能为 public 或 private")
    return raw


def _normalize_icon(icon_key: str | None, image_ref: str) -> str:
    raw = (icon_key or "").strip().lower()
    if raw and raw in config.VALID_ICON_KEYS:
        return raw
    return config.infer_image_icon(image_ref)


def _can_manage(img: ImageResource, user: User) -> bool:
    if user.role == "admin":
        return True
    return img.owner_id is not None and img.owner_id == user.id


def _slugify(text: str, fallback: str = "img") -> str:
    cleaned = re.sub(r"[^a-z0-9._-]+", "-", (text or "").strip().lower()).strip("-._")
    return cleaned[:48] or fallback


def _pull_image_worker(image_id: int, actor_id: int) -> None:
    db = SessionLocal()
    try:
        img = db.get(ImageResource, image_id)
        if img is None:
            return
        try:
            _set_progress(image_id, 0, "准备拉取")
            docker_client.ensure_image(
                img.image_ref,
                progress=lambda pct, stage: _set_progress(image_id, pct, stage),
            )
            _set_progress(image_id, 99, "校验本地镜像")
            local_map = docker_client.list_local_images_map()
            exists, size = docker_client.match_local_image_size(img.image_ref, local_map)
            db.expire_all()
            current = db.get(ImageResource, image_id)
            if current is None:
                return
            current.status = "ready"
            current.error = ""
            if exists and size:
                current.size_bytes = size
            db.commit()
            actor = db.get(User, actor_id)
            if actor is not None:
                log_action(db, actor, "拉取镜像", current.name, current.image_ref)
        except Exception as exc:  # noqa: BLE001
            db.rollback()
            current = db.get(ImageResource, image_id)
            if current is not None:
                current.status = "error"
                current.error = str(exc)[:500]
                db.commit()
            log.warning("拉取镜像 #%s 失败：%s", image_id, exc)
    finally:
        db.close()
        with _busy_lock:
            _busy_images.discard(image_id)
            _progress_map.pop(image_id, None)


def _commit_instance_worker(
    image_id: int,
    instance_id: int,
    repository: str,
    tag: str,
    message: str,
    actor_id: int,
) -> None:
    db = SessionLocal()
    try:
        instance = db.get(Instance, instance_id)
        if instance is None:
            raise RuntimeError("来源实例不存在")
        container = docker_client.find_container(instance)
        if container is None:
            raise RuntimeError("来源实例容器不存在，无法打包")
        size = docker_client.commit_container(container, repository=repository, tag=tag, message=message)
        db.expire_all()
        current = db.get(ImageResource, image_id)
        if current is None:
            return
        current.status = "ready"
        current.error = ""
        current.size_bytes = size
        db.commit()
        actor = db.get(User, actor_id)
        if actor is not None:
            vis_label = "公开" if current.visibility == "public" else "私有"
            log_action(
                db,
                actor,
                "打包实例镜像",
                current.name,
                f"来源实例 {instance.name} · {current.image_ref} · {vis_label}",
            )
    except Exception as exc:  # noqa: BLE001
        db.rollback()
        current = db.get(ImageResource, image_id)
        if current is not None:
            current.status = "error"
            current.error = f"打包失败：{exc}"[:500]
            db.commit()
        log.warning("实例 #%s 打包镜像 #%s 失败：%s", instance_id, image_id, exc)
    finally:
        db.close()
        with _busy_lock:
            _busy_images.discard(image_id)


@router.get("")
def list_images(
    scope: str = Query(default="all"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> List[Dict[str, Any]]:
    query = db.query(ImageResource, User).outerjoin(User, ImageResource.owner_id == User.id)
    if current_user.role != "admin":
        query = query.filter(
            (ImageResource.visibility == "public") | (ImageResource.owner_id == current_user.id)
        )
    if scope == "public":
        query = query.filter(ImageResource.visibility == "public")
    elif scope == "private":
        query = query.filter(ImageResource.visibility == "private")
        if current_user.role != "admin":
            query = query.filter(ImageResource.owner_id == current_user.id)
    elif scope == "mine":
        query = query.filter(ImageResource.owner_id == current_user.id)

    rows = [(img, owner) for img, owner in query.all() if not config.is_windows_image(img.image_ref)]
    local_map = docker_client.list_local_images_map()

    # 排序：预设镜像按 id 升序排在前面，用户/打包镜像按创建时间倒序排在后面
    def sort_key(item: tuple[ImageResource, User | None]):
        img = item[0]
        is_preset = 0 if img.source == "preset" else 1
        return (is_preset, img.id if is_preset == 0 else -img.id)

    rows.sort(key=sort_key)
    result: List[Dict[str, Any]] = []
    for img, owner in rows:
        exists, size = docker_client.match_local_image_size(img.image_ref, local_map)
        pct, stage = _get_progress(img.id)
        result.append(
            image_out(
                img,
                owner=owner,
                local_exists=exists,
                local_size=size if exists else None,
                progress=pct,
                progress_stage=stage,
            )
        )
    return result


@router.post("", status_code=status.HTTP_201_CREATED)
def create_image(
    payload: schemas.CreateImageRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    image_ref = payload.image_ref.strip()
    if not image_ref:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="请填写镜像地址")
    if config.is_windows_image(image_ref):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Windows 镜像已下架")
    if db.query(ImageResource).filter(ImageResource.image_ref == image_ref).first() is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="该镜像地址已存在于镜像库中")

    visibility = _normalize_visibility(payload.visibility, default="private")
    icon_key = _normalize_icon(payload.icon_key, image_ref)
    local_map = docker_client.list_local_images_map()
    exists, size = docker_client.match_local_image_size(image_ref, local_map)

    should_pull = bool(payload.pull_now and not exists)
    img = ImageResource(
        name=payload.name.strip(),
        image_ref=image_ref,
        icon_key=icon_key,
        description=payload.description.strip(),
        desktop_image="",
        visibility=visibility,
        source="custom",
        owner_id=current_user.id,
        status="pulling" if should_pull else "ready",
        error="",
        size_bytes=size if exists else 0,
    )
    db.add(img)
    db.commit()
    db.refresh(img)

    log_action(
        db,
        current_user,
        "登记镜像",
        img.name,
        f"{img.image_ref} · {'公开' if visibility == 'public' else '私有'}",
    )

    if should_pull:
        with _busy_lock:
            _busy_images.add(img.id)
        threading.Thread(
            target=_pull_image_worker,
            args=(img.id, current_user.id),
            daemon=True,
            name=f"pull-img-{img.id}",
        ).start()

    return image_out(img, owner=current_user, local_exists=exists, local_size=size if exists else None)


@router.post("/commit/{instance_id}", status_code=status.HTTP_201_CREATED)
def commit_instance_to_image(
    instance_id: int,
    payload: schemas.CommitInstanceRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """将实例容器打包发布为平台镜像（默认私有，公开后所有人可见）。"""
    instance = db.get(Instance, instance_id)
    if instance is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="实例不存在")
    if current_user.role != "admin" and instance.owner_id != current_user.id:
        collab = (
            db.query(InstanceCollaborator)
            .filter(
                InstanceCollaborator.instance_id == instance.id,
                InstanceCollaborator.user_id == current_user.id,
                InstanceCollaborator.status == "approved",
            )
            .first()
        )
        if collab is None:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权打包该实例")
    if config.is_windows_image(instance.image):
        raise HTTPException(status_code=400, detail="Windows 系统盘独立保存，不能从运行容器打包为镜像")
    if instance.status in ("initializing", "error"):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例当前状态不可打包")
    container = docker_client.find_container(instance)
    if container is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="未找到实例对应的容器")

    visibility = _normalize_visibility(payload.visibility, default="private")
    owner = db.get(User, instance.owner_id) or current_user

    repo_slug = _slugify(owner.username, "user")
    repository = f"workshop706/{repo_slug}"
    tag_base = _slugify(payload.tag or payload.name or instance.name, "snap")
    tag = f"{tag_base}-{time.strftime('%m%d%H%M')}"
    image_ref = f"{repository}:{tag}"
    if db.query(ImageResource).filter(ImageResource.image_ref == image_ref).first() is not None:
        tag = f"{tag_base}-{int(time.time())}"
        image_ref = f"{repository}:{tag}"

    icon_key = _normalize_icon(payload.icon_key, instance.image)
    img = ImageResource(
        name=payload.name.strip(),
        image_ref=image_ref,
        icon_key=icon_key,
        description=payload.description.strip(),
        desktop_image="",
        visibility=visibility,
        source="committed",
        owner_id=current_user.id,
        source_instance_name=instance.name,
        status="building",
        error="",
        size_bytes=0,
    )
    db.add(img)
    db.commit()
    db.refresh(img)

    with _busy_lock:
        _busy_images.add(img.id)
    message = f"Committed from 706 instance {instance.name} by {current_user.username}"
    threading.Thread(
        target=_commit_instance_worker,
        args=(img.id, instance.id, repository, tag, message, current_user.id),
        daemon=True,
        name=f"commit-img-{img.id}",
    ).start()

    return image_out(img, owner=current_user, local_exists=False)


@router.post("/{image_id}/pull")
def pull_image(
    image_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    img = db.get(ImageResource, image_id)
    if img is None or config.is_windows_image(img.image_ref):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="镜像不存在")
    if img.visibility != "public" and not _can_manage(img, current_user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权操作该镜像")
    if img.source == "committed":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="实例打包镜像为本地镜像，无需从远端拉取")
    with _busy_lock:
        if img.id in _busy_images:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="镜像正在处理中")
        _busy_images.add(img.id)

    img.status = "pulling"
    img.error = ""
    db.commit()
    _set_progress(img.id, 0, "准备拉取")

    threading.Thread(
        target=_pull_image_worker,
        args=(img.id, current_user.id),
        daemon=True,
        name=f"pull-img-{img.id}",
    ).start()

    owner = db.get(User, img.owner_id) if img.owner_id else None
    return image_out(img, owner=owner, local_exists=False, progress=0, progress_stage="准备拉取")


@router.patch("/{image_id}")
def update_image(
    image_id: int,
    payload: schemas.UpdateImageRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    img = db.get(ImageResource, image_id)
    if img is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="镜像不存在")
    if not _can_manage(img, current_user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="只能修改自己创建的镜像")

    changes: List[str] = []
    if payload.name is not None and payload.name.strip() != img.name:
        img.name = payload.name.strip()
        changes.append("名称")
    if payload.description is not None and payload.description.strip() != (img.description or ""):
        img.description = payload.description.strip()
        changes.append("说明")
    if payload.icon_key is not None:
        next_icon = _normalize_icon(payload.icon_key, img.image_ref)
        if next_icon != img.icon_key:
            img.icon_key = next_icon
            changes.append("图标")
    if payload.visibility is not None:
        next_vis = _normalize_visibility(payload.visibility)
        if next_vis != img.visibility:
            img.visibility = next_vis
            changes.append("公开" if next_vis == "public" else "设为私有")

    db.commit()
    if changes:
        log_action(db, current_user, "更新镜像", img.name, "、".join(changes))

    owner = db.get(User, img.owner_id) if img.owner_id else None
    local_map = docker_client.list_local_images_map()
    exists, size = docker_client.match_local_image_size(img.image_ref, local_map)
    return image_out(img, owner=owner, local_exists=exists, local_size=size if exists else None)


@router.delete("/{image_id}")
def delete_image(
    image_id: int,
    remove_local: bool = Query(default=False),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    img = db.get(ImageResource, image_id)
    if img is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="镜像不存在")
    if not _can_manage(img, current_user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="只能删除自己创建的镜像")
    with _busy_lock:
        if img.id in _busy_images:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="镜像正在处理中，请稍后重试")

    if remove_local:
        in_use = db.query(Instance).filter(Instance.image == img.image_ref).count()
        if in_use > 0:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"仍有 {in_use} 个实例正在使用该镜像，无法删除本地 Docker 镜像",
            )
        try:
            docker_client.remove_local_image(img.image_ref, force=False)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"删除本地 Docker 镜像失败：{exc}",
            )

    name = img.name
    ref = img.image_ref
    db.delete(img)
    db.commit()
    log_action(
        db,
        current_user,
        "删除镜像",
        name,
        f"{ref}{'（已清理本地缓存）' if remove_local else ''}",
    )
    return {"ok": True}
