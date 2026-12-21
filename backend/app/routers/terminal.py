from __future__ import annotations

import asyncio
import json
import logging
import os

import paramiko
from anyio import wait_readable
from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect, WebSocketException

from .. import config, docker_client, instance_ssh
from ..auth import decode_access_token
from ..database import SessionLocal
from ..models import Instance, InstanceCollaborator, User

router = APIRouter(tags=["terminal"])
log = logging.getLogger("workshop706.terminal")
PROTOCOL = "706.terminal.v1"
OUTPUT_WINDOW = 512 * 1024
OUTPUT_CHUNK = 32 * 1024


def _get_instance(user_id: int, instance_id: int) -> Instance:
    with SessionLocal() as db:
        user = db.get(User, user_id)
        instance = db.get(Instance, instance_id)
        if user is None or not user.is_active:
            raise WebSocketException(code=4401, reason="账号不可用")
        if instance is None:
            raise WebSocketException(code=4404, reason="实例不存在")
        if user.role != "admin" and instance.owner_id != user.id:
            approved = db.query(InstanceCollaborator.id).filter_by(
                instance_id=instance_id, user_id=user_id, status="approved",
            ).first()
            if approved is None:
                raise WebSocketException(code=4403, reason="无权连接该实例")
        if config.is_windows_image(instance.image):
            raise WebSocketException(code=4403, reason="请通过 Windows 桌面连接")

    container = docker_client.find_container(instance)
    if container is None or container.status != "running":
        raise WebSocketException(code=4404, reason="实例未运行，请先启动")
    return instance


def _terminal_size(cols: int, rows: int) -> tuple[int, int]:
    return max(2, min(cols, 1000)), max(1, min(rows, 500))


def _open_shell(instance: Instance, cols: int, rows: int) -> tuple[paramiko.SSHClient, paramiko.Channel]:
    ssh = instance_ssh.connect(instance)
    try:
        transport = ssh.get_transport()
        if transport is None:
            raise paramiko.SSHException("SSH transport unavailable")
        channel = transport.open_session(timeout=8)
        channel.set_combine_stderr(True)
        channel.get_pty(term="xterm-256color", width=cols, height=rows)
        channel.invoke_shell()
        transport.set_keepalive(30)
        channel.settimeout(15)
        return ssh, channel
    except Exception:
        ssh.close()
        raise


async def _bridge(websocket: WebSocket, channel: paramiko.Channel, framed: bool) -> None:
    pending_bytes = 0
    output_acked = asyncio.Event()

    async def send_output() -> None:
        nonlocal pending_bytes
        while True:
            while framed and pending_bytes >= OUTPUT_WINDOW:
                output_acked.clear()
                await output_acked.wait()
            size = min(OUTPUT_CHUNK, OUTPUT_WINDOW - pending_bytes)
            if os.name == "nt":
                try:
                    data = await asyncio.to_thread(channel.recv, size)
                except TimeoutError:
                    continue
            else:
                await wait_readable(channel.fileno())
                data = channel.recv(size)
            if not data:
                break
            if framed:
                pending_bytes += len(data)
            await websocket.send_bytes(data)

    async def receive_input() -> None:
        nonlocal pending_bytes
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                raise WebSocketDisconnect(message.get("code", 1000))
            data = message.get("bytes")
            if data:
                await asyncio.to_thread(channel.sendall, data)
            text = message.get("text")
            if text is None:
                continue
            try:
                control = json.loads(text) if text.startswith("{") else None
            except ValueError:
                control = None
            if isinstance(control, dict):
                if control.get("type") == "resize":
                    cols, rows = control.get("cols"), control.get("rows")
                    if type(cols) is int and type(rows) is int:
                        cols, rows = _terminal_size(cols, rows)
                        await asyncio.to_thread(channel.resize_pty, width=cols, height=rows)
                    continue
                if framed and control.get("type") == "ack":
                    size = control.get("bytes")
                    if type(size) is int and 0 < size <= pending_bytes:
                        pending_bytes -= size
                        output_acked.set()
            if not framed:
                await asyncio.to_thread(channel.sendall, text.encode("utf-8"))

    tasks = (asyncio.create_task(send_output()), asyncio.create_task(receive_input()))
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@router.websocket("/api/instances/{instance_id}/ws/ssh")
async def ssh_websocket(
    websocket: WebSocket,
    instance_id: int,
    token: str = Query(default=""),
    cols: int = Query(default=100),
    rows: int = Query(default=30),
):
    framed = PROTOCOL in websocket.scope.get("subprotocols", [])
    await websocket.accept(subprotocol=PROTOCOL if framed else None)

    user_id = decode_access_token(token)
    if user_id is None:
        await websocket.close(code=4401, reason="登录已过期，请重新登录")
        return

    ssh = None
    try:
        instance = await asyncio.to_thread(_get_instance, user_id, instance_id)
        ssh, channel = await asyncio.to_thread(_open_shell, instance, *_terminal_size(cols, rows))
        if framed:
            await websocket.send_json({"type": "ready"})
        await _bridge(websocket, channel, framed)
        await websocket.close(code=1000, reason="会话已结束")
    except WebSocketDisconnect:
        pass
    except WebSocketException as exc:
        await websocket.close(code=exc.code, reason=exc.reason)
    except paramiko.AuthenticationException:
        await websocket.close(code=4500, reason="SSH 登录失败，请检查实例账号和密码")
    except (OSError, paramiko.SSHException) as exc:
        log.warning("实例 %s SSH 会话异常: %s", instance_id, exc)
        await websocket.close(code=4500, reason="SSH 连接已断开" if ssh else "无法连接实例 SSH")
    finally:
        if ssh is not None:
            await asyncio.to_thread(ssh.close)
