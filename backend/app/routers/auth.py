from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from .. import schemas
from ..auth import create_access_token, get_current_user, hash_password, verify_password
from ..database import get_db, get_registration_settings
from ..models import User
from ..serializers import user_out
from ..utils import log_action

router = APIRouter(prefix="/api/auth", tags=["auth"])


@router.post("/login")
def login(payload: schemas.LoginRequest, db: Session = Depends(get_db)):
    user = db.query(User).filter(User.username == payload.username).first()
    if user is None or not verify_password(payload.password, user.password_hash):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="用户名或密码错误")
    if not user.is_active:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="账号已被禁用")
    return {
        "access_token": create_access_token(user.id),
        "token_type": "bearer",
        "user": user_out(user),
    }


@router.get("/config")
def auth_config(db: Session = Depends(get_db)):
    """公开配置：登录页据此决定是否显示自助注册入口及是否需要邀请码。"""
    settings = get_registration_settings(db)
    return {
        "allow_registration": settings["allow_registration"],
        "require_code": bool(settings["register_code"]),
        "default_max_instances": settings["register_max_instances"],
    }


@router.post("/register", status_code=status.HTTP_201_CREATED)
def register(payload: schemas.RegisterRequest, db: Session = Depends(get_db)):
    settings = get_registration_settings(db)
    if not settings["allow_registration"]:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="自助注册已关闭，请联系管理员开通账号")
    if settings["register_code"] and payload.register_code.strip() != settings["register_code"]:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="工坊密码不正确")
    if db.query(User).filter(User.username == payload.username).first() is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="用户名已存在")

    display_name = payload.display_name.strip()
    user = User(
        username=payload.username,
        display_name=display_name,
        password_hash=hash_password(payload.password),
        role="user",
        is_active=True,
        max_instances=settings["register_max_instances"],
        max_gpus=settings.get("register_max_gpus", 0),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    quota_text = "不限实例" if not user.max_instances else f"默认配额 {user.max_instances} 实例"
    detail = f"昵称 {display_name}，{quota_text}" if display_name else quota_text
    log_action(db, user, "自助注册", user.username, detail)
    return {
        "access_token": create_access_token(user.id),
        "token_type": "bearer",
        "user": user_out(user),
    }


@router.get("/me")
def me(current_user: User = Depends(get_current_user)):
    return user_out(current_user)


@router.patch("/me")
def update_profile(
    payload: schemas.UpdateProfileRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    changes = []
    if payload.username is not None:
        new_username = payload.username.strip()
        if new_username != current_user.username:
            exists = db.query(User).filter(User.username == new_username, User.id != current_user.id).first()
            if exists is not None:
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="用户名已被占用")
            old_username = current_user.username
            current_user.username = new_username
            changes.append(f"用户名：{old_username} -> {new_username}")
    if payload.display_name is not None:
        new_display = payload.display_name.strip()
        if new_display != (current_user.display_name or ""):
            current_user.display_name = new_display
            changes.append(f"昵称：{new_display or '空'}")
    if payload.avatar is not None:
        raw_avatar = payload.avatar.strip()
        if raw_avatar and not raw_avatar.startswith("data:image/"):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="头像格式不正确")
        if raw_avatar != (current_user.avatar or ""):
            current_user.avatar = raw_avatar
            changes.append("头像已更新" if raw_avatar else "恢复默认头像")
    db.commit()
    db.refresh(current_user)
    if changes:
        log_action(db, current_user, "更新资料", current_user.username, "、".join(changes))
    return user_out(current_user)


@router.post("/change-password")
def change_password(
    payload: schemas.ChangePasswordRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if not verify_password(payload.old_password, current_user.password_hash):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="原密码不正确")
    current_user.password_hash = hash_password(payload.new_password)
    db.commit()
    log_action(db, current_user, "修改密码", current_user.username, "自助修改登录密码")
    return {"ok": True}
