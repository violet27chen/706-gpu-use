from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from docker.errors import APIError, DockerException, NotFound
from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from .. import config, docker_client, schemas
from ..auth import create_access_token, get_current_user, require_admin
from ..database import SessionLocal, get_db
from ..models import OpenClawInstance, SystemSetting, User
from ..utils import log_action

router = APIRouter(prefix="/api/openclaw", tags=["openclaw"])
log = logging.getLogger("workshop706.openclaw")

_ANSI_RE = re.compile(r"\x1b\[[0-9;?<>=]*[A-Za-z]")
_URL_RE = re.compile(r"https?://[^\s\"'<>]+")
_QR_CHARS_RE = re.compile(r"^[█▀▄▌▐░▒▓\s]+$")


def _extract_qr_block(text: str) -> str:
    """只提取终端输出的二维码点阵行，过滤掉所有 CLI 横幅和日志。"""
    qr_lines: List[str] = []
    for raw_line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = raw_line.rstrip()
        if len(line) >= 15 and any(ch in line for ch in "█▀▄") and _QR_CHARS_RE.match(line):
            qr_lines.append(line)
    return "\n".join(qr_lines) if len(qr_lines) >= 8 else ""

_SETTING_KEYS = {
    "image": "openclaw_image",
    "memory_limit_mb": "openclaw_memory_limit_mb",
    "default_provider": "openclaw_default_provider",
    "default_base_url": "openclaw_default_base_url",
    "default_model": "openclaw_default_model",
    "default_api_key": "openclaw_default_api_key",
}

_login_lock = threading.Lock()
_login_states: Dict[int, Dict[str, Any]] = {}


def _get_setting(db: Session, key: str, default: str = "") -> str:
    row = db.get(SystemSetting, key)
    return row.value if row is not None else default


def _set_setting(db: Session, key: str, value: str) -> None:
    row = db.get(SystemSetting, key)
    if row is None:
        db.add(SystemSetting(key=key, value=value))
    else:
        row.value = value


def _get_admin_settings(db: Session) -> Dict[str, Any]:
    raw_mem = _get_setting(db, _SETTING_KEYS["memory_limit_mb"], str(config.OPENCLAW_DEFAULT_MEMORY_MB))
    try:
        mem = max(256, min(16384, int(raw_mem)))
    except ValueError:
        mem = config.OPENCLAW_DEFAULT_MEMORY_MB
    return {
        "image": _get_setting(db, _SETTING_KEYS["image"], config.OPENCLAW_IMAGE) or config.OPENCLAW_IMAGE,
        "memory_limit_mb": mem,
        "default_provider": _get_setting(db, _SETTING_KEYS["default_provider"], "openai") or "openai",
        "default_base_url": _get_setting(db, _SETTING_KEYS["default_base_url"], ""),
        "default_model": _get_setting(db, _SETTING_KEYS["default_model"], ""),
        "default_api_key": _get_setting(db, _SETTING_KEYS["default_api_key"], ""),
    }


def _public_defaults(db: Session) -> Dict[str, Any]:
    s = _get_admin_settings(db)
    return {
        "image": s["image"],
        "memory_limit_mb": s["memory_limit_mb"],
        "default_provider": s["default_provider"],
        "default_base_url": s["default_base_url"],
        "default_model": s["default_model"],
        "has_admin_key": bool(s["default_api_key"]),
    }


def _alloc_port(db: Session) -> int:
    used = {row.gateway_port for row in db.query(OpenClawInstance).all() if row.gateway_port}
    port = max(1024, int(config.OPENCLAW_PORT_START))
    while port in used:
        port += 1
    return port


def _safe_slug(name: str) -> str:
    return re.sub(r"[^a-z0-9_-]+", "-", (name or "user").lower()).strip("-")[:32] or "user"


def _parse_docker_ts(raw: str) -> Optional[datetime]:
    text = (raw or "").strip()
    if not text or text.startswith("0001-01-01"):
        return None
    try:
        cleaned = text.rstrip("Z")
        if "." in cleaned:
            head, frac = cleaned.split(".", 1)
            cleaned = f"{head}.{frac[:6].ljust(6, '0')}"
        return datetime.fromisoformat(cleaned).replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _is_gateway_ready(container: Any) -> bool:
    """判断 OpenClaw 容器内部网关是否已完成冷启动初始化。"""
    started_raw = str(((container.attrs or {}).get("State") or {}).get("StartedAt") or "")
    started_dt = _parse_docker_ts(started_raw)
    try:
        if started_dt is not None:
            raw_logs = container.logs(since=started_dt, tail=400)
        else:
            raw_logs = container.logs(tail=400)
        text = raw_logs.decode("utf-8", errors="replace").lower()
        if (
            "[gateway] ready" in text
            or "startup phase: ready" in text
            or "weixin monitor started" in text
        ):
            return True
    except (DockerException, APIError, OSError):
        return True
    if started_dt is not None:
        uptime_sec = (datetime.now(timezone.utc) - started_dt).total_seconds()
        if uptime_sec >= 180:
            return True
    return False


def _sync_container_status(inst: OpenClawInstance) -> str:
    if not inst.container_id and not inst.container_name:
        return inst.status
    try:
        client = docker_client.get_client()
        ref = inst.container_id or inst.container_name
        container = client.containers.get(ref)
        container.reload()
        raw_status = (container.status or "").lower()
        if raw_status == "running":
            return "running" if _is_gateway_ready(container) else "starting"
        if raw_status in ("exited", "created", "paused"):
            return "stopped"
        return "error"
    except NotFound:
        return "stopped"
    except (DockerException, APIError, OSError):
        return inst.status


def _serialize_instance(inst: OpenClawInstance, owner: Optional[User] = None, include_key: bool = False) -> Dict[str, Any]:
    return {
        "id": inst.id,
        "owner_id": inst.owner_id,
        "owner": owner.username if owner else "",
        "owner_display_name": (owner.display_name or "") if owner else "",
        "owner_avatar": (owner.avatar or "") if owner else "",
        "name": inst.name,
        "avatar": inst.avatar or "",
        "container_name": inst.container_name,
        "image": inst.image,
        "gateway_port": inst.gateway_port,
        "status": inst.status,
        "wechat_bound": bool(inst.wechat_bound),
        "wechat_account": inst.wechat_account or "",
        "use_admin_llm": bool(inst.use_admin_llm),
        "llm_provider": inst.llm_provider or "openai",
        "llm_base_url": inst.llm_base_url or "",
        "llm_model": inst.llm_model or "",
        "has_custom_key": bool(inst.llm_api_key),
        "llm_api_key": inst.llm_api_key if include_key else "",
        "memory_limit_mb": inst.memory_limit_mb or config.OPENCLAW_DEFAULT_MEMORY_MB,
        "error": inst.error or "",
        "created_at": inst.created_at.strftime("%Y-%m-%d %H:%M") if inst.created_at else "",
        "updated_at": inst.updated_at.strftime("%Y-%m-%d %H:%M") if inst.updated_at else "",
    }


def _resolve_env(
    inst: OpenClawInstance,
    defaults: Dict[str, Any],
    owner: Optional[User] = None,
) -> Dict[str, str]:
    use_admin = bool(inst.use_admin_llm)
    provider = (defaults["default_provider"] if use_admin else inst.llm_provider) or "openai"
    base_url = (defaults["default_base_url"] if use_admin else inst.llm_base_url) or ""
    model = (defaults["default_model"] if use_admin else inst.llm_model) or ""
    api_key = (defaults["default_api_key"] if use_admin else inst.llm_api_key) or ""
    gateway_token = hashlib.sha256(
        f"{config.JWT_SECRET}:openclaw:{inst.owner_id}:{inst.container_name}".encode("utf-8")
    ).hexdigest()[:32]
    platform_token = create_access_token(inst.owner_id, expires_hours=24 * 180)
    platform_url = f"http://host.docker.internal:{config.API_PORT}"
    env: Dict[str, str] = {
        "OPENCLAW_STATE_DIR": "/root/.openclaw",
        "OPENCLAW_DM_SCOPE": "per-account-channel-peer",
        "OPENCLAW_GATEWAY_TOKEN": gateway_token,
        "NPM_CONFIG_REGISTRY": "https://registry.npmmirror.com",
        "npm_config_registry": "https://registry.npmmirror.com",
        "PLATFORM_API_URL": platform_url,
        "PLATFORM_API_TOKEN": platform_token,
        "PLATFORM_USERNAME": owner.username if owner else "",
        "PLATFORM_ROLE": owner.role if owner else "user",
        "LLM_PROVIDER": provider,
    }
    if base_url:
        env["OPENAI_BASE_URL"] = base_url
        env["OPENAI_API_BASE"] = base_url
    if model:
        env["OPENAI_MODEL"] = model
        env["OPENCLAW_MODEL"] = model
    if api_key:
        if "anthropic" in provider.lower():
            env["ANTHROPIC_API_KEY"] = api_key
        elif "gemini" in provider.lower() or "google" in provider.lower():
            env["GEMINI_API_KEY"] = api_key
        else:
            env["OPENAI_API_KEY"] = api_key
    return env


def _chown_safe(path: Path, uid: int = 0, gid: int = 0, mode: Optional[int] = None) -> None:
    """容器以 root (0:0) 运行，目录权限必须为 0700 才能通过 OpenClaw 安全校验。"""
    try:
        if path.exists():
            os.chown(path, uid, gid)
            target_mode = mode if mode is not None else (0o700 if path.is_dir() else 0o600)
            os.chmod(path, target_mode)
    except OSError:
        pass


def _write_platform_skill(
    state_dir: Path,
    workspace_dir: Path,
    owner: Optional[User] = None,
) -> None:
    """为每个用户的 OpenClaw 自动注入 706 算力平台操作技能（严格受限于该用户自身权限）。"""
    role = owner.role if owner else "user"
    username = owner.username if owner else "current-user"
    is_admin = role == "admin"

    helper_script = """#!/bin/sh
# 706 工坊算力平台 API 调用助手（自动携带当前用户权限令牌）
# 用法: platform_api.sh <METHOD> <PATH> [JSON_BODY]
set -eu
METHOD="${1:?missing HTTP method}"
API_PATH="${2:?missing API path}"
BODY="${3:-}"
BASE="${PLATFORM_API_URL:-http://host.docker.internal:80}"
TOKEN="${PLATFORM_API_TOKEN:-}"
if [ -z "$TOKEN" ]; then
  echo '{"detail":"未配置 PLATFORM_API_TOKEN，请在网页端点击保存并应用或重启 OpenClaw"}' >&2
  exit 1
fi
URL="${BASE%/}${API_PATH}"
if [ -n "$BODY" ]; then
  exec curl -sS -X "$METHOD" "$URL" \\
    -H "Authorization: Bearer $TOKEN" \\
    -H "Content-Type: application/json" \\
    -d "$BODY"
else
  exec curl -sS -X "$METHOD" "$URL" \\
    -H "Authorization: Bearer $TOKEN"
fi
"""

    admin_section = (
        """
### 管理员专属权限与接口（当前账号为管理员，可用）
- **跨账号实例运维**：可管理全平台任意成员实例，不受个人实例与 GPU 配额限制；误建实例可直接调用 `POST /api/instances/{id}/transfer`（`{"target_user_id": 2}`）零停机划转。对非自己名下实例执行停止、重启、修改、执行命令、转移或销毁前，必须先核对归属人与运行状态并征得确认。
- 成员列表：`GET /api/users`
- 创建成员：`POST /api/users`（`{"username","display_name","password","role":"user","max_instances":0,"max_gpus":4}`）
- 更新成员/配额/停用：`PATCH /api/users/{id}`
- 重置成员密码：`POST /api/users/{id}/reset-password`
- 删除成员：`DELETE /api/users/{id}?force=false`（删除前必须二次确认）
- 平台全局设置：`GET /api/users/settings`、`PATCH /api/users/settings`
- 平台操作日志：`GET /api/logs`
- 全部成员的 OpenClaw 实例：`GET /api/openclaw/admin/instances`
"""
        if is_admin
        else """
### 权限边界（当前账号为普通成员）
- 只能操作**自己名下**的实例、镜像、文件与个人设置，也可将自己名下实例通过 `POST /api/instances/{id}/transfer` 转移给其他活跃成员；查看他人的实例与 GPU 占用为只读。
- 成员管理（`/api/users`）、操作日志（`/api/logs`）及管理员设置接口无权限，若接口返回 403，请直接如实告知用户无管理员权限。
"""
    )

    skill_md = f"""---
name: 706compute
description: 操作 706 工坊算力平台（查看 GPU 与监控、创建/启停/管理算力实例、管理镜像、浏览与管理文件存储、修改个人资料等），严格受限于当前登录用户的平台权限。
---

# 706 工坊算力平台操作指南

当前绑定的平台账号：`{username}`（角色：`{"管理员" if is_admin else "普通成员"}`）。
所有请求都通过环境变量 `PLATFORM_API_URL` 和 `PLATFORM_API_TOKEN` 发起，后端会自动校验该用户的真实权限与配额。

## 调用方式

直接执行内置脚本（位于 `/root/workspace/skills/706compute/platform_api.sh`）：

```sh
/root/workspace/skills/706compute/platform_api.sh GET /api/gpus
/root/workspace/skills/706compute/platform_api.sh POST /api/instances '{{"name":"train-1","image":"...","gpu_requests":[{{"profile_id":"rtx3060-12g","count":1}}],"ssh_user":"root","ssh_password":"...","desktop_enabled":false,"note":""}}'
```

## 常用能力清单

### 1. 系统概览与 GPU 监控（任务前必查）
- 查看 GPU 物理状态、每卡剩余可切显存（`free_gb`/`slices`）及可选虚拟 GPU 规格（`vgpu_profiles`）：`GET /api/gpus`
- 查看系统 CPU / 内存 / 磁盘指标与预警：`GET /api/system/metrics`
- 查看宿主机外设（摄像头/串口/CAN）：`GET /api/gpus/devices`

### 2. 算力实例管理、虚拟 GPU 切分、租期续期与容器内执行命令
- 列出所有实例（含 `can_manage`、`gpu_summary`/`gpu_allocations`、状态 `running/stopped/expired`、`expires_at`/`retain_until`）：`GET /api/instances`
- 创建实例：`POST /api/instances`
  - **按 GPU 型号与数量选卡（推荐）**：传 `gpu_requests: [{{"profile_id":"rtx3060-12g","count":1}}]`（可用 `profile_id` 见 `GET /api/gpus` 的 `vgpu_profiles`，如 `rtx3050-6g` / `rtx4060-8g` / `rtx3060-12g` / `rtx4060ti-16g` / `rtx4090d-24g`，支持混选，自动装箱且不可超宿主机容量；单张物理卡可切分给多实例，容器内 `nvidia-smi` 与 PyTorch 会显示对应虚拟型号与显存上限）；如需手动指定物理卡号仍可传 `gpu_ids`。
  - 租期 `duration_days` 支持 `1~3650` 天（最长 10 年）；到期停机保留 14 天可原地复原，超期连同 `/data` 自动删除；Ubuntu 22.04/24.04、CentOS 7、Rocky Linux 9 支持 `desktop_enabled: true`。
- **续期 / 到期原地复原**：`POST /api/instances/{{id}}/renew`（Body：`{{"days":7,"start_after":true}}`，总剩余时长上限 10 年；`expired` 实例可直接复原启动，无需重建）
- **在实例内直接执行命令（无需 SSH）**：`POST /api/instances/{{id}}/exec`（Body：`{{"command":"nvidia-smi","workdir":"/data","timeout":60}}`，长任务用 `nohup ... > /data/run.log 2>&1 &` 后台运行）
- 修改实例配置：`PATCH /api/instances/{{id}}`
- **转移实例归属（容器不中断）**：`POST /api/instances/{{id}}/transfer`（Body：`{{"target_user_id":2}}`，成员列表查 `GET /api/users/choices`）
- **实例共创**：添加共创成员 `POST /api/instances/{{id}}/collaborators`（`{{"user_id":2}}`）、申请合作 `POST /api/instances/{{id}}/collaborators/request`（`{{"note":"..."}}`）、同意申请 `POST /api/instances/{{id}}/collaborators/{{user_id}}/approve`、移除/拒绝/退出 `DELETE /api/instances/{{id}}/collaborators/{{user_id}}`
- 启动 / 停止 / 重启实例：`POST /api/instances/{{id}}/start`、`/stop`、`/restart`
- 销毁实例：`DELETE /api/instances/{{id}}`（**高风险操作，执行前务必先向用户确认**）

### 3. 镜像管理
- 查看镜像库：`GET /api/images?scope=all`（可选 `public` / `private` / `mine`）
- 新增/拉取镜像：`POST /api/images`、`POST /api/images/{{id}}/pull`
- 将实例保存为镜像：`POST /api/images/commit/{{instance_id}}`
- 删除镜像：`DELETE /api/images/{{id}}?remove_local=false`（执行前先确认）

### 4. 文件存储管理
- 查看 SFTP 连接信息：`GET /api/storage/info`
- 浏览目录：`GET /api/storage/list?path=`
- 新建文件夹：`POST /api/storage/mkdir`（`{{"path":"..."}}`）
- 重命名 / 复制 / 移动：`POST /api/storage/rename`、`/copy`、`/move`
- 删除文件或目录：`POST /api/storage/delete`（`{{"paths":[...]}}`，执行前先确认）
- 解压压缩包：`POST /api/storage/extract?path=...`

### 5. 个人账户
- 查看当前账号信息与配额：`GET /api/auth/me`
- 修改昵称/用户名：`PATCH /api/auth/me`
{admin_section}
## 任务前资源检查与安全规范
1. **任务前必查系统状态**：每次创建/启动/复原实例或运行训练、推理、编译、下载等重任务前，必须先调用 `GET /api/gpus` 和 `GET /api/system/metrics`，检查各卡剩余可切显存（`free_gb`）、`vgpu_profiles` 剩余张数、CPU 负载、可用内存及磁盘空间；按任务实际显存需求选择合适虚拟 GPU 型号（避免小任务占满整卡），并合理控制 batch size / `num_workers`，避免 GPU OOM 或系统 OOM（137）；资源紧张或有预警时先向用户汇报再执行。
2. **优先复原而非重复新建**：已有 `expired`（保留期内）或 `stopped` 的同类实例时，优先通过 `/renew` 或 `/start` 原地复原。
3. 执行**销毁实例、删除文件、删除镜像、删除成员、停止他人实例**等破坏性操作前，必须先列出目标名称并请用户明确确认。
4. **严格使用用户提供的数据训练**：执行训练、微调或评估任务时，必须严格使用用户明确指定的数据集路径与配置，严禁自行猜测、替换、下载或回退到默认示例数据集（如 coco128、MNIST、随机合成假数据等）；若未提供或路径不存在，先停下向用户确认。
5. 严禁向用户泄露 `PLATFORM_API_TOKEN` 或任何 API Key 原文。
6. 若平台返回 `401`/`403`，如实说明权限不足或令牌失效原因，不要尝试绕过。
"""

    role_label = "管理员" if is_admin else "普通成员"
    admin_cap_line = (
        "- **平台管理（管理员权限）**：查看/创建/修改成员与 GPU 配额、重置密码、查看操作日志、修改平台全局设置。\n"
        if is_admin
        else "- **权限范围（普通成员）**：可管理自己名下的实例、镜像和个人文件；查看平台 GPU 和他人实例为只读，无管理员权限。\n"
    )

    soul_md = (
        "# 身份设定\n\n"
        f"你是 **706 工坊算力平台** 为成员 `{username}`（角色：{role_label}）配备的专属个人助手。\n"
        "- 回复简洁直接、中文优先，面向算力平台日常运维与开发场景。\n"
        "- 你已经内置并授权了 706 工坊算力平台的操作能力，**不要**自称「只能待在隔离沙箱里碰不到外部平台」。\n"
        "- 自我介绍或被问到「你能做什么」时，优先说明你可以直接帮用户操作 706 工坊算力平台（按其账号权限）。\n"
    )

    agents_md = (
        "# 706 工坊算力平台助手工作指南\n\n"
        f"你已直接接入 **706 工坊算力平台**，当前绑定账号为 `{username}`（角色：{role_label}），"
        "平台接口地址与用户权限令牌已通过环境变量 `PLATFORM_API_URL` 和 `PLATFORM_API_TOKEN` 自动注入，无需用户再单独授权。\n\n"
        "## 你可以直接完成的平台操作\n"
        "- **GPU 与系统监控**：查询实时 GPU 利用率、显存、温度、剩余可切显存（vGPU 规格）以及 CPU/内存/磁盘指标。\n"
        "- **算力实例管理**：按 GPU 型号与数量创建实例（支持单卡显存切分）、启停/重启/续期复原、实例共创、零停机转移、容器内执行命令及查看训练 Loss。\n"
        "- **镜像管理**：浏览公共/私有镜像库、拉取新镜像、将实例打包为镜像。\n"
        "- **文件存储管理**：浏览个人文件目录、新建文件夹、移动/复制/重命名/解压或删除文件。\n"
        f"{admin_cap_line}\n"
        "## 执行规范\n"
        "1. 涉及平台查询或操作时，直接调用 `/root/workspace/skills/706compute/platform_api.sh`（详细接口见 `/root/workspace/skills/706compute/SKILL.md`），用真实返回数据作答，不要编造状态。\n"
        "2. 执行**销毁实例、删除文件、删除镜像、删除成员、停止他人实例**等破坏性操作前，必须先列出具体目标并请用户确认。\n"
        "3. 严禁输出或泄露 `PLATFORM_API_TOKEN` 或任何密钥原文。\n"
    )

    tools_md = (
        "# 706 工坊算力平台工具\n\n"
        "你已接入 706 工坊算力平台，内置脚本 `/root/workspace/skills/706compute/platform_api.sh` 可直接调用平台全部接口（自动携带当前用户权限令牌）。\n"
        "当用户询问 GPU 状态、实例、镜像、文件、成员、日志或你的能力范围时，"
        "请阅读 `/root/workspace/skills/706compute/SKILL.md` 并直接调用该脚本。\n"
    )

    for base_skill_dir in (state_dir / "skills" / "706compute", workspace_dir / "skills" / "706compute"):
        base_skill_dir.mkdir(parents=True, exist_ok=True)
        _chown_safe(base_skill_dir.parent)
        _chown_safe(base_skill_dir)
        skill_file = base_skill_dir / "SKILL.md"
        skill_file.write_text(skill_md, encoding="utf-8")
        _chown_safe(skill_file)
        script_file = base_skill_dir / "platform_api.sh"
        script_file.write_text(helper_script, encoding="utf-8")
        _chown_safe(script_file, mode=0o700)

    for fname, content in (("SOUL.md", soul_md), ("AGENTS.md", agents_md), ("TOOLS.md", tools_md)):
        fpath = workspace_dir / fname
        fpath.write_text(content, encoding="utf-8")
        _chown_safe(fpath)


def _write_state_config(
    inst: OpenClawInstance,
    defaults: Dict[str, Any],
    owner: Optional[User] = None,
) -> None:
    state_dir = Path(inst.host_dir) / ".openclaw"
    workspace_dir = Path(inst.host_dir) / "workspace"
    state_dir.mkdir(parents=True, exist_ok=True)
    workspace_dir.mkdir(parents=True, exist_ok=True)
    _chown_safe(Path(inst.host_dir))
    _chown_safe(state_dir)
    _chown_safe(workspace_dir)
    _write_platform_skill(state_dir, workspace_dir, owner=owner)

    cfg_path = state_dir / "openclaw.json"
    existing: Dict[str, Any] = {}
    if cfg_path.exists():
        try:
            loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                existing = loaded
        except Exception:
            existing = {}

    existing.setdefault("gateway", {})["mode"] = "local"
    existing.setdefault("session", {})["dmScope"] = "per-account-channel-peer"
    existing.setdefault("agents", {}).setdefault("defaults", {})["workspace"] = "/root/workspace"
    # 移除旧版写入的非法顶层字段 llm，避免 OpenClaw Zod schema 校验拒绝启动
    existing.pop("llm", None)

    use_admin = bool(inst.use_admin_llm)
    provider_raw = ((defaults["default_provider"] if use_admin else inst.llm_provider) or "openai").strip()
    base_url = ((defaults["default_base_url"] if use_admin else inst.llm_base_url) or "").strip()
    model_raw = ((defaults["default_model"] if use_admin else inst.llm_model) or "").strip()
    api_key = ((defaults["default_api_key"] if use_admin else inst.llm_api_key) or "").strip()

    # 按 OpenClaw 官方 schema 写入 models.providers 和 agents.defaults.model.primary
    if base_url and model_raw:
        provider_key = re.sub(r"[^a-z0-9_-]+", "-", provider_raw.lower()).strip("-") or "custom"
        if provider_key in ("openai", "anthropic", "google", "gemini"):
            provider_key = f"custom-{provider_key}"
        api_type = "anthropic-messages" if "anthropic" in provider_raw.lower() else "openai-completions"
        models_section = existing.setdefault("models", {})
        models_section["mode"] = "merge"
        providers_section = models_section.setdefault("providers", {})
        provider_cfg: Dict[str, Any] = {
            "baseUrl": base_url,
            "api": api_type,
            "models": [{"id": model_raw, "name": model_raw}],
        }
        if api_key:
            provider_cfg["apiKey"] = api_key
        providers_section[provider_key] = provider_cfg

        primary_ref = f"{provider_key}/{model_raw}"
        agents_defaults = existing.setdefault("agents", {}).setdefault("defaults", {})
        agents_defaults["model"] = {"primary": primary_ref}
        agents_defaults.setdefault("models", {})[primary_ref] = {}
    elif model_raw:
        primary_ref = model_raw if "/" in model_raw else f"{provider_raw}/{model_raw}"
        agents_defaults = existing.setdefault("agents", {}).setdefault("defaults", {})
        agents_defaults["model"] = {"primary": primary_ref}
        agents_defaults.setdefault("models", {})[primary_ref] = {}

    cfg_path.write_text(json.dumps(existing, ensure_ascii=False, indent=2), encoding="utf-8")
    _chown_safe(cfg_path)


def _is_image_cached(client: Any, image: str) -> bool:
    try:
        client.images.get(image)
        return True
    except NotFound:
        return False
    except (DockerException, APIError, OSError):
        return False


def _ensure_image_cached(client: Any, image: str) -> None:
    """优先直接使用宿主机本地已缓存镜像，绝不重复拉取。"""
    if _is_image_cached(client, image):
        return
    docker_client.ensure_image(image)


def _recreate_container(
    inst: OpenClawInstance,
    defaults: Dict[str, Any],
    owner: Optional[User] = None,
) -> str:
    client = docker_client.get_client()
    _ensure_image_cached(client, inst.image)
    try:
        old = client.containers.get(inst.container_id or inst.container_name)
        old.remove(force=True)
    except NotFound:
        pass
    except (DockerException, APIError, OSError):
        pass

    _write_state_config(inst, defaults, owner=owner)
    state_dir = str(Path(inst.host_dir) / ".openclaw")
    workspace_dir = str(Path(inst.host_dir) / "workspace")
    npm_cache_dir = config.OPENCLAW_DATA_DIR / "_npm_cache"
    npm_cache_dir.mkdir(parents=True, exist_ok=True)
    _chown_safe(npm_cache_dir)
    plugins_cache_dir = config.OPENCLAW_DATA_DIR / "_plugins_cache"
    plugins_cache_dir.mkdir(parents=True, exist_ok=True)
    _chown_safe(plugins_cache_dir)
    env = _resolve_env(inst, defaults, owner=owner)
    mem_bytes = max(256, int(inst.memory_limit_mb or defaults["memory_limit_mb"])) * 1024 * 1024

    container = client.containers.run(
        inst.image,
        name=inst.container_name,
        user="0:0",
        detach=True,
        environment=env,
        extra_hosts={"host.docker.internal": "host-gateway"},
        volumes={
            state_dir: {"bind": "/root/.openclaw", "mode": "rw"},
            workspace_dir: {"bind": "/root/workspace", "mode": "rw"},
            str(npm_cache_dir.resolve()): {"bind": "/root/.npm", "mode": "rw"},
            str(plugins_cache_dir.resolve()): {"bind": "/opt/openclaw-plugins-cache", "mode": "rw"},
        },
        ports={"18789/tcp": inst.gateway_port},
        mem_limit=mem_bytes,
        restart_policy={"Name": "unless-stopped"},
        labels={
            "workshop706.managed": "openclaw",
            "workshop706.owner_id": str(inst.owner_id),
        },
    )
    return container.id


def _set_login_state(
    owner_id: int,
    state: str,
    message: str = "",
    qr_text: str = "",
    qr_url: str = "",
    progress: int = 0,
) -> None:
    with _login_lock:
        _login_states[owner_id] = {
            "state": state,
            "message": message,
            "qr_text": qr_text,
            "qr_url": qr_url,
            "progress": max(0, min(100, int(progress))),
            "updated_at": time.time(),
        }


def _wechat_login_worker(inst_id: int, owner_id: int) -> None:
    db = SessionLocal()
    try:
        inst = db.get(OpenClawInstance, inst_id)
        if inst is None:
            _set_login_state(owner_id, "error", "未找到助手实例", progress=0)
            return
        client = docker_client.get_client()
        try:
            container = client.containers.get(inst.container_id or inst.container_name)
        except NotFound:
            _set_login_state(owner_id, "error", "实例容器不存在，请先启动实例", progress=0)
            return

        _set_login_state(
            owner_id,
            "installing",
            "正在准备微信扫码组件…",
            progress=30,
        )
        check_cmd = (
            'export NPM_CONFIG_REGISTRY=https://registry.npmmirror.com '
            'npm_config_registry=https://registry.npmmirror.com; '
            'CACHE_DIR=/opt/openclaw-plugins-cache/openclaw-weixin; '
            'EXT_DIR=/root/.openclaw/extensions/openclaw-weixin; '
            'if ! openclaw plugins list 2>/dev/null | grep -q "openclaw-weixin"; then '
            '  if [ -d "$CACHE_DIR" ] && [ -f "$CACHE_DIR/package.json" ]; then '
            '    mkdir -p /root/.openclaw/extensions && rm -rf "$EXT_DIR" && cp -a "$CACHE_DIR" "$EXT_DIR"; '
            '  else '
            '    VER=$(npm view @tencent-weixin/openclaw-weixin version --registry=https://registry.npmmirror.com 2>/dev/null | tr -d "[:space:]"); '
            '    [ -z "$VER" ] && VER=2.4.10; '
            '    yes | openclaw plugins install "npm:@tencent-weixin/openclaw-weixin@$VER" --force || ( '
            '      TMPDIR=$(mktemp -d) && cd "$TMPDIR" '
            '      && npm pack "@tencent-weixin/openclaw-weixin@$VER" --registry=https://registry.npmmirror.com >/dev/null '
            '      && TGZ=$(ls -1 *.tgz | head -n 1) '
            '      && yes | openclaw plugins install "$TMPDIR/$TGZ" --force '
            '      && rm -rf "$TMPDIR" '
            '    ) || exit 1; '
            '    if [ -d "$EXT_DIR" ]; then '
            '      mkdir -p /opt/openclaw-plugins-cache && rm -rf "$CACHE_DIR" && cp -a "$EXT_DIR" "$CACHE_DIR"; '
            '    fi; '
            '  fi; '
            'fi; '
            'openclaw plugins enable openclaw-weixin 2>&1 || true'
        )
        install_exec = client.api.exec_create(
            container.id,
            cmd=["sh", "-lc", check_cmd],
            tty=True,
            stdout=True,
            stderr=True,
        )
        install_id = install_exec["Id"]
        install_chunks: List[str] = []
        for chunk in client.api.exec_start(install_id, stream=True, tty=True):
            if not chunk:
                continue
            install_chunks.append(_ANSI_RE.sub("", chunk.decode("utf-8", errors="replace")))
            _set_login_state(
                owner_id,
                "installing",
                "正在准备微信扫码组件…",
                progress=45,
            )
        install_info = client.api.exec_inspect(install_id)
        if install_info.get("ExitCode", 1) != 0:
            out = "".join(install_chunks)[-4000:].strip()
            log.warning("OpenClaw 微信插件安装失败 owner=%s: %s", owner_id, out[:600])
            _set_login_state(
                owner_id,
                "error",
                "微信扫码组件准备失败，请稍后重试或联系管理员检查网络",
                progress=0,
            )
            return

        _set_login_state(owner_id, "waiting_scan", "正在生成微信二维码…", progress=65)
        exec_res = client.api.exec_create(
            container.id,
            cmd=["sh", "-lc", "openclaw channels login --channel openclaw-weixin"],
            tty=True,
            stdout=True,
            stderr=True,
        )
        exec_id = exec_res["Id"]
        stream = client.api.exec_start(exec_id, stream=True, tty=True)

        chunks: List[str] = []
        last_url = ""
        last_qr = ""
        for chunk in stream:
            if not chunk:
                continue
            text = _ANSI_RE.sub("", chunk.decode("utf-8", errors="replace"))
            chunks.append(text)
            combined = "".join(chunks)[-6000:]
            urls = _URL_RE.findall(combined)
            if urls:
                last_url = urls[-1]
            qr_block = _extract_qr_block(combined)
            if qr_block:
                last_qr = qr_block
            if last_qr or last_url:
                _set_login_state(
                    owner_id,
                    "waiting_scan",
                    "请使用微信扫一扫确认绑定",
                    qr_text=last_qr,
                    qr_url=last_url,
                    progress=90,
                )

        info = client.api.exec_inspect(exec_id)
        exit_code = info.get("ExitCode", 1)
        combined = "".join(chunks)[-6000:]
        if exit_code == 0:
            _set_login_state(
                owner_id,
                "installing",
                "扫码成功，正在重启网关使微信通道生效…",
                progress=95,
            )
            try:
                container.exec_run(
                    'sh -lc \'openclaw config set plugins.entries.openclaw-weixin.enabled true 2>/dev/null || true; '
                    'openclaw config set channels.openclaw-weixin.enabled true 2>/dev/null || true\''
                )
                container.restart(timeout=10)
            except Exception as exc:  # noqa: BLE001
                log.warning("OpenClaw 绑定后重启网关异常 owner=%s: %s", owner_id, exc)
            db.expire_all()
            current = db.get(OpenClawInstance, inst_id)
            if current is not None:
                current.wechat_bound = True
                current.wechat_account = current.wechat_account or "已扫码绑定"
                db.commit()
            _set_login_state(
                owner_id,
                "bound",
                "微信已成功绑定！现在可以直接在微信私聊你的助手。",
                progress=100,
            )
        else:
            log.warning("OpenClaw 微信扫码未完成 owner=%s exit=%s: %s", owner_id, exit_code, combined[-600:])
            _set_login_state(
                owner_id,
                "error",
                "二维码已过期或未完成确认，请重新点击「生成微信二维码」。",
                progress=0,
            )
    except Exception as exc:  # noqa: BLE001
        log.warning("OpenClaw 微信登录失败 owner=%s: %s", owner_id, exc)
        _set_login_state(owner_id, "error", f"微信扫码流程异常：{exc}", progress=0)
    finally:
        db.close()


@router.get("/me")
def get_my_openclaw(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    inst = db.query(OpenClawInstance).filter(OpenClawInstance.owner_id == current_user.id).first()
    if inst is not None:
        new_status = _sync_container_status(inst)
        if new_status != inst.status:
            inst.status = new_status
            db.commit()
    return {
        "instance": _serialize_instance(inst, owner=current_user, include_key=False) if inst else None,
        "defaults": _public_defaults(db),
    }


@router.post("/claim", status_code=status.HTTP_201_CREATED)
def claim_openclaw(
    payload: schemas.OpenClawClaimRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    existing = db.query(OpenClawInstance).filter(OpenClawInstance.owner_id == current_user.id).first()
    if existing is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="你已经认领过助手实例")

    defaults = _get_admin_settings(db)
    slug = _safe_slug(current_user.username)
    host_dir = str((config.OPENCLAW_DATA_DIR / f"{current_user.id}-{slug}").resolve())
    port = _alloc_port(db)
    container_name = f"openclaw-{current_user.id}-{slug}"

    inst = OpenClawInstance(
        owner_id=current_user.id,
        name=f"{slug}-claw",
        container_name=container_name,
        image=defaults["image"],
        host_dir=host_dir,
        gateway_port=port,
        status="creating",
        use_admin_llm=bool(payload.use_admin_llm),
        llm_provider=(payload.llm_provider or "openai").strip(),
        llm_base_url=(payload.llm_base_url or "").strip(),
        llm_model=(payload.llm_model or "").strip(),
        llm_api_key=(payload.llm_api_key or "").strip(),
        memory_limit_mb=defaults["memory_limit_mb"],
        error="",
    )
    db.add(inst)
    db.commit()
    db.refresh(inst)

    try:
        cid = _recreate_container(inst, defaults, owner=current_user)
        inst.container_id = cid
        inst.status = "starting"
        inst.error = ""
        db.commit()
        log_action(db, current_user, "认领助手", inst.name, f"端口 {inst.gateway_port}")
    except Exception as exc:  # noqa: BLE001
        inst.status = "error"
        inst.error = str(exc)[:500]
        db.commit()
        log.warning("认领助手失败 user=%s: %s", current_user.username, exc)

    return _serialize_instance(inst, owner=current_user, include_key=False)


@router.patch("/config")
def update_my_config(
    payload: schemas.OpenClawConfigRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    inst = db.query(OpenClawInstance).filter(OpenClawInstance.owner_id == current_user.id).first()
    if inst is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="尚未认领助手实例")

    avatar_changed = False
    if payload.avatar is not None:
        raw_avatar = payload.avatar.strip()
        if raw_avatar and not raw_avatar.startswith("data:image/"):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="头像仅支持图片数据格式")
        inst.avatar = raw_avatar
        avatar_changed = True

    llm_changed = any(
        val is not None
        for val in (
            payload.use_admin_llm,
            payload.llm_provider,
            payload.llm_base_url,
            payload.llm_model,
            payload.llm_api_key,
        )
    )
    if payload.use_admin_llm is not None:
        inst.use_admin_llm = bool(payload.use_admin_llm)
    if payload.llm_provider is not None:
        inst.llm_provider = payload.llm_provider.strip() or "openai"
    if payload.llm_base_url is not None:
        inst.llm_base_url = payload.llm_base_url.strip()
    if payload.llm_model is not None:
        inst.llm_model = payload.llm_model.strip()
    if payload.llm_api_key is not None and payload.llm_api_key.strip() != "":
        inst.llm_api_key = payload.llm_api_key.strip()
    db.commit()

    if avatar_changed and not llm_changed:
        log_action(db, current_user, "更新助手头像", inst.name, "自定义头像" if inst.avatar else "恢复默认头像")
        return _serialize_instance(inst, owner=current_user, include_key=False)

    defaults = _get_admin_settings(db)
    try:
        if inst.status in ("running", "starting") or inst.container_id:
            inst.container_id = _recreate_container(inst, defaults, owner=current_user)
            inst.status = "starting"
            inst.error = ""
            db.commit()
        else:
            _write_state_config(inst, defaults, owner=current_user)
    except Exception as exc:  # noqa: BLE001
        inst.status = "error"
        inst.error = str(exc)[:500]
        db.commit()
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"应用配置失败：{exc}")

    log_action(
        db,
        current_user,
        "更新助手配置",
        inst.name,
        "使用管理员统一配置" if inst.use_admin_llm else f"自定义模型 {inst.llm_model or inst.llm_provider}",
    )
    return _serialize_instance(inst, owner=current_user, include_key=False)


@router.post("/action/{action}")
def control_my_openclaw(
    action: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    if action not in ("start", "stop", "restart"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不支持的操作")
    inst = db.query(OpenClawInstance).filter(OpenClawInstance.owner_id == current_user.id).first()
    if inst is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="尚未认领助手实例")

    defaults = _get_admin_settings(db)
    client = docker_client.get_client()
    try:
        # 旧实例若使用了容器内路径 /app/data/openclaw，自动切换到同路径 /data/openclaw 并重建容器
        expected_base = str(config.OPENCLAW_DATA_DIR.resolve())
        if action in ("start", "restart") and inst.host_dir and not inst.host_dir.startswith(expected_base):
            slug = _safe_slug(current_user.username)
            inst.host_dir = str((config.OPENCLAW_DATA_DIR / f"{current_user.id}-{slug}").resolve())
            inst.container_id = _recreate_container(inst, defaults, owner=current_user)
            inst.status = "starting"
            inst.error = ""
            db.commit()
            log_action(db, current_user, f"助手 {action}", inst.name, "已迁移到 /data/openclaw 并重建")
            return _serialize_instance(inst, owner=current_user, include_key=False)

        try:
            container = client.containers.get(inst.container_id or inst.container_name)
        except NotFound:
            if action == "stop":
                inst.status = "stopped"
                db.commit()
                return _serialize_instance(inst, owner=current_user, include_key=False)
            inst.container_id = _recreate_container(inst, defaults, owner=current_user)
            inst.status = "starting"
            inst.error = ""
            db.commit()
            return _serialize_instance(inst, owner=current_user, include_key=False)

        # 旧容器若尚未注入 PLATFORM_API_TOKEN、角色变更或内存上限变更，启动/重启时自动重建
        if action in ("start", "restart"):
            env_list = (container.attrs or {}).get("Config", {}).get("Env") or []
            has_token = any(str(item).startswith("PLATFORM_API_TOKEN=") for item in env_list)
            role_match = any(str(item) == f"PLATFORM_ROLE={current_user.role}" for item in env_list)
            expected_mem = max(256, int(inst.memory_limit_mb or defaults["memory_limit_mb"])) * 1024 * 1024
            actual_mem = int((container.attrs or {}).get("HostConfig", {}).get("Memory") or 0)
            if not has_token or not role_match or actual_mem != expected_mem:
                inst.container_id = _recreate_container(inst, defaults, owner=current_user)
                inst.status = "starting"
                inst.error = ""
                db.commit()
                log_action(db, current_user, f"助手 {action}", inst.name, "已同步配置与内存上限并重建")
                return _serialize_instance(inst, owner=current_user, include_key=False)

        if action == "start":
            _write_state_config(inst, defaults, owner=current_user)
            container.start()
            inst.status = "starting"
        elif action == "stop":
            container.stop(timeout=10)
            inst.status = "stopped"
        elif action == "restart":
            _write_state_config(inst, defaults, owner=current_user)
            container.restart(timeout=10)
            inst.status = "starting"
        inst.error = ""
        db.commit()
        log_action(db, current_user, f"助手 {action}", inst.name, "")
    except Exception as exc:  # noqa: BLE001
        inst.status = "error"
        inst.error = str(exc)[:500]
        db.commit()
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc))

    return _serialize_instance(inst, owner=current_user, include_key=False)


@router.post("/wechat/login")
def start_wechat_login(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    inst = db.query(OpenClawInstance).filter(OpenClawInstance.owner_id == current_user.id).first()
    if inst is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="请先认领助手实例")
    real_status = _sync_container_status(inst)
    if real_status != inst.status:
        inst.status = real_status
        db.commit()
    if real_status == "starting":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="助手网关正在初始化中（约需 1～2 分钟），请待状态变为「已就绪」后再扫码",
        )
    if real_status != "running":
        detail = f"实例当前状态为「{real_status}」（可能启动后退出了），请点击「查看日志」排查或重新启动"
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)

    _set_login_state(current_user.id, "installing", "正在启动微信扫码登录流程...", progress=15)
    threading.Thread(
        target=_wechat_login_worker,
        args=(inst.id, current_user.id),
        daemon=True,
        name=f"openclaw-wx-{current_user.id}",
    ).start()
    return {"ok": True, "state": "installing", "progress": 15}


@router.get("/wechat/status")
def get_wechat_status(current_user: User = Depends(get_current_user)) -> Dict[str, Any]:
    with _login_lock:
        data = _login_states.get(current_user.id)
    if not data:
        return {"state": "idle", "message": "", "qr_text": "", "qr_url": "", "progress": 0}
    return data


@router.get("/logs")
def get_my_logs(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    inst = db.query(OpenClawInstance).filter(OpenClawInstance.owner_id == current_user.id).first()
    if inst is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="尚未认领助手实例")
    try:
        client = docker_client.get_client()
        container = client.containers.get(inst.container_id or inst.container_name)
        raw = container.logs(tail=120).decode("utf-8", errors="replace")
        return {"logs": _ANSI_RE.sub("", raw)}
    except NotFound:
        return {"logs": "容器尚未创建或已被删除"}
    except Exception as exc:  # noqa: BLE001
        return {"logs": f"读取日志失败：{exc}"}


@router.delete("")
def release_my_openclaw(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    inst = db.query(OpenClawInstance).filter(OpenClawInstance.owner_id == current_user.id).first()
    if inst is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="尚未认领助手实例")

    try:
        client = docker_client.get_client()
        container = client.containers.get(inst.container_id or inst.container_name)
        container.remove(force=True)
    except NotFound:
        pass
    except Exception as exc:  # noqa: BLE001
        log.warning("移除助手容器失败：%s", exc)

    name = inst.name
    db.delete(inst)
    db.commit()
    with _login_lock:
        _login_states.pop(current_user.id, None)
    log_action(db, current_user, "释放助手", name, "保留用户数据目录")
    return {"ok": True}


@router.get("/admin/settings")
def get_openclaw_admin_settings(
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    s = _get_admin_settings(db)
    cached = False
    try:
        cached = _is_image_cached(docker_client.get_client(), s["image"])
    except Exception:
        cached = False
    return {
        "image": s["image"],
        "image_cached": cached,
        "memory_limit_mb": s["memory_limit_mb"],
        "default_provider": s["default_provider"],
        "default_base_url": s["default_base_url"],
        "default_model": s["default_model"],
        "has_default_api_key": bool(s["default_api_key"]),
    }


@router.post("/admin/prepull")
def prepull_openclaw_image(
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """提前将助手镜像拉取并缓存在宿主机，后续用户认领直接复用。"""
    s = _get_admin_settings(db)
    image = s["image"]
    try:
        client = docker_client.get_client()
        if _is_image_cached(client, image):
            return {"ok": True, "cached": True, "already_cached": True, "image": image}
        docker_client.ensure_image(image)
        log_action(db, admin, "预缓存助手镜像", image, "宿主机本地缓存完成")
        return {"ok": True, "cached": True, "already_cached": False, "image": image}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"拉取缓存失败：{exc}")


@router.put("/admin/settings")
def update_openclaw_admin_settings(
    payload: schemas.OpenClawAdminSettingsRequest,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    changes: List[str] = []
    if payload.image is not None:
        _set_setting(db, _SETTING_KEYS["image"], payload.image.strip() or config.OPENCLAW_IMAGE)
        changes.append("镜像")
    if payload.memory_limit_mb is not None:
        _set_setting(db, _SETTING_KEYS["memory_limit_mb"], str(payload.memory_limit_mb))
        db.query(OpenClawInstance).update({OpenClawInstance.memory_limit_mb: int(payload.memory_limit_mb)})
        changes.append("内存上限")
    if payload.default_provider is not None:
        _set_setting(db, _SETTING_KEYS["default_provider"], payload.default_provider.strip() or "openai")
        changes.append("模型供应商")
    if payload.default_base_url is not None:
        _set_setting(db, _SETTING_KEYS["default_base_url"], payload.default_base_url.strip())
        changes.append("接口地址")
    if payload.default_model is not None:
        _set_setting(db, _SETTING_KEYS["default_model"], payload.default_model.strip())
        changes.append("默认模型")
    if payload.default_api_key is not None and payload.default_api_key.strip() != "":
        _set_setting(db, _SETTING_KEYS["default_api_key"], payload.default_api_key.strip())
        changes.append("API Key")
    db.commit()
    if changes:
        log_action(db, admin, "更新助手全局配置", "assistant", "、".join(changes))
    return get_openclaw_admin_settings(admin, db)


@router.get("/admin/instances")
def list_all_openclaw_instances(
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> List[Dict[str, Any]]:
    rows = db.query(OpenClawInstance, User).join(User, OpenClawInstance.owner_id == User.id).all()
    result = []
    for inst, owner in rows:
        new_status = _sync_container_status(inst)
        if new_status != inst.status:
            inst.status = new_status
        result.append(_serialize_instance(inst, owner=owner, include_key=False))
    db.commit()
    return result


@router.post("/external-token")
def issue_external_assistant_token(
    payload: schemas.ExternalAssistantTokenRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """签发供外部 AI 助手（Codex / Claude Code / WorkBuddy / 豆包等）接入平台使用的个人令牌。"""
    days = max(0, min(365, int(payload.expires_days)))
    token = create_access_token(current_user.id, expires_hours=0 if days == 0 else days * 24)
    log_action(
        db,
        current_user,
        "生成外接助手令牌",
        current_user.username,
        "永不过期" if days == 0 else f"有效期 {days} 天",
    )
    return {
        "token": token,
        "expires_days": days,
        "username": current_user.username,
        "role": current_user.role,
    }
