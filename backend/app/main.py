from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles

from . import config, docker_client, monitor, network_shim, sftp_server, vgpu
from .auth import hash_password
from .database import SessionLocal, backup_db, init_db, seed_preset_images
from .models import Instance, User
from .routers import auth, files, gpus, images, instances, mcp, misc, openclaw, storage, terminal, users

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
log = logging.getLogger("workshop706")


@asynccontextmanager
async def lifespan(app: FastAPI):
    backup_db()
    init_db()
    vgpu.ensure_vgpu_lib_synced()
    log.info("数据库：%s（绝对路径 %s）", config.DATABASE_URL, config.DB_PATH.resolve())
    with SessionLocal() as db:
        seeded = seed_preset_images(db)
        if seeded:
            log.info("已同步 %s 个预设公开镜像到镜像库", seeded)
        refreshed = openclaw.refresh_platform_skills(db)
        if refreshed:
            log.info("已更新 %s 个助手的平台技能", refreshed)
        reset_count = images.reset_stale_images(db)
        if reset_count:
            log.info("已复位 %s 个因重启中断的镜像任务状态", reset_count)
        log.info(
            "启动时已有数据：%s 个用户，%s 个实例",
            db.query(User).count(),
            db.query(Instance).count(),
        )
        admin = db.query(User).filter(User.username == config.ADMIN_USER).first()
        if admin is None:
            admin = User(
                username=config.ADMIN_USER,
                display_name="管理员",
                password_hash=hash_password(config.ADMIN_PASSWORD),
                role="admin",
                is_active=True,
                max_instances=20,
                max_gpus=16,
            )
            db.add(admin)
            db.commit()
            log.info("已创建默认管理员账号 %s", config.ADMIN_USER)
        if config.ADMIN_PASSWORD == "admin706" and admin is not None:
            log.warning("当前管理员密码为默认值 admin706，请登录后在「账户设置」中立即修改")
        try:
            stats = docker_client.sync_from_docker(db)
            log.info(
                "Docker 对账完成：更新 %s，容器丢失 %s，未登记容器 %s",
                stats["updated"],
                stats["missing"],
                stats["orphan"],
            )
        except Exception as exc:
            log.warning("Docker 对账跳过：%s", exc)
        try:
            network_shim.sync_routes(
                [inst.ip_address for inst in db.query(Instance).all() if inst.ip_address]
            )
        except Exception as exc:
            log.warning("ipvlan shim 初始化失败：%s", exc)
    # 后台恢复：先把旧版端口映射实例迁移到独立 IP 网络，再做常规自愈，不阻塞启动
    try:
        import threading

        threading.Thread(target=instances.startup_recover, daemon=True, name="startup-recover").start()
    except Exception as exc:
        log.warning("启动恢复任务创建失败：%s", exc)
    # 启动后台 GPU 历史采集、OOM 检测与空闲回收线程
    monitor.start_monitor()
    # 启动文件管理内置 SFTP 服务
    sftp_server.start_sftp_server()
    log.info("706工坊算力平台已启动，监听 0.0.0.0:%s", config.API_PORT)
    yield


app = FastAPI(title="706工坊算力平台", version="1.2.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(gpus.router)
app.include_router(images.router)
app.include_router(instances.router)
app.include_router(terminal.router)
app.include_router(files.router)
app.include_router(storage.router)
app.include_router(users.router)
app.include_router(misc.router)
app.include_router(openclaw.router)
app.include_router(mcp.router)


@app.get("/api/health", include_in_schema=False)
def health():
    return {"status": "ok", "docker": docker_client.docker_available()}


@app.get("/site.webmanifest", include_in_schema=False)
def manifest():
    path = config.FRONTEND_DIST / "site.webmanifest"
    if path.is_file():
        return FileResponse(path, media_type="application/manifest+json")
    raise HTTPException(status_code=404, detail="Not Found")


assets_dir = config.FRONTEND_DIST / "assets"
if assets_dir.is_dir():
    app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")


@app.get("/{full_path:path}", include_in_schema=False)
def spa(full_path: str):
    if full_path.startswith("api/"):
        raise HTTPException(status_code=404, detail="接口不存在")
    candidate = config.FRONTEND_DIST / full_path
    if full_path and candidate.is_file():
        if candidate.suffix.lower() in (".html", ".htm"):
            return FileResponse(candidate, media_type="text/html; charset=utf-8")
        return FileResponse(candidate)
    index = config.FRONTEND_DIST / "index.html"
    if index.is_file():
        return FileResponse(index, media_type="text/html; charset=utf-8")
    return HTMLResponse(
        "<pre style='font-family:monospace;padding:32px'>706 WORKSHOP · COMPUTE POOL\n"
        "前端尚未构建。请在 frontend/ 执行 npm install && npm run build。</pre>"
    )
