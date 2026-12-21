from __future__ import annotations

import posixpath
import stat as stat_module
from typing import Any, Dict
from urllib.parse import quote

import paramiko
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .. import config, schemas
from ..auth import get_current_user
from ..database import get_db
from ..models import Instance, InstanceCollaborator, User

router = APIRouter(prefix="/api/instances/{instance_id}/files", tags=["files"])


def _instance(instance_id: int, current_user: User, db: Session) -> Instance:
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
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权访问该实例")
    if config.is_windows_image(instance.image):
        raise HTTPException(status_code=400, detail="Windows 实例的文件请在桌面中管理")
    if instance.status != "running":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="实例未运行")
    return instance


def _normalize(path: str) -> str:
    raw = (path or "/").replace("\\", "/")
    normalized = posixpath.normpath("/" + raw.lstrip("/"))
    return normalized if normalized.startswith("/") else "/" + normalized


def _connect(instance: Instance):
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        ssh.connect(
            hostname=(instance.ip_address or "").strip() or config.SFTP_HOST,
            port=config.INSTANCE_SSH_PORT if (instance.ip_address or "").strip() else instance.ssh_port,
            username=instance.ssh_user or "root",
            password=instance.ssh_password,
            timeout=8,
            banner_timeout=6,
            auth_timeout=8,
            allow_agent=False,
            look_for_keys=False,
        )
        sftp = ssh.open_sftp()
        return ssh, sftp
    except Exception as exc:
        try:
            ssh.close()
        except Exception:
            pass
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=f"SFTP 连接失败：{exc}")


def _close(ssh, sftp) -> None:
    try:
        if sftp is not None:
            sftp.close()
    except Exception:
        pass
    try:
        if ssh is not None:
            ssh.close()
    except Exception:
        pass


def _ensure_dirs(sftp, path: str) -> None:
    if path in ("", "/"):
        return
    current = ""
    for part in [item for item in path.strip("/").split("/") if item]:
        current += "/" + part
        try:
            sftp.stat(current)
        except IOError:
            try:
                sftp.mkdir(current)
            except IOError:
                # 并发创建或其他原因：确认已存在即可
                sftp.stat(current)


def _remove_tree(sftp, path: str) -> None:
    attrs = sftp.lstat(path)
    is_dir = stat_module.S_ISDIR(attrs.st_mode or 0)
    is_link = stat_module.S_ISLNK(attrs.st_mode or 0)
    if is_dir and not is_link:
        for child in sftp.listdir_attr(path):
            _remove_tree(sftp, posixpath.join(path, child.filename))
        sftp.rmdir(path)
    else:
        sftp.remove(path)


@router.get("")
def list_files(
    instance_id: int,
    path: str = Query(default="/"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance = _instance(instance_id, current_user, db)
    target = _normalize(path)
    ssh, sftp = _connect(instance)
    try:
        try:
            attrs = sftp.listdir_attr(target)
        except IOError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"无法读取目录：{exc}")
        entries = []
        for attr in attrs:
            full = posixpath.join(target, attr.filename)
            mode = attr.st_mode or 0
            is_link = stat_module.S_ISLNK(mode)
            is_dir = stat_module.S_ISDIR(mode)
            if is_link:
                try:
                    is_dir = stat_module.S_ISDIR(sftp.stat(full).st_mode or 0)
                except IOError:
                    pass
            entries.append(
                {
                    "name": attr.filename,
                    "path": full,
                    "is_dir": is_dir,
                    "is_link": is_link,
                    "size": int(attr.st_size or 0),
                    "mtime": int(attr.st_mtime or 0),
                }
            )
        entries.sort(key=lambda item: (not item["is_dir"], item["name"].lower()))
        parent = posixpath.dirname(target) if target != "/" else ""
        return {"path": target, "parent": parent, "entries": entries}
    finally:
        _close(ssh, sftp)


@router.post("/mkdir")
def make_directory(
    instance_id: int,
    payload: schemas.FileMkdirRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance = _instance(instance_id, current_user, db)
    target = _normalize(payload.path)
    if target == "/":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="目录名无效")
    ssh, sftp = _connect(instance)
    try:
        try:
            sftp.stat(target)
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="同名文件或目录已存在")
        except IOError:
            pass
        try:
            sftp.mkdir(target)
        except IOError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"创建失败：{exc}")
        return {"ok": True, "path": target}
    finally:
        _close(ssh, sftp)


@router.post("/rename")
def rename_file(
    instance_id: int,
    payload: schemas.FileRenameRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance = _instance(instance_id, current_user, db)
    source = _normalize(payload.path)
    target = _normalize(payload.new_path)
    if source == "/" or target == "/":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="路径无效")
    if source == target:
        return {"ok": True, "path": target}
    ssh, sftp = _connect(instance)
    try:
        try:
            sftp.lstat(source)
        except IOError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"源文件不存在：{exc}")
        try:
            sftp.lstat(target)
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="目标已存在")
        except IOError:
            pass
        try:
            try:
                sftp.posix_rename(source, target)
            except (IOError, OSError):
                sftp.rename(source, target)
        except IOError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"重命名失败：{exc}")
        return {"ok": True, "path": target}
    finally:
        _close(ssh, sftp)


@router.delete("")
def delete_file(
    instance_id: int,
    path: str = Query(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance = _instance(instance_id, current_user, db)
    target = _normalize(path)
    if target == "/":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能删除根目录")
    ssh, sftp = _connect(instance)
    try:
        try:
            _remove_tree(sftp, target)
        except IOError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"删除失败：{exc}")
        return {"ok": True, "path": target}
    finally:
        _close(ssh, sftp)


@router.post("/upload")
async def upload_file(
    instance_id: int,
    request: Request,
    dir: str = Query(default="/"),
    rel: str = Query(default=""),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    instance = _instance(instance_id, current_user, db)
    target_dir = _normalize(dir)
    parts = [part for part in rel.replace("\\", "/").split("/") if part not in ("", ".")]
    if not parts or any(part == ".." for part in parts):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="文件名无效")
    remote = _normalize(posixpath.join(target_dir, *parts))
    ssh, sftp = await run_in_threadpool(_connect, instance)
    total = 0
    file_obj = None
    try:
        await run_in_threadpool(_ensure_dirs, sftp, posixpath.dirname(remote))
        file_obj = await run_in_threadpool(sftp.open, remote, "wb")
        try:
            await run_in_threadpool(file_obj.set_pipelined, True)
        except Exception:
            pass
        async for chunk in request.stream():
            if not chunk:
                continue
            await run_in_threadpool(file_obj.write, chunk)
            total += len(chunk)
        await run_in_threadpool(file_obj.close)
        file_obj = None
        return {"ok": True, "path": remote, "size": total}
    except HTTPException:
        raise
    except Exception as exc:
        if file_obj is not None:
            try:
                await run_in_threadpool(file_obj.close)
            except Exception:
                pass
            try:
                await run_in_threadpool(sftp.remove, remote)
            except Exception:
                pass
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"上传失败：{exc}")
    finally:
        await run_in_threadpool(_close, ssh, sftp)


@router.get("/download")
def download_file(
    instance_id: int,
    path: str = Query(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    instance = _instance(instance_id, current_user, db)
    remote = _normalize(path)
    if remote == "/":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能下载根目录")
    ssh, sftp = _connect(instance)
    try:
        try:
            attrs = sftp.stat(remote)
        except IOError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"文件不存在：{exc}")
        if stat_module.S_ISDIR(attrs.st_mode or 0):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能下载目录")
        size = int(attrs.st_size or 0)
    except HTTPException:
        _close(ssh, sftp)
        raise
    except Exception as exc:
        _close(ssh, sftp)
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"下载失败：{exc}")

    filename = posixpath.basename(remote) or "download"

    def stream():
        file_obj = None
        try:
            file_obj = sftp.open(remote, "rb")
            try:
                file_obj.prefetch(size)
            except Exception:
                pass
            while True:
                chunk = file_obj.read(262144)
                if not chunk:
                    break
                yield chunk
        finally:
            try:
                if file_obj is not None:
                    file_obj.close()
            except Exception:
                pass
            _close(ssh, sftp)

    headers = {
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}",
        "Content-Length": str(size),
        "Cache-Control": "no-store",
    }
    return StreamingResponse(stream(), media_type="application/octet-stream", headers=headers)
