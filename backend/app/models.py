from __future__ import annotations

from datetime import datetime
from typing import Optional

from sqlalchemy import BigInteger, Boolean, DateTime, ForeignKey, Integer, JSON, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .database import Base


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(primary_key=True)
    username: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    display_name: Mapped[str] = mapped_column(String(64), default="")
    password_hash: Mapped[str] = mapped_column(String(255))
    role: Mapped[str] = mapped_column(String(16), default="user")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    max_gpus: Mapped[int] = mapped_column(Integer, default=0)
    max_instances: Mapped[int] = mapped_column(Integer, default=0)
    avatar: Mapped[str] = mapped_column(String(260000), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

    instances: Mapped[list["Instance"]] = relationship(back_populates="owner")
    images: Mapped[list["ImageResource"]] = relationship(back_populates="owner")


class Instance(Base):
    __tablename__ = "instances"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(64), index=True)
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    image: Mapped[str] = mapped_column(String(255))
    note: Mapped[str] = mapped_column(String(512), default="")
    gpu_ids: Mapped[list] = mapped_column(JSON, default=list)
    gpu_allocations: Mapped[list] = mapped_column(JSON, default=list)
    gpu_shared: Mapped[bool] = mapped_column(Boolean, default=False)
    cpu_limit: Mapped[int] = mapped_column(Integer, default=0)
    memory_limit_gb: Mapped[int] = mapped_column(Integer, default=0)
    shm_size_gb: Mapped[int] = mapped_column(Integer, default=0)
    devices: Mapped[list] = mapped_column(JSON, default=list)
    mounts: Mapped[list] = mapped_column(JSON, default=list)
    service_ports: Mapped[list] = mapped_column(JSON, default=list)
    ssh_port: Mapped[int] = mapped_column(Integer, default=22)
    # 实例在宿主机局域网中的独立 IP（ipvlan 直连网络，不再做端口映射）
    ip_address: Mapped[str] = mapped_column(String(45), default="")
    ssh_user: Mapped[str] = mapped_column(String(32), default="root")
    desktop_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    desktop_port: Mapped[int] = mapped_column(Integer, default=0)
    ssh_password: Mapped[str] = mapped_column(String(128))
    status: Mapped[str] = mapped_column(String(16), default="initializing")
    error: Mapped[str] = mapped_column(String(512), default="")
    oom_killed: Mapped[bool] = mapped_column(Boolean, default=False)
    exit_reason: Mapped[str] = mapped_column(String(255), default="")
    idle_since: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True, default=None)
    expires_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True, default=None)
    retain_until: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True, default=None)
    needs_recreate: Mapped[bool] = mapped_column(Boolean, default=False)
    recreate_from_image: Mapped[str] = mapped_column(String(255), default="")
    progress: Mapped[int] = mapped_column(Integer, default=0)
    progress_stage: Mapped[str] = mapped_column(String(64), default="")
    container_id: Mapped[str] = mapped_column(String(128), default="")
    host_dir: Mapped[str] = mapped_column(String(512), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

    owner: Mapped["User"] = relationship(back_populates="instances")


class InstanceCollaborator(Base):
    __tablename__ = "instance_collaborators"
    __table_args__ = (UniqueConstraint("instance_id", "user_id", name="uq_instance_collaborator"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    instance_id: Mapped[int] = mapped_column(ForeignKey("instances.id", ondelete="CASCADE"), index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    status: Mapped[str] = mapped_column(String(16), default="approved", index=True)
    note: Mapped[str] = mapped_column(String(255), default="")
    invited_by: Mapped[Optional[int]] = mapped_column(Integer, nullable=True, default=None)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class TrainingJob(Base):
    __tablename__ = "training_jobs"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(64), index=True)
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    image: Mapped[str] = mapped_column(String(255))
    command: Mapped[str] = mapped_column(String(2048))
    gpu_count: Mapped[int] = mapped_column(Integer, default=1)
    gpu_shared: Mapped[bool] = mapped_column(Boolean, default=False)
    cpu_limit: Mapped[int] = mapped_column(Integer, default=0)
    memory_limit_gb: Mapped[int] = mapped_column(Integer, default=0)
    shm_size_gb: Mapped[int] = mapped_column(Integer, default=0)
    assigned_gpu_ids: Mapped[list] = mapped_column(JSON, default=list)
    status: Mapped[str] = mapped_column(String(16), default="queued", index=True)
    container_id: Mapped[str] = mapped_column(String(128), default="")
    host_dir: Mapped[str] = mapped_column(String(512), default="")
    exit_code: Mapped[Optional[int]] = mapped_column(Integer, nullable=True, default=None)
    oom_killed: Mapped[bool] = mapped_column(Boolean, default=False)
    error: Mapped[str] = mapped_column(String(512), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True, default=None)
    finished_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True, default=None)

    owner: Mapped["User"] = relationship()


class ImageResource(Base):
    __tablename__ = "image_resources"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    image_ref: Mapped[str] = mapped_column(String(255), unique=True, index=True)
    icon_key: Mapped[str] = mapped_column(String(32), default="docker")
    description: Mapped[str] = mapped_column(String(512), default="")
    desktop_image: Mapped[str] = mapped_column(String(255), default="")
    # public: 全平台可见；private: 仅创建者（及管理员）可见
    visibility: Mapped[str] = mapped_column(String(16), default="private", index=True)
    # preset: 平台预设；custom: 手动登记外部镜像；committed: 由实例打包发布
    source: Mapped[str] = mapped_column(String(16), default="custom")
    owner_id: Mapped[Optional[int]] = mapped_column(ForeignKey("users.id"), nullable=True, index=True)
    source_instance_name: Mapped[str] = mapped_column(String(64), default="")
    status: Mapped[str] = mapped_column(String(16), default="ready")
    error: Mapped[str] = mapped_column(String(512), default="")
    size_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

    owner: Mapped[Optional["User"]] = relationship(back_populates="images")


class SystemSetting(Base):
    __tablename__ = "system_settings"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[str] = mapped_column(String(512), default="")


class OperationLog(Base):
    __tablename__ = "operation_logs"

    id: Mapped[int] = mapped_column(primary_key=True)
    actor_id: Mapped[int] = mapped_column(Integer)
    actor_name: Mapped[str] = mapped_column(String(64))
    action: Mapped[str] = mapped_column(String(64))
    target: Mapped[str] = mapped_column(String(255))
    detail: Mapped[str] = mapped_column(String(512), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)


class OpenClawInstance(Base):
    __tablename__ = "openclaw_instances"

    id: Mapped[int] = mapped_column(primary_key=True)
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.id"), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(64), default="")
    avatar: Mapped[str] = mapped_column(String(260000), default="")
    container_id: Mapped[str] = mapped_column(String(128), default="")
    container_name: Mapped[str] = mapped_column(String(128), default="")
    image: Mapped[str] = mapped_column(String(255), default="")
    host_dir: Mapped[str] = mapped_column(String(512), default="")
    gateway_port: Mapped[int] = mapped_column(Integer, default=0)
    status: Mapped[str] = mapped_column(String(16), default="stopped")
    wechat_bound: Mapped[bool] = mapped_column(Boolean, default=False)
    wechat_account: Mapped[str] = mapped_column(String(128), default="")
    use_admin_llm: Mapped[bool] = mapped_column(Boolean, default=True)
    llm_provider: Mapped[str] = mapped_column(String(64), default="openai")
    llm_base_url: Mapped[str] = mapped_column(String(255), default="")
    llm_model: Mapped[str] = mapped_column(String(128), default="")
    llm_api_key: Mapped[str] = mapped_column(String(512), default="")
    memory_limit_mb: Mapped[int] = mapped_column(Integer, default=1024)
    error: Mapped[str] = mapped_column(String(512), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    owner: Mapped["User"] = relationship()
