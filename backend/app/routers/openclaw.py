from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import threading
import time
from collections.abc import Iterator
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any, Dict, List, Optional

from docker.errors import APIError, DockerException, NotFound
from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from .. import config, docker_client, schemas
from ..assistant import PLATFORM_ADMIN_API_GUIDE, PLATFORM_API_GUIDE, platform_instructions
from ..auth import create_access_token, get_current_user, require_admin
from ..database import SessionLocal, get_db, get_setting, set_setting
from ..model_chat import ModelChatError, stream_model, uses_anthropic_messages
from ..model_pool import ModelRotation, PoolModel, normalize_model_key, pool_models, update_pool_models, validate_model_key
from ..models import OpenClawInstance, User
from ..utils import log_action
from .mcp import MCP_SERVER_VERSION, available_tools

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
    "pool_models": "openclaw_model_pool",
}

_login_lock = threading.Lock()
_login_states: Dict[int, Dict[str, Any]] = {}


_model_rotation = ModelRotation()


def _get_admin_settings(db: Session) -> Dict[str, Any]:
    raw_mem = get_setting(db, _SETTING_KEYS["memory_limit_mb"], str(config.OPENCLAW_DEFAULT_MEMORY_MB))
    try:
        mem = max(256, min(16384, int(raw_mem)))
    except ValueError:
        mem = config.OPENCLAW_DEFAULT_MEMORY_MB
    return {
        "image": get_setting(db, _SETTING_KEYS["image"], config.OPENCLAW_IMAGE) or config.OPENCLAW_IMAGE,
        "memory_limit_mb": mem,
        "default_provider": get_setting(db, _SETTING_KEYS["default_provider"], "openai") or "openai",
        "default_base_url": get_setting(db, _SETTING_KEYS["default_base_url"]),
        "default_model": get_setting(db, _SETTING_KEYS["default_model"]),
        "default_api_key": normalize_model_key(get_setting(db, _SETTING_KEYS["default_api_key"])),
        "pool_models": json.loads(get_setting(db, _SETTING_KEYS["pool_models"], "[]")),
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
        "model_pool_size": len(pool_models(s)),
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
        if uses_anthropic_messages(provider):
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


def _write_assistant_file(path: Path, content: str, mode: int = 0o644) -> None:
    if path.is_file() and not path.is_symlink() and path.read_text(encoding="utf-8") == content:
        return
    with NamedTemporaryFile(dir=path.parent, prefix=".706-assistant-", delete=False) as stream:
        pending = Path(stream.name)
        stream.write(content.encode("utf-8"))
    try:
        _chown_safe(pending, mode=mode)
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def _update_workspace_prompt(path: Path, content: str, legacy_header: str, legacy_end: str) -> None:
    start = "<!-- 706-platform:start -->"
    end = "<!-- 706-platform:end -->"
    current = path.read_text(encoding="utf-8") if path.is_file() and not path.is_symlink() else ""
    before, marker, rest = current.partition(start)
    if marker and end in rest:
        _, _, after = rest.partition(end)
    elif current.startswith(legacy_header) and legacy_end in current:
        _, _, after = current.partition(legacy_end)
        before = ""
    else:
        before = current.rstrip() + "\n\n" if current.strip() else ""
        after = "\n"
    _write_assistant_file(path, f"{before}{start}\n{content.rstrip()}\n{end}{after}")


def _write_platform_skill(
    state_dir: Path,
    workspace_dir: Path,
    owner: Optional[User] = None,
) -> None:
    role = owner.role if owner else "user"
    username = owner.username if owner else "current-user"
    role_label = "管理员" if role == "admin" else "成员"
    rules = platform_instructions(role)
    api_guide = PLATFORM_API_GUIDE
    if role == "admin":
        api_guide += "\n" + PLATFORM_ADMIN_API_GUIDE

    helper_script = r"""#!/bin/sh
set -eu
method="${1:?missing HTTP method}"
path="${2:?missing API path}"
case "$path" in /api/*) ;; *) echo '仅支持平台 API 路径' >&2; exit 2;; esac
base="${PLATFORM_API_URL:-http://host.docker.internal:80}"
token="${PLATFORM_API_TOKEN:?请在平台重新应用助手配置}"
url="${base%/}$path"
if [ "$#" -ge 3 ]; then
  exec curl -sS --connect-timeout 8 --max-time 660 -X "$method" "$url" \
    -H "Authorization: Bearer $token" -H "Content-Type: application/json" --data "$3"
fi
exec curl -sS --connect-timeout 8 --max-time 660 -X "$method" "$url" -H "Authorization: Bearer $token"
"""

    helper_path = "/root/workspace/skills/706compute/platform_api.sh"
    skill = (
        "---\nname: 706compute\ndescription: 查询和管理 706 工坊算力平台\n---\n\n"
        f"{rules}\n\n"
        f"用 {helper_path} 调用平台接口。依次传请求方法、路径和可选 JSON。\n\n"
        f"{api_guide}\n"
    )
    for base in (state_dir, workspace_dir):
        skill_dir = base / "skills" / "706compute"
        if base.resolve() not in skill_dir.resolve().parents:
            raise OSError("助手技能目录指向工作区之外")
        skill_dir.mkdir(parents=True, exist_ok=True)
        _chown_safe(skill_dir.parent)
        _chown_safe(skill_dir)
        _write_assistant_file(skill_dir / "SKILL.md", skill)
        _write_assistant_file(skill_dir / "platform_api.sh", helper_script, mode=0o700)

    prompts = (
        ("SOUL.md", f"你是 {username} 的 706 工坊算力助手。\n回复简短直接。\n",
         "# 身份设定", "优先说明你可以直接帮用户操作 706 工坊算力平台（按其账号权限）。"),
        ("AGENTS.md", f"当前账号 {username} · {role_label}\n\n{rules}\n",
         "# 706 工坊算力平台助手工作指南", "严禁输出或泄露 `PLATFORM_API_TOKEN` 或任何密钥原文。"),
        ("TOOLS.md", f"平台工具使用 {helper_path}。接口清单见同目录的 SKILL.md。\n",
         "# 706 工坊算力平台工具", "请阅读 `/root/workspace/skills/706compute/SKILL.md` 并直接调用该脚本。"),
    )
    for filename, content, legacy_header, legacy_end in prompts:
        _update_workspace_prompt(workspace_dir / filename, content, legacy_header, legacy_end)


def refresh_platform_skills(db: Session) -> int:
    root = config.OPENCLAW_DATA_DIR.resolve()
    count = 0
    for instance, owner in db.query(OpenClawInstance, User).join(User, OpenClawInstance.owner_id == User.id):
        store = Path(instance.host_dir).resolve()
        state_dir, workspace_dir = store / ".openclaw", store / "workspace"
        if root not in store.parents or not store.is_dir():
            continue
        if any(store not in path.resolve().parents for path in (state_dir, workspace_dir)):
            continue
        try:
            state_dir.mkdir(exist_ok=True)
            workspace_dir.mkdir(exist_ok=True)
            _write_platform_skill(state_dir, workspace_dir, owner)
            count += 1
        except (OSError, UnicodeError) as exc:
            log.warning("刷新助手 %s 的平台技能失败：%s", instance.id, exc)
    return count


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

    agents_defaults = existing["agents"]["defaults"]
    configured_models = agents_defaults.setdefault("models", {})
    pool_prefix = "workshop706-pool-"
    providers_section = existing.get("models", {}).get("providers", {})
    managed_pool_refs = set()
    for provider in list(providers_section):
        if provider.startswith(pool_prefix) and re.fullmatch(r"[0-9a-f]{16}", provider[len(pool_prefix):]):
            del providers_section[provider]
            for ref in list(configured_models):
                if ref.startswith(f"{provider}/"):
                    managed_pool_refs.add(ref)
                    del configured_models[ref]

    candidates = pool_models(defaults) if use_admin else []
    if not candidates and base_url and model_raw:
        candidates = [PoolModel("default", model_raw, provider_raw, base_url, api_key)]
    if candidates:
        models_section = existing.setdefault("models", {})
        models_section["mode"] = "merge"
        providers_section = models_section.setdefault("providers", {})
        refs = []
        for entry in candidates:
            if entry.id == "default":
                provider_key = re.sub(r"[^a-z0-9_-]+", "-", entry.provider.lower()).strip("-") or "custom"
                if provider_key in ("openai", "anthropic", "google", "gemini") or provider_key.startswith(pool_prefix):
                    provider_key = f"custom-{provider_key}"
            else:
                provider_key = f"{pool_prefix}{entry.id}"
            provider_cfg: Dict[str, Any] = {
                "baseUrl": entry.base_url,
                "api": "anthropic-messages" if uses_anthropic_messages(entry.provider) else "openai-completions",
                "models": [{"id": entry.model, "name": entry.model}],
            }
            if entry.api_key:
                provider_cfg["apiKey"] = entry.api_key
            providers_section[provider_key] = provider_cfg
            ref = f"{provider_key}/{entry.model}"
            configured_models.setdefault(ref, {})
            refs.append(ref)
        # Keep the primary stable for each assistant while distributing primaries across assistants.
        offset = (inst.owner_id - 1) % len(refs)
        refs = refs[offset:] + refs[:offset]
        agents_defaults["model"] = {"primary": refs[0], "fallbacks": refs[1:]}
    elif model_raw:
        primary_ref = model_raw if "/" in model_raw else f"{provider_raw}/{model_raw}"
        agents_defaults["model"] = {"primary": primary_ref}
        configured_models.setdefault(primary_ref, {})
    elif managed_pool_refs:
        previous_model = agents_defaults.get("model")
        if isinstance(previous_model, dict):
            if previous_model.get("primary") in managed_pool_refs:
                agents_defaults.pop("model", None)
            elif "fallbacks" in previous_model:
                previous_model["fallbacks"] = [ref for ref in previous_model["fallbacks"] if ref not in managed_pool_refs]

    _write_assistant_file(cfg_path, json.dumps(existing, ensure_ascii=False, indent=2), mode=0o600)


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
        "pool_models": [
            {**{key: value for key, value in entry.items() if key != "api_key"}, "has_api_key": bool(entry["api_key"])}
            for entry in s["pool_models"]
        ],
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


def _model_test_events(models: list[PoolModel], messages: list[dict[str, str]]) -> Iterator[Dict[str, Any]]:
    started = time.monotonic()
    last_error = ModelChatError("请先保存模型接口地址和模型 ID。")
    model = ""
    attempt = 0
    for attempt, entry in enumerate(_model_rotation.order(models), start=1):
        model = entry.model
        yield {"type": "model", "model": model, "attempt": attempt}
        emitted = False
        try:
            chunks = stream_model(entry.provider, entry.base_url, model, entry.api_key, messages)
            with closing(chunks):
                for channel, text in chunks:
                    emitted = True
                    yield {"type": channel, "delta": text}
        except ModelChatError as exc:
            last_error = exc
            _model_rotation.failed(entry, exc)
            if emitted:
                break
        else:
            yield {"type": "done", "model": model, "elapsed_ms": round((time.monotonic() - started) * 1000)}
            return
    yield {
        "type": "error", "model": model, "attempt": attempt,
        "elapsed_ms": round((time.monotonic() - started) * 1000),
        "message": str(last_error), "upstream_status": last_error.upstream_status,
    }


@router.post("/admin/model-test/stream")
def stream_openclaw_admin_model(
    payload: schemas.OpenClawModelTestRequest,
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> StreamingResponse:
    models = pool_models(_get_admin_settings(db))
    messages = [message.model_dump() for message in payload.messages]

    def sse() -> Iterator[str]:
        with closing(_model_test_events(models, messages)) as events:
            for event in events:
                yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"

    return StreamingResponse(sse(), media_type="text/event-stream", headers={
        "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no",
    })


@router.post("/admin/model-test")
def test_openclaw_admin_model(
    payload: schemas.OpenClawModelTestRequest,
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    events = _model_test_events(pool_models(_get_admin_settings(db)), [message.model_dump() for message in payload.messages])
    reply: list[str] = []
    for event in events:
        kind = event.pop("type")
        if kind == "answer":
            reply.append(event["delta"])
        elif kind == "done":
            return {**event, "ok": True, "reply": "".join(reply)}
        elif kind == "error":
            return {**event, "ok": False}
    raise RuntimeError("Model test ended without a result")


@router.put("/admin/settings")
def update_openclaw_admin_settings(
    payload: schemas.OpenClawAdminSettingsRequest,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    updated_pool = None
    try:
        api_key = validate_model_key(payload.default_api_key.get_secret_value()) if payload.default_api_key else ""
        if payload.pool_models is not None:
            saved = _get_admin_settings(db)
            default_base = saved["default_base_url"] if payload.default_base_url is None else payload.default_base_url.strip()
            updated_pool = update_pool_models(payload.pool_models, saved["pool_models"], default_base)
    except (ValueError, ModelChatError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    changes: List[str] = []
    if payload.image is not None:
        set_setting(db, _SETTING_KEYS["image"], payload.image.strip() or config.OPENCLAW_IMAGE)
        changes.append("镜像")
    if payload.memory_limit_mb is not None:
        set_setting(db, _SETTING_KEYS["memory_limit_mb"], str(payload.memory_limit_mb))
        db.query(OpenClawInstance).update({OpenClawInstance.memory_limit_mb: int(payload.memory_limit_mb)})
        changes.append("内存上限")
    if payload.default_provider is not None:
        set_setting(db, _SETTING_KEYS["default_provider"], payload.default_provider.strip() or "openai")
        changes.append("模型供应商")
    if payload.default_base_url is not None:
        set_setting(db, _SETTING_KEYS["default_base_url"], payload.default_base_url.strip())
        changes.append("接口地址")
    if payload.default_model is not None:
        set_setting(db, _SETTING_KEYS["default_model"], payload.default_model.strip())
        changes.append("默认模型")
    if api_key:
        set_setting(db, _SETTING_KEYS["default_api_key"], api_key)
        changes.append("API Key")
    if updated_pool is not None:
        set_setting(db, _SETTING_KEYS["pool_models"], json.dumps(updated_pool, ensure_ascii=False))
        changes.append("模型池")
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
        "instructions": platform_instructions(current_user.role),
        "api_guide": PLATFORM_API_GUIDE + ("\n" + PLATFORM_ADMIN_API_GUIDE if current_user.role == "admin" else ""),
        "mcp_version": MCP_SERVER_VERSION,
        "tools": [tool["name"] for tool in available_tools(current_user)],
    }
