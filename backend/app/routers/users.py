from __future__ import annotations

from collections import defaultdict

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from .. import docker_client, network_shim, schemas
from ..auth import get_current_user, hash_password, require_admin
from ..database import get_db, get_registration_settings, set_setting
from ..models import ImageResource, Instance, User
from ..serializers import user_out
from ..utils import generate_strong_password, log_action

router = APIRouter(prefix="/api/users", tags=["users"])


@router.get("/settings")
def get_admin_settings(db: Session = Depends(get_db), _admin: User = Depends(require_admin)):
    return get_registration_settings(db)


@router.patch("/settings")
def update_admin_settings(
    payload: schemas.AdminSettingsRequest,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    changes = []
    if payload.allow_registration is not None:
        set_setting(db, "allow_registration", "true" if payload.allow_registration else "false")
        changes.append("开启自助注册" if payload.allow_registration else "关闭自助注册")
    if payload.register_max_instances is not None:
        set_setting(db, "register_max_instances", str(payload.register_max_instances))
        changes.append(f"默认实例上限 {payload.register_max_instances}")
    if payload.register_max_gpus is not None:
        set_setting(db, "register_max_gpus", str(payload.register_max_gpus))
        changes.append(f"默认 GPU 上限 {payload.register_max_gpus}")
    if payload.idle_stop_hours is not None:
        set_setting(db, "idle_stop_hours", str(payload.idle_stop_hours))
        changes.append(
            f"GPU 空闲 {payload.idle_stop_hours} 小时自动停止"
            if payload.idle_stop_hours > 0
            else "关闭 GPU 空闲自动停止"
        )
    if payload.register_code is not None:
        code = payload.register_code.strip()
        set_setting(db, "register_code", code)
        changes.append("设置工坊密码" if code else "清空工坊密码")
    db.commit()
    if changes:
        log_action(db, admin, "更新平台设置", "策略配置", "、".join(changes))
    return get_registration_settings(db)


@router.get("/choices")
def list_user_choices(
    db: Session = Depends(get_db),
    _current_user: User = Depends(get_current_user),
):
    users = db.query(User).filter(User.is_active.is_(True)).order_by(User.id).all()
    return [
        {
            "id": user.id,
            "username": user.username,
            "display_name": user.display_name,
            "role": user.role,
        }
        for user in users
    ]


@router.get("")
def list_users(db: Session = Depends(get_db), _admin: User = Depends(require_admin)):
    users = db.query(User).order_by(User.id).all()
    inst_counts: dict[int, int] = defaultdict(int)
    gpu_counts: dict[int, int] = defaultdict(int)
    for inst in db.query(Instance).filter(Instance.status != "error").all():
        inst_counts[inst.owner_id] += 1
        if inst.status in ("running", "initializing"):
            gpu_counts[inst.owner_id] += len(inst.gpu_ids or [])
    return [
        user_out(user, instance_count=inst_counts[user.id], gpu_count=gpu_counts[user.id])
        for user in users
    ]


@router.post("", status_code=status.HTTP_201_CREATED)
def create_user(
    payload: schemas.CreateUserRequest,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    if db.query(User).filter(User.username == payload.username).first() is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="用户名已存在")
    if payload.role not in ("admin", "user"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="角色只能为 admin 或 user")
    user = User(
        username=payload.username,
        display_name=payload.display_name.strip(),
        password_hash=hash_password(payload.password),
        role=payload.role,
        is_active=True,
        max_instances=payload.max_instances,
        max_gpus=payload.max_gpus,
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    log_action(db, admin, "新建用户", payload.username, f"角色 {payload.role}")
    return user_out(user, instance_count=0, gpu_count=0)


@router.patch("/{user_id}")
def update_user(
    user_id: int,
    payload: schemas.UpdateUserRequest,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="用户不存在")
    if user.id == admin.id:
        if payload.is_active is False:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能禁用当前登录的管理员账号")
        if payload.role is not None and payload.role != "admin":
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能降级当前登录的管理员账号")
    if payload.display_name is not None:
        user.display_name = payload.display_name.strip()
    if payload.is_active is not None:
        user.is_active = payload.is_active
    if payload.role is not None:
        if payload.role not in ("admin", "user"):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="角色只能为 admin 或 user")
        user.role = payload.role
    if payload.max_instances is not None:
        user.max_instances = payload.max_instances
    if payload.max_gpus is not None:
        user.max_gpus = payload.max_gpus
    db.commit()
    log_action(db, admin, "更新用户", user.username, "调整资料、状态或配额")
    inst_count = db.query(Instance).filter(Instance.owner_id == user.id, Instance.status != "error").count()
    gpu_count = sum(
        len(i.gpu_ids or [])
        for i in db.query(Instance).filter(
            Instance.owner_id == user.id, Instance.status.in_(["running", "initializing"])
        ).all()
    )
    return user_out(user, instance_count=inst_count, gpu_count=gpu_count)


@router.delete("/{user_id}")
def delete_user(
    user_id: int,
    force: bool = Query(default=False),
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="用户不存在")
    if user.id == admin.id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能删除当前登录的管理员账号")
    if user.role == "admin":
        remaining_admins = (
            db.query(User)
            .filter(User.role == "admin", User.id != user.id, User.is_active.is_(True))
            .count()
        )
        if remaining_admins == 0:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="至少保留一个可用的管理员账号")

    owned_instances = db.query(Instance).filter(Instance.owner_id == user.id).all()
    if owned_instances and not force:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"该成员名下还有 {len(owned_instances)} 个实例，请勾选同时销毁实例后再删除账号",
        )

    destroyed = 0
    for inst in owned_instances:
        try:
            docker_client.remove_container(inst)
        except Exception:
            pass
        if inst.ip_address:
            network_shim.del_route(inst.ip_address)
        db.delete(inst)
        destroyed += 1

    # 将该成员发布的公开镜像归属清空（保留给平台继续使用），私有镜像一并清理记录
    for img in db.query(ImageResource).filter(ImageResource.owner_id == user.id).all():
        if img.visibility == "public":
            img.owner_id = None
        else:
            db.delete(img)

    username = user.username
    db.delete(user)
    db.commit()
    detail = f"删除成员账号（同时销毁 {destroyed} 个实例，保留数据目录）" if destroyed else "删除成员账号（保留其数据目录）"
    log_action(db, admin, "删除用户", username, detail)
    return {"ok": True, "username": username, "destroyed_instances": destroyed}


@router.post("/{user_id}/reset-password")
def reset_password(
    user_id: int,
    payload: schemas.ResetPasswordRequest,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="用户不存在")
    new_password = payload.new_password or generate_strong_password()
    user.password_hash = hash_password(new_password)
    db.commit()
    log_action(db, admin, "重置密码", user.username, "管理员重置登录密码")
    return {"ok": True, "new_password": new_password, "note": "仅展示一次，请转交该成员"}
