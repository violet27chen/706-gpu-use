from __future__ import annotations

import asyncio
import json
import logging
import threading

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect

from .. import config, docker_client
from ..auth import decode_access_token
from ..database import SessionLocal
from ..models import Instance, InstanceCollaborator, User

router = APIRouter(tags=["terminal"])
log = logging.getLogger("workshop706.terminal")


@router.websocket("/api/instances/{instance_id}/ws/ssh")
async def ssh_websocket(
    websocket: WebSocket,
    instance_id: int,
    token: str = Query(default=""),
    cols: int = Query(default=100),
    rows: int = Query(default=30),
):
    await websocket.accept()

    user_id = decode_access_token(token)
    if user_id is None:
        await websocket.close(code=4401, reason="令牌无效或已过期")
        return

    db = SessionLocal()
    exec_id = ""
    sock = None
    reader: threading.Thread | None = None
    try:
        user = db.get(User, user_id)
        instance = db.get(Instance, instance_id)
        if user is None or not user.is_active:
            await websocket.close(code=4401, reason="账号不可用")
            return
        if instance is None:
            await websocket.close(code=4404, reason="实例不存在")
            return
        if user.role != "admin" and instance.owner_id != user.id:
            collab = (
                db.query(InstanceCollaborator)
                .filter(
                    InstanceCollaborator.instance_id == instance.id,
                    InstanceCollaborator.user_id == user.id,
                    InstanceCollaborator.status == "approved",
                )
                .first()
            )
            if collab is None:
                await websocket.close(code=4403, reason="无权连接该实例")
                return

        if config.is_windows_image(instance.image):
            await websocket.close(code=4403, reason="请通过 Windows 桌面连接")
            return
        container = docker_client.find_container(instance)
        if container is None or container.status != "running":
            await websocket.send_text("[706] 实例未运行，请先启动实例\r\n")
            await websocket.close(code=4404, reason="实例未运行")
            return

        try:
            exec_id, sock = docker_client.open_shell(container.id, cols=cols, rows=rows)
        except Exception as exc:
            log.warning("创建容器 shell 失败: %s", exc)
            await websocket.send_text(f"[706] 无法建立终端：{exc}\r\n")
            await websocket.close(code=4500, reason="终端创建失败")
            return

        loop = asyncio.get_running_loop()

        def pump() -> None:
            while True:
                try:
                    chunk = sock.recv(8192)
                except Exception:
                    break
                if not chunk:
                    break
                try:
                    asyncio.run_coroutine_threadsafe(websocket.send_bytes(chunk), loop)
                except Exception:
                    break
            try:
                asyncio.run_coroutine_threadsafe(websocket.close(), loop)
            except Exception:
                pass

        reader = threading.Thread(target=pump, name=f"ssh-pump-{instance_id}", daemon=True)
        reader.start()

        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                break
            text = message.get("text")
            if text is not None:
                payload = None
                if text.startswith("{"):
                    try:
                        payload = json.loads(text)
                    except (ValueError, TypeError):
                        payload = None
                if isinstance(payload, dict) and payload.get("type") == "resize":
                    try:
                        docker_client.resize_shell(
                            exec_id, int(payload.get("cols", 100)), int(payload.get("rows", 30))
                        )
                    except Exception:
                        pass
                    continue
                sock.sendall(text.encode("utf-8"))
            elif message.get("bytes") is not None:
                sock.sendall(message["bytes"])
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        log.warning("SSH 会话异常: %s", exc)
    finally:
        if sock is not None:
            try:
                sock.close()
            except Exception:
                pass
        db.close()
