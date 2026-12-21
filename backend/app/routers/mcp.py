from __future__ import annotations

import json
import secrets
from typing import Any, Dict, List

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .. import schemas
from ..assistant import platform_instructions
from ..auth import get_current_user
from ..database import get_db
from ..models import User
from ..serializers import user_out
from . import gpus as gpus_router
from . import images as images_router
from . import instances as instances_router
from . import misc as misc_router
from . import users as users_router

router = APIRouter(tags=["mcp"])

MCP_PROTOCOL_VERSION = "2025-03-26"

MCP_SERVER_VERSION = "1.8.0"

MCP_TOOLS: List[Dict[str, Any]] = [
    {
        "name": "get_account",
        "description": "查看账号、角色和配额。展示配额时以 label 字段为准。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "get_gpus",
        "description": "查询可申请的 GPU 规格、显存和单实例上限。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "list_instances",
        "description": "列出可见实例、运行方式、状态、GPU 规格和租期。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "list_collaboration_requests",
        "description": "查看收到和发出的合作申请，包括申请人、备注和时间。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "cancel_collaboration_request",
        "description": "撤回本人尚未审批的合作申请。",
        "inputSchema": {
            "type": "object", "properties": {"instance_id": {"type": "integer"}},
            "required": ["instance_id"], "additionalProperties": False,
        },
    },
    {
        "name": "list_images",
        "description": "查询镜像、运行方式和可用状态。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "scope": {
                    "type": "string",
                    "enum": ["all", "public", "private", "mine"],
                    "default": "all",
                    "description": "镜像范围过滤，默认 all。",
                }
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "create_instance",
        "description": "创建 Linux 实例。使用 gpu_requests 申请 GPU。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "实例名，支持字母、数字和连字符"},
                "image": {"type": "string", "description": "list_images 返回的 image_ref"},
                "gpu_requests": {
                    "type": "array",
                    "description": "Linux GPU 申请列表，profile_id 以 get_gpus 返回为准",
                    "items": {
                        "type": "object",
                        "properties": {
                            "profile_id": {"type": "string", "description": "GPU 规格 ID"},
                            "count": {"type": "integer", "minimum": 1, "maximum": 32, "description": "申请张数"},
                        },
                        "required": ["profile_id", "count"],
                        "additionalProperties": False,
                    },
                },
                "duration_days": {"type": "integer", "default": 7, "minimum": 1, "maximum": 3650, "description": "租期天数"},
                "cpu_limit": {"type": "integer", "default": 0, "description": "CPU 核数上限，0 表示不限"},
                "memory_limit_gb": {"type": "integer", "default": 0, "description": "内存上限，单位 GB，0 表示不限"},
                "shm_size_gb": {"type": "integer", "default": 0, "description": "共享内存，单位 GB，0 使用默认值"},
                "ssh_user": {"type": "string", "default": "root", "description": "SSH 用户名"},
                "ssh_password": {"type": "string", "description": "省略时自动生成 SSH 密码"},
                "desktop_enabled": {"type": "boolean", "default": False, "description": "是否启用 Web 桌面"},
                "note": {"type": "string", "default": "", "description": "实例备注"},
            },
            "required": ["name", "image"],
            "additionalProperties": False,
        },
    },
    {
        "name": "renew_instance",
        "description": "续期并按需恢复已停止或到期保留的实例。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "days": {"type": "integer", "default": 7, "minimum": 1, "maximum": 3650, "description": "续期天数"},
                "start_after": {"type": "boolean", "default": True, "description": "续期后是否立即原地复原并启动实例"},
            },
            "required": ["instance_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "control_instance",
        "description": "启动、停止或重启实例。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "action": {"type": "string", "enum": ["start", "stop", "restart"], "description": "控制动作"},
            },
            "required": ["instance_id", "action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "get_instance_services",
        "description": "查看 Linux 实例内已注册的服务和运行状态。指定服务名并启用 logs 可查看最近日志。",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "name": {"type": "string", "pattern": schemas.INSTANCE_SERVICE_NAME_PATTERN},
                "logs": {"type": "boolean", "default": False, "description": "需要服务名"},
            },
            "required": ["instance_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "manage_instance_service",
        "description": "以实例 SSH 账号注册开机自启或管理服务进程。enable 注册自启，start 立即运行，disable 取消自启，stop 停止进程。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "action": {"type": "string", "enum": ["enable", "disable", "start", "stop", "restart"]},
                "name": {"type": "string", "pattern": schemas.INSTANCE_SERVICE_NAME_PATTERN},
                "command": {
                    "type": "array", "items": {"type": "string", "maxLength": 4096}, "maxItems": 64,
                    "description": "仅 enable 使用。依次传入前台程序和参数，每个参数单独一项。",
                },
                "workdir": {"type": "string", "default": "/data", "description": "注册服务时使用的工作目录"},
            },
            "required": ["instance_id", "action", "name"],
            "additionalProperties": False,
        },
    },
    {
        "name": "exec_in_instance",
        "description": "以 Linux 实例的 SSH 账号执行已授权的 Bash 命令。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "command": {"type": "string", "description": "要在容器内执行的 bash 命令"},
                "workdir": {"type": "string", "default": "/data", "description": "工作目录，默认 /data"},
                "timeout": {"type": "integer", "default": 60, "minimum": 1, "maximum": 600, "description": "超时秒数"},
            },
            "required": ["instance_id", "command"],
            "additionalProperties": False,
        },
    },
    {
        "name": "get_instance_loss",
        "description": "读取指定实例的训练 Loss。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "source": {"type": "string", "default": "", "description": "可选，指定具体数据源 ID，留空自动选择最新"},
            },
            "required": ["instance_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "push_instance_loss",
        "description": "追加指定实例的训练 Loss。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "epoch": {"type": "number", "description": "训练轮次"},
                "step": {"type": "number", "description": "训练步数"},
                "train_loss": {"type": "number", "description": "训练 Loss 值"},
                "val_loss": {"type": "number", "description": "验证 Loss 值"},
                "reset": {"type": "boolean", "default": False, "description": "是否清空之前的 API 上报曲线重新开始"},
            },
            "required": ["instance_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "list_user_choices",
        "description": "查询可邀请或接收实例转移的成员。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "transfer_instance",
        "description": "转移实例并保留运行状态与数据。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "target_user_id": {"type": "integer", "description": "目标成员 ID"},
            },
            "required": ["instance_id", "target_user_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "add_collaborator",
        "description": "添加共创成员。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "user_id": {"type": "integer", "description": "要添加的成员 ID"},
            },
            "required": ["instance_id", "user_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "request_collaboration",
        "description": "向实例创建者提交合作申请。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "目标实例 ID"},
                "note": {"type": "string", "default": "", "description": "可选，申请合作的简要说明"},
            },
            "required": ["instance_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "approve_collaborator",
        "description": "同意指定成员的合作申请。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "target_user_id": {"type": "integer", "description": "list_collaboration_requests 返回的申请人 ID"},
            },
            "required": ["instance_id", "target_user_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "remove_collaborator",
        "description": "拒绝申请、移除成员或退出共创。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "target_user_id": {"type": "integer", "description": "要拒绝或移除的成员 ID，退出时使用本人 ID"},
            },
            "required": ["instance_id", "target_user_id"],
            "additionalProperties": False,
        },
    },
]

MCP_ADMIN_TOOLS: List[Dict[str, Any]] = [
    {
        "name": "admin_list_users",
        "description": "查看成员与配额。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "admin_get_logs",
        "description": "查看平台操作日志。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "limit": {"type": "integer", "default": 30, "minimum": 1, "maximum": 200, "description": "返回条数，默认 30，最多 200"},
            },
            "additionalProperties": False,
        },
    },
]


def _jsonrpc_ok(req_id: Any, result: Any) -> JSONResponse:
    return JSONResponse({"jsonrpc": "2.0", "id": req_id, "result": result})


def available_tools(user: User) -> List[Dict[str, Any]]:
    return MCP_TOOLS + MCP_ADMIN_TOOLS if user.role == "admin" else MCP_TOOLS


def _jsonrpc_err(req_id: Any, code: int, message: str) -> JSONResponse:
    return JSONResponse({"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}})


def _tool_result(data: Any, is_error: bool = False) -> Dict[str, Any]:
    text = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False, indent=2, default=str)
    return {
        "content": [{"type": "text", "text": text}],
        "isError": is_error,
    }


def _sanitize_instance_for_ai(item: Any) -> Any:
    """移除宿主机路径、物理卡号与共享/切分内部字段，仅保留实例自身可见的 GPU 型号信息。"""
    if not isinstance(item, dict):
        return item
    clean = dict(item)
    allocs = clean.pop("gpu_allocations", None) or []
    gpu_ids = clean.pop("gpu_ids", None) or []
    clean.pop("gpu_shared", None)
    clean.pop("host_dir", None)
    clean["gpu_count"] = len(gpu_ids) if isinstance(gpu_ids, list) else len(allocs)
    if isinstance(allocs, list) and allocs:
        clean["gpus"] = [
            {
                "index": idx,
                "model_name": str(a.get("model_name") or ""),
                "memory_gb": int(a.get("memory_gb") or 0),
            }
            for idx, a in enumerate(allocs)
            if isinstance(a, dict)
        ]
    return clean


def _dispatch_tool(name: str, args: Dict[str, Any], db: Session, current_user: User) -> Any:
    if name == "get_account":
        return user_out(current_user)
    if name == "get_gpus":
        raw = gpus_router.list_gpus(db=db, current_user=current_user)
        models = [
            {
                "profile_id": p.get("id"),
                "name": p.get("short_name") or p.get("label"),
                "model_name": p.get("model_name"),
                "memory_gb": p.get("memory_gb"),
                "max_per_instance": p.get("max_count_for_instance"),
                "schedulable": True,
            }
            for p in (raw.get("vgpu_profiles") or [])
            if isinstance(p, dict)
        ]
        return {
            "available": raw.get("available", False),
            "scheduling_mode": "elastic_shared",
            "total_quota": "按单实例规格上限申请",
            "gpu_models": models,
        }
    if name == "list_instances":
        rows = instances_router.list_instances(db=db, current_user=current_user)
        return [_sanitize_instance_for_ai(r) for r in rows]
    if name == "list_collaboration_requests":
        return instances_router.list_collaboration_requests(current_user=current_user, db=db)
    if name == "cancel_collaboration_request":
        return _sanitize_instance_for_ai(instances_router.cancel_collaboration_request(
            instance_id=int(args["instance_id"]), current_user=current_user, db=db,
        ))
    if name == "list_images":
        scope = str(args.get("scope") or "all")
        return images_router.list_images(scope=scope, db=db, current_user=current_user)
    if name == "create_instance":
        raw = dict(args)
        if not raw.get("ssh_password"):
            raw["ssh_password"] = f"706-{secrets.token_urlsafe(9)}"
        payload = schemas.CreateInstanceRequest(**raw)
        return _sanitize_instance_for_ai(
            instances_router.create_instance(payload=payload, db=db, current_user=current_user)
        )
    if name == "renew_instance":
        inst_id = int(args["instance_id"])
        payload = schemas.RenewInstanceRequest(
            days=int(args.get("days", 7)),
            start_after=bool(args.get("start_after", True)),
        )
        return _sanitize_instance_for_ai(
            instances_router.renew_instance(instance_id=inst_id, payload=payload, db=db, current_user=current_user)
        )
    if name == "control_instance":
        inst_id = int(args["instance_id"])
        action = str(args.get("action") or "")
        if action == "start":
            return _sanitize_instance_for_ai(
                instances_router.start_instance(instance_id=inst_id, db=db, current_user=current_user)
            )
        if action == "stop":
            return _sanitize_instance_for_ai(
                instances_router.stop_instance(instance_id=inst_id, db=db, current_user=current_user)
            )
        if action == "restart":
            return _sanitize_instance_for_ai(
                instances_router.restart_instance(instance_id=inst_id, db=db, current_user=current_user)
            )
        raise HTTPException(status_code=400, detail=f"不支持的操作: {action}")
    if name == "get_instance_services":
        lookup = schemas.InstanceServiceQuery(name=args.get("name"), logs=args.get("logs", False))
        return instances_router.get_instance_services(
            instance_id=int(args["instance_id"]), name=lookup.name, logs=lookup.logs, current_user=current_user, db=db,
        )
    if name == "manage_instance_service":
        payload = schemas.InstanceServiceRequest(**{key: value for key, value in args.items() if key != "instance_id"})
        return instances_router.manage_instance_service(
            instance_id=int(args["instance_id"]), payload=payload, current_user=current_user, db=db,
        )
    if name == "exec_in_instance":
        inst_id = int(args["instance_id"])
        payload = schemas.ExecInstanceRequest(
            command=str(args["command"]),
            workdir=str(args.get("workdir") or "/data"),
            timeout=int(args.get("timeout", 60)),
        )
        return instances_router.exec_in_instance(instance_id=inst_id, payload=payload, db=db, current_user=current_user)
    if name == "get_instance_loss":
        inst_id = int(args["instance_id"])
        source = str(args.get("source") or "")
        return instances_router.get_instance_loss(instance_id=inst_id, source=source, current_user=current_user, db=db)
    if name == "push_instance_loss":
        inst_id = int(args["instance_id"])
        req = schemas.PushLossRequest(
            step=args.get("step"),
            epoch=args.get("epoch"),
            train_loss=args.get("train_loss"),
            val_loss=args.get("val_loss"),
            reset=bool(args.get("reset", False)),
        )
        return instances_router.push_instance_loss(instance_id=inst_id, payload=req, current_user=current_user, db=db)
    if name == "list_user_choices":
        return users_router.list_user_choices(db=db, _current_user=current_user)
    if name == "transfer_instance":
        inst_id = int(args["instance_id"])
        payload = schemas.TransferInstanceRequest(target_user_id=int(args["target_user_id"]))
        return _sanitize_instance_for_ai(
            instances_router.transfer_instance(instance_id=inst_id, payload=payload, current_user=current_user, db=db)
        )
    if name == "add_collaborator":
        inst_id = int(args["instance_id"])
        payload = schemas.AddCollaboratorRequest(user_id=int(args["user_id"]))
        return _sanitize_instance_for_ai(
            instances_router.add_collaborator(instance_id=inst_id, payload=payload, current_user=current_user, db=db)
        )
    if name == "request_collaboration":
        inst_id = int(args["instance_id"])
        payload = schemas.RequestCollaborationRequest(note=str(args.get("note") or ""))
        return _sanitize_instance_for_ai(
            instances_router.request_collaboration(instance_id=inst_id, payload=payload, current_user=current_user, db=db)
        )
    if name == "approve_collaborator":
        inst_id = int(args["instance_id"])
        target_uid = int(args["target_user_id"])
        return _sanitize_instance_for_ai(
            instances_router.approve_collaborator(instance_id=inst_id, target_user_id=target_uid, current_user=current_user, db=db)
        )
    if name == "remove_collaborator":
        inst_id = int(args["instance_id"])
        target_uid = int(args["target_user_id"])
        return _sanitize_instance_for_ai(
            instances_router.remove_collaborator(instance_id=inst_id, target_user_id=target_uid, current_user=current_user, db=db)
        )
    if name == "admin_list_users":
        if current_user.role != "admin":
            raise HTTPException(status_code=403, detail="需要管理员权限")
        return users_router.list_users(db=db, _admin=current_user)
    if name == "admin_get_logs":
        if current_user.role != "admin":
            raise HTTPException(status_code=403, detail="需要管理员权限")
        limit = max(1, min(200, int(args.get("limit", 30))))
        return misc_router.list_logs(db=db, _admin=current_user)[:limit]
    raise HTTPException(status_code=404, detail=f"未知 MCP 工具: {name}")


@router.get("/mcp", include_in_schema=False)
def mcp_info():
    return {
        "name": "706-compute",
        "protocol": "mcp-streamable-http",
        "version": MCP_PROTOCOL_VERSION,
        "server_version": MCP_SERVER_VERSION,
        "endpoint": "/mcp",
        "auth": "Authorization: Bearer <token>",
    }


@router.delete("/mcp", include_in_schema=False)
def mcp_close():
    return Response(status_code=204)


@router.post("/mcp", include_in_schema=False)
async def mcp_rpc(
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    try:
        body = await request.json()
    except Exception:
        return _jsonrpc_err(None, -32700, "Invalid JSON")

    if not isinstance(body, dict) or body.get("jsonrpc") != "2.0":
        return _jsonrpc_err(body.get("id") if isinstance(body, dict) else None, -32600, "Invalid JSON-RPC request")

    req_id = body.get("id")
    method = str(body.get("method") or "")
    params = body.get("params") if isinstance(body.get("params"), dict) else {}

    # Notifications have no id and expect 202 Accepted
    if req_id is None:
        return Response(status_code=202)

    if method == "initialize":
        client_ver = str(params.get("protocolVersion") or MCP_PROTOCOL_VERSION)
        return _jsonrpc_ok(
            req_id,
            {
                "protocolVersion": client_ver if client_ver in ("2024-11-05", "2025-03-26", "2025-06-18") else MCP_PROTOCOL_VERSION,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "706-compute", "version": MCP_SERVER_VERSION},
                "instructions": platform_instructions(current_user.role),
            },
        )

    if method == "ping":
        return _jsonrpc_ok(req_id, {})

    if method == "tools/list":
        return _jsonrpc_ok(req_id, {"tools": available_tools(current_user)})

    if method == "tools/call":
        tool_name = str(params.get("name") or "")
        arguments = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        try:
            result = await run_in_threadpool(_dispatch_tool, tool_name, arguments, db=db, current_user=current_user)
            service_error = tool_name in ("get_instance_services", "manage_instance_service") and result["exit_code"] != 0
            return _jsonrpc_ok(req_id, _tool_result(result, is_error=service_error))
        except HTTPException as exc:
            return _jsonrpc_ok(req_id, _tool_result(f"HTTP {exc.status_code}: {exc.detail}", is_error=True))
        except ValidationError as exc:
            return _jsonrpc_ok(req_id, _tool_result(f"参数校验失败: {exc}", is_error=True))
        except Exception as exc:
            return _jsonrpc_ok(req_id, _tool_result(f"执行失败: {exc}", is_error=True))

    return _jsonrpc_err(req_id, -32601, f"Method not found: {method}")
