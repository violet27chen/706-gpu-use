from __future__ import annotations

import os
import shutil
import tarfile
import zipfile
from pathlib import Path
from typing import Any, Dict, List

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import FileResponse

from .. import config, schemas
from ..auth import get_current_user
from ..models import User

router = APIRouter(prefix="/api/storage", tags=["storage"])


def user_workspace_root(username: str) -> Path:
    if not username or "/" in username or "\\" in username or ".." in username:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="非法用户目录")
    root = (config.GPU_USER_DIR / username / "workspace").resolve()
    base = config.GPU_USER_DIR.resolve()
    if base not in root.parents:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="非法用户目录")
    root.mkdir(parents=True, exist_ok=True)
    return root


def safe_user_path(username: str, rel_path: str) -> Path:
    root = user_workspace_root(username)
    cleaned = (rel_path or "").replace("\\", "/").lstrip("/")
    if "\x00" in cleaned:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="非法路径")
    parts = [p for p in cleaned.split("/") if p and p != "."]
    if any(p == ".." for p in parts):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="非法路径")
    target = (root / "/".join(parts)).resolve() if parts else root
    if target != root and root not in target.parents:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="非法路径")
    return target


def _unique_dest(dest_dir: Path, name: str) -> Path:
    candidate = dest_dir / name
    if not candidate.exists():
        return candidate
    stem = candidate.stem
    suffix = candidate.suffix
    if candidate.is_dir():
        stem, suffix = name, ""
    idx = 1
    while True:
        alt = dest_dir / f"{stem} ({idx}){suffix}"
        if not alt.exists():
            return alt
        idx += 1


@router.get("/info")
def storage_info(current_user: User = Depends(get_current_user)) -> Dict[str, Any]:
    user_workspace_root(current_user.username)
    sftp_host = config.PUBLIC_HOST
    sftp_port = int(config.JOB_SFTP_PORT)
    sftp_user = current_user.username
    return {
        "sftp_host": sftp_host,
        "sftp_port": sftp_port,
        "sftp_user": sftp_user,
        "sftp_command": f"sftp -P {sftp_port} {sftp_user}@{sftp_host}",
    }


@router.get("/list")
def list_storage(
    path: str = Query(default=""),
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    root = user_workspace_root(current_user.username)
    target = safe_user_path(current_user.username, path)
    if not target.is_dir():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="目录不存在")
    rel_curr = "" if target == root else str(target.relative_to(root)).replace("\\", "/")
    parent = "" if not rel_curr else "/".join(rel_curr.split("/")[:-1])
    entries: List[Dict[str, Any]] = []
    for child in sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())):
        try:
            st = child.lstat()
            entries.append(
                {
                    "name": child.name,
                    "path": str(child.relative_to(root)).replace("\\", "/"),
                    "is_dir": child.is_dir(),
                    "size": 0 if child.is_dir() else st.st_size,
                    "mtime": int(st.st_mtime),
                }
            )
        except OSError:
            continue
    return {"path": rel_curr, "parent": parent, "entries": entries}


@router.post("/upload")
async def upload_storage_file(
    request: Request,
    dir: str = Query(default=""),
    rel: str = Query(default=""),
    filename: str = Query(default=""),
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    root = user_workspace_root(current_user.username)
    raw_rel = (rel or filename or "").replace("\\", "/").strip("/")
    if not raw_rel or raw_rel in (".", ".."):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="非法文件名")
    parts = [p for p in raw_rel.split("/") if p and p != "."]
    if not parts or any(p == ".." for p in parts):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="非法路径")
    combined = f"{dir.strip('/')}/{'/'.join(parts)}" if dir.strip("/") else "/".join(parts)
    dest = safe_user_path(current_user.username, combined)
    dest.parent.mkdir(parents=True, exist_ok=True)
    total = 0
    with open(dest, "wb") as fp:
        async for chunk in request.stream():
            if chunk:
                fp.write(chunk)
                total += len(chunk)
    return {
        "ok": True,
        "path": str(dest.relative_to(root)).replace("\\", "/"),
        "size": total,
    }


@router.get("/download")
def download_storage_file(
    path: str = Query(min_length=1),
    current_user: User = Depends(get_current_user),
):
    target = safe_user_path(current_user.username, path)
    if not target.is_file():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="文件不存在")
    return FileResponse(str(target), filename=target.name)


@router.post("/mkdir")
def mkdir_storage(
    payload: schemas.FileMkdirRequest,
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    target = safe_user_path(current_user.username, payload.path)
    target.mkdir(parents=True, exist_ok=True)
    return {"ok": True}


@router.post("/rename")
def rename_storage(
    payload: schemas.FileRenameRequest,
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    root = user_workspace_root(current_user.username)
    src = safe_user_path(current_user.username, payload.path)
    dst = safe_user_path(current_user.username, payload.new_path)
    if src == root or dst == root:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能重命名根目录")
    if not src.exists():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="源文件不存在")
    if dst.exists():
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="目标名称已存在")
    dst.parent.mkdir(parents=True, exist_ok=True)
    src.rename(dst)
    return {"ok": True}


@router.post("/copy")
def copy_storage(
    payload: schemas.StorageTransferRequest,
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    root = user_workspace_root(current_user.username)
    dest_dir = safe_user_path(current_user.username, payload.dest_dir)
    if not dest_dir.is_dir():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="目标目录不存在")
    copied = 0
    for rel in payload.sources:
        src = safe_user_path(current_user.username, rel)
        if src == root or not src.exists():
            continue
        if src.is_dir() and (dest_dir == src or src in dest_dir.parents):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能将目录复制到自身子目录")
        dst = _unique_dest(dest_dir, src.name)
        if src.is_dir():
            shutil.copytree(src, dst)
        else:
            shutil.copy2(src, dst)
        copied += 1
    return {"ok": True, "count": copied}


@router.post("/move")
def move_storage(
    payload: schemas.StorageTransferRequest,
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    root = user_workspace_root(current_user.username)
    dest_dir = safe_user_path(current_user.username, payload.dest_dir)
    if not dest_dir.is_dir():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="目标目录不存在")
    moved = 0
    for rel in payload.sources:
        src = safe_user_path(current_user.username, rel)
        if src == root or not src.exists():
            continue
        if src.parent == dest_dir:
            continue
        if src.is_dir() and (dest_dir == src or src in dest_dir.parents):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能将目录移动到自身子目录")
        dst = _unique_dest(dest_dir, src.name)
        shutil.move(str(src), str(dst))
        moved += 1
    return {"ok": True, "count": moved}


@router.post("/delete")
def delete_storage_batch(
    payload: schemas.StoragePathsRequest,
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    root = user_workspace_root(current_user.username)
    deleted = 0
    for rel in payload.paths:
        target = safe_user_path(current_user.username, rel)
        if target == root or not target.exists():
            continue
        if target.is_dir():
            shutil.rmtree(target)
        else:
            target.unlink()
        deleted += 1
    return {"ok": True, "count": deleted}


@router.post("/extract")
def extract_storage_archive(
    path: str = Query(min_length=1),
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    root = user_workspace_root(current_user.username)
    target = safe_user_path(current_user.username, path)
    if not target.is_file():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="压缩包不存在")
    dest_dir = target.parent
    lower = target.name.lower()
    try:
        if lower.endswith(".zip"):
            with zipfile.ZipFile(target, "r") as zf:
                for member in zf.infolist():
                    out_path = (dest_dir / member.filename).resolve()
                    if out_path != root and root not in out_path.parents:
                        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="压缩包包含非法路径")
                zf.extractall(dest_dir)
        elif lower.endswith((".tar.gz", ".tgz", ".tar")):
            with tarfile.open(target, "r:*") as tf:
                for member in tf.getmembers():
                    out_path = (dest_dir / member.name).resolve()
                    if out_path != root and root not in out_path.parents:
                        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="压缩包包含非法路径")
                tf.extractall(dest_dir)
        else:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="仅支持 zip / tar.gz / tgz / tar")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"解压失败：{exc}")
    return {"ok": True}
