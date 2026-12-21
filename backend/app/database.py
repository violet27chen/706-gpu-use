from __future__ import annotations

import sqlite3
import time
from typing import Dict, Any

from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from . import config
from .config import DATA_DIR, DATABASE_URL, DB_PATH

engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False},
    pool_pre_ping=True,
)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)


class Base(DeclarativeBase):
    pass


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def backup_db(keep: int = 10) -> None:
    """启动前备份 SQLite 数据库到 data/backups/，保留最近 keep 份，防止迁移或误操作丢数据。"""
    if not DB_PATH.exists() or DB_PATH.stat().st_size == 0:
        return
    backup_dir = DATA_DIR / "backups"
    try:
        backup_dir.mkdir(parents=True, exist_ok=True)
        target = backup_dir / f"pool-{time.strftime('%Y%m%d-%H%M%S')}.db"
        src = sqlite3.connect(str(DB_PATH))
        dst = sqlite3.connect(str(target))
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()
        backups = sorted(backup_dir.glob("pool-*.db"), key=lambda p: p.stat().st_mtime, reverse=True)
        for stale in backups[keep:]:
            try:
                stale.unlink()
            except OSError:
                pass
    except Exception:
        # 备份失败不应阻塞服务启动
        pass


def init_db() -> None:
    Base.metadata.create_all(bind=engine)
    inspector = inspect(engine)

    # 轻量迁移：users 表补齐 display_name、avatar
    user_columns = {column["name"] for column in inspector.get_columns("users")}
    with engine.begin() as connection:
        if "display_name" not in user_columns:
            connection.execute(text("ALTER TABLE users ADD COLUMN display_name VARCHAR(64) DEFAULT ''"))
        if "avatar" not in user_columns:
            connection.execute(text("ALTER TABLE users ADD COLUMN avatar TEXT DEFAULT ''"))

    # 轻量迁移：旧库补齐新字段、移除已下线的 Jupyter 字段，避免重建数据库丢失实例
    columns = {column["name"] for column in inspector.get_columns("instances")}
    with engine.begin() as connection:
        if "desktop_enabled" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN desktop_enabled BOOLEAN DEFAULT 0"))
        if "desktop_port" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN desktop_port INTEGER DEFAULT 0"))
        if "error" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN error VARCHAR(512) DEFAULT ''"))
        if "ssh_user" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN ssh_user VARCHAR(32) DEFAULT 'root'"))
        if "progress" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN progress INTEGER DEFAULT 0"))
        if "progress_stage" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN progress_stage VARCHAR(64) DEFAULT ''"))
        if "ip_address" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN ip_address VARCHAR(45) DEFAULT ''"))
        if "gpu_shared" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN gpu_shared BOOLEAN DEFAULT 0"))
        if "cpu_limit" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN cpu_limit INTEGER DEFAULT 0"))
        if "memory_limit_gb" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN memory_limit_gb INTEGER DEFAULT 0"))
        if "shm_size_gb" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN shm_size_gb INTEGER DEFAULT 0"))
        if "devices" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN devices JSON DEFAULT '[]'"))
        if "mounts" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN mounts JSON DEFAULT '[]'"))
        if "service_ports" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN service_ports JSON DEFAULT '[]'"))
        if "oom_killed" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN oom_killed BOOLEAN DEFAULT 0"))
        if "exit_reason" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN exit_reason VARCHAR(255) DEFAULT ''"))
        if "idle_since" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN idle_since DATETIME"))
        if "expires_at" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN expires_at DATETIME"))
        if "retain_until" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN retain_until DATETIME"))
        if "needs_recreate" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN needs_recreate BOOLEAN DEFAULT 0"))
        if "recreate_from_image" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN recreate_from_image VARCHAR(255) DEFAULT ''"))
        if "gpu_allocations" not in columns:
            connection.execute(text("ALTER TABLE instances ADD COLUMN gpu_allocations JSON DEFAULT '[]'"))

    jupyter_columns = [
        name for name in ("jupyter_port", "jupyter_enabled", "jupyter_token") if name in columns
    ]
    if jupyter_columns:
        _drop_legacy_columns(jupyter_columns)

    # 轻量迁移：openclaw_instances 表补齐 avatar
    if inspector.has_table("openclaw_instances"):
        oc_columns = {column["name"] for column in inspector.get_columns("openclaw_instances")}
        with engine.begin() as connection:
            if "avatar" not in oc_columns:
                connection.execute(text("ALTER TABLE openclaw_instances ADD COLUMN avatar TEXT DEFAULT ''"))


def seed_preset_images(db: Session) -> int:
    """将平台预设镜像同步入库，全部默认设为公开（visibility='public'）。"""
    from .models import ImageResource

    # 清理早期失效的 quay.m.daocloud.io/centos/centos:stream9（DaoCloud quay 代理返回 403）
    for preset in db.query(ImageResource).filter_by(source="preset"):
        if preset.image_ref == "quay.m.daocloud.io/centos/centos:stream9" or config.is_windows_image(preset.image_ref):
            db.delete(preset)

    added = 0
    for item in config.PRESET_IMAGES:
        ref = item["image"]
        existing = db.query(ImageResource).filter(ImageResource.image_ref == ref).first()
        if existing is None:
            db.add(
                ImageResource(
                    name=item["label"],
                    image_ref=ref,
                    icon_key=item.get("icon_key") or config.infer_image_icon(ref),
                    description=item.get("description", ""),
                    desktop_image=item.get("desktop_image", ""),
                    visibility="public",
                    source="preset",
                    owner_id=None,
                    status="ready",
                )
            )
            added += 1
        else:
            # 补齐早期升级可能缺失的 icon_key / description / desktop_image
            if not existing.icon_key or (existing.source == "preset" and existing.icon_key == "linux" and item.get("icon_key")):
                existing.icon_key = item.get("icon_key") or config.infer_image_icon(ref)
            if not existing.desktop_image and item.get("desktop_image"):
                existing.desktop_image = item["desktop_image"]
            if not existing.description and item.get("description"):
                existing.description = item["description"]
    db.commit()
    return added


def get_setting(db: Session, key: str, default: str = "") -> str:
    from .models import SystemSetting

    row = db.get(SystemSetting, key)
    return row.value if row is not None else default


def set_setting(db: Session, key: str, value: str) -> None:
    from .models import SystemSetting

    row = db.get(SystemSetting, key)
    if row is None:
        db.add(SystemSetting(key=key, value=value))
    else:
        row.value = value


def get_registration_settings(db: Session) -> Dict[str, Any]:
    allow_raw = get_setting(db, "allow_registration", "true" if config.ALLOW_REGISTRATION else "false")
    allow = allow_raw.strip().lower() in ("1", "true", "yes", "on")
    max_raw = get_setting(db, "register_max_instances", str(config.REGISTER_MAX_INSTANCES))
    try:
        max_instances = min(50, max(0, int(max_raw)))
    except ValueError:
        max_instances = config.REGISTER_MAX_INSTANCES
    max_gpus_raw = get_setting(db, "register_max_gpus", "0")
    try:
        max_gpus = min(32, max(0, int(max_gpus_raw)))
    except ValueError:
        max_gpus = 0
    idle_raw = get_setting(db, "idle_stop_hours", str(config.DEFAULT_IDLE_STOP_HOURS))
    try:
        idle_stop_hours = min(168, max(0, int(idle_raw)))
    except ValueError:
        idle_stop_hours = config.DEFAULT_IDLE_STOP_HOURS
    code = get_setting(db, "register_code", config.REGISTER_CODE).strip()
    return {
        "allow_registration": allow,
        "register_max_instances": max_instances,
        "register_max_gpus": max_gpus,
        "idle_stop_hours": idle_stop_hours,
        "register_code": code,
    }


def _drop_legacy_columns(names: list[str]) -> None:
    """删除旧列；SQLite 3.35+ 支持 DROP COLUMN，失败则重建表并保留公共字段。"""
    try:
        with engine.begin() as connection:
            for name in names:
                connection.execute(text(f"ALTER TABLE instances DROP COLUMN {name}"))
        return
    except Exception:
        pass

    from .models import Instance

    with engine.begin() as connection:
        existing = {column["name"] for column in inspect(connection).get_columns("instances")}
        connection.execute(text("ALTER TABLE instances RENAME TO instances_legacy"))
        Instance.__table__.create(bind=connection)
        common = [
            name
            for name in (
                "id", "name", "owner_id", "image", "note", "gpu_ids", "ssh_port", "ip_address",
                "ssh_user", "desktop_enabled", "desktop_port", "ssh_password", "status", "error",
                "progress", "progress_stage", "container_id", "host_dir", "created_at",
            )
            if name in existing
        ]
        cols = ", ".join(common)
        connection.execute(text(f"INSERT INTO instances ({cols}) SELECT {cols} FROM instances_legacy"))
        connection.execute(text("DROP TABLE instances_legacy"))
