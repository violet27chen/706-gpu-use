from __future__ import annotations

import logging
import os
import socket
import stat
import threading
from pathlib import Path
from typing import Optional

import paramiko

from . import config
from .auth import verify_password
from .database import SessionLocal
from .models import User

log = logging.getLogger("workshop706.sftp")

_started = False


def _load_or_create_host_key() -> paramiko.RSAKey:
    key_path = config.DATA_DIR / "sftp_host_rsa_key"
    if key_path.is_file():
        try:
            return paramiko.RSAKey(filename=str(key_path))
        except Exception as exc:
            log.warning("读取 SFTP 主机密钥失败，将重新生成：%s", exc)
    key = paramiko.RSAKey.generate(2048)
    key.write_private_key_file(str(key_path))
    try:
        os.chmod(key_path, 0o600)
    except OSError:
        pass
    return key


class _JobSFTPHandle(paramiko.SFTPHandle):
    def __init__(self, flags: int = 0) -> None:
        super().__init__(flags)
        self.readfile = None
        self.writefile = None
        self.filename: str = ""

    def stat(self):
        try:
            return paramiko.SFTPAttributes.from_stat(os.fstat(self.readfile.fileno()))
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)

    def chattr(self, attr):
        return paramiko.SFTP_OK


class _JobSFTPServer(paramiko.SFTPServerInterface):
    def __init__(self, server: "_SSHAuthServer", *args, **kwargs) -> None:
        super().__init__(server, *args, **kwargs)
        self.root: Path = server.root_dir.resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def _realpath(self, path: str) -> Path:
        raw = (path or "/").replace("\\", "/")
        parts = []
        for seg in raw.split("/"):
            if not seg or seg == ".":
                continue
            if seg == "..":
                if parts:
                    parts.pop()
            else:
                parts.append(seg)
        candidate = (self.root / "/".join(parts)).resolve() if parts else self.root
        if candidate != self.root and self.root not in candidate.parents:
            return self.root
        return candidate

    def canonicalize(self, path: str) -> str:
        real = self._realpath(path)
        if real == self.root:
            return "/"
        return "/" + str(real.relative_to(self.root)).replace("\\", "/")

    def list_folder(self, path: str):
        real = self._realpath(path)
        try:
            items = []
            for name in sorted(os.listdir(real)):
                full = real / name
                attr = paramiko.SFTPAttributes.from_stat(os.lstat(full))
                attr.filename = name
                items.append(attr)
            return items
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)

    def stat(self, path: str):
        real = self._realpath(path)
        try:
            return paramiko.SFTPAttributes.from_stat(os.stat(real))
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)

    def lstat(self, path: str):
        real = self._realpath(path)
        try:
            return paramiko.SFTPAttributes.from_stat(os.lstat(real))
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)

    def open(self, path: str, flags: int, attr):
        real = self._realpath(path)
        try:
            binary_flag = getattr(os, "O_BINARY", 0)
            flags |= binary_flag
            mode = getattr(attr, "st_mode", None) or 0o664
            real.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(str(real), flags, mode)
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)

        if (flags & os.O_CREAT) and attr is not None:
            attr._flags &= ~attr.FLAG_PERMISSIONS
        if flags & os.O_WRONLY:
            fstr = "ab" if (flags & os.O_APPEND) else "wb"
        elif flags & os.O_RDWR:
            fstr = "a+b" if (flags & os.O_APPEND) else "r+b"
        else:
            fstr = "rb"

        try:
            f = os.fdopen(fd, fstr)
        except OSError as exc:
            os.close(fd)
            return paramiko.SFTPServer.convert_errno(exc.errno)

        handle = _JobSFTPHandle(flags)
        handle.filename = str(real)
        handle.readfile = f
        handle.writefile = f
        return handle

    def remove(self, path: str):
        real = self._realpath(path)
        if real == self.root:
            return paramiko.SFTP_PERMISSION_DENIED
        try:
            os.remove(real)
            return paramiko.SFTP_OK
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)

    def rename(self, oldpath: str, newpath: str):
        old_real = self._realpath(oldpath)
        new_real = self._realpath(newpath)
        if old_real == self.root or new_real == self.root:
            return paramiko.SFTP_PERMISSION_DENIED
        try:
            new_real.parent.mkdir(parents=True, exist_ok=True)
            os.rename(old_real, new_real)
            return paramiko.SFTP_OK
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)

    def posix_rename(self, oldpath: str, newpath: str):
        return self.rename(oldpath, newpath)

    def mkdir(self, path: str, attr):
        real = self._realpath(path)
        try:
            os.mkdir(real, 0o775)
            return paramiko.SFTP_OK
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)

    def rmdir(self, path: str):
        real = self._realpath(path)
        if real == self.root:
            return paramiko.SFTP_PERMISSION_DENIED
        try:
            os.rmdir(real)
            return paramiko.SFTP_OK
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)

    def chattr(self, path: str, attr):
        real = self._realpath(path)
        try:
            if attr.st_mode is not None:
                os.chmod(real, stat.S_IMODE(attr.st_mode))
            return paramiko.SFTP_OK
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)


class _SSHAuthServer(paramiko.ServerInterface):
    def __init__(self) -> None:
        self.root_dir: Path = config.GPU_USER_DIR
        self.authed_user: Optional[str] = None

    def check_channel_request(self, kind: str, chanid: int) -> int:
        if kind == "session":
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def get_allowed_auths(self, username: str) -> str:
        return "password"

    def check_auth_password(self, username: str, password: str) -> int:
        raw = (username or "").strip()
        if not raw or not password:
            return paramiko.AUTH_FAILED
        job_name = ""
        if ":" in raw:
            uname, job_name = raw.split(":", 1)
            uname = uname.strip()
            job_name = job_name.strip()
        else:
            uname = raw
        if not uname or "/" in uname or "\\" in uname or ".." in uname:
            return paramiko.AUTH_FAILED
        if job_name and ("/" in job_name or "\\" in job_name or ".." in job_name):
            return paramiko.AUTH_FAILED

        with SessionLocal() as db:
            user = db.query(User).filter(User.username == uname).first()
            if user is None or not user.is_active:
                return paramiko.AUTH_FAILED
            if not verify_password(password, user.password_hash):
                return paramiko.AUTH_FAILED

        user_base = (config.GPU_USER_DIR / uname).resolve()
        if job_name:
            jobs_base = (user_base / "jobs").resolve()
            target = (jobs_base / job_name).resolve()
            if target != jobs_base and jobs_base not in target.parents:
                return paramiko.AUTH_FAILED
        else:
            target = (user_base / "workspace").resolve()
            if user_base not in target.parents:
                return paramiko.AUTH_FAILED
        target.mkdir(parents=True, exist_ok=True)
        self.root_dir = target
        self.authed_user = raw
        return paramiko.AUTH_SUCCESSFUL


def _handle_client(conn: socket.socket, host_key: paramiko.RSAKey) -> None:
    transport: Optional[paramiko.Transport] = None
    try:
        transport = paramiko.Transport(conn)
        transport.add_server_key(host_key)
        transport.set_subsystem_handler("sftp", paramiko.SFTPServer, _JobSFTPServer)
        server = _SSHAuthServer()
        transport.start_server(server=server)
        channel = transport.accept(30)
        if channel is None:
            return
        while transport.is_active():
            channel.recv(1024)
            if channel.closed or channel.eof_received:
                break
    except Exception as exc:
        log.debug("SFTP 连接结束：%s", exc)
    finally:
        if transport is not None:
            try:
                transport.close()
            except Exception:
                pass
        try:
            conn.close()
        except Exception:
            pass


def _serve_loop(port: int) -> None:
    host_key = _load_or_create_host_key()
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        sock.bind(("0.0.0.0", port))
        sock.listen(64)
    except OSError as exc:
        log.warning("离线任务 SFTP 服务监听端口 %s 失败：%s", port, exc)
        sock.close()
        return

    log.info("离线任务 SFTP 服务已启动，监听 0.0.0.0:%s", port)
    while True:
        try:
            conn, _ = sock.accept()
            threading.Thread(
                target=_handle_client,
                args=(conn, host_key),
                daemon=True,
                name="job-sftp-conn",
            ).start()
        except Exception as exc:
            log.debug("SFTP accept 异常：%s", exc)


def start_sftp_server() -> None:
    global _started
    if _started:
        return
    _started = True
    port = int(config.JOB_SFTP_PORT)
    if port <= 0:
        return
    threading.Thread(target=_serve_loop, args=(port,), daemon=True, name="job-sftp").start()
