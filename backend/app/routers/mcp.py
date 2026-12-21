from __future__ import annotations

import json
import secrets
from typing import Any, Dict, List

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from sqlalchemy.orm import Session

from .. import schemas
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

MCP_BASE_INSTRUCTIONS = (
    "你已通过 MCP 接入 706 工坊算力平台。"
    "1) 创建实例前先调用 get_gpus 查看当前可申请的 GPU 型号规格列表（gpu_models）。"
    "2) 创建实例统一使用 gpu_requests 按 GPU 型号与数量申请（profile_id 与单实例上限务必以 get_gpus 实时返回的 gpu_models 为准，涵盖 4GB~24GB+ 多种 GTX/RTX 30/40/50、Tesla T4、L4 等型号，支持混选；平台采用弹性共享调度，不限全平台总实例数与总张数，单实例最多不超过 max_per_instance 张），训练与推理时按所选显存容量合理设置 batch size 避免 OOM。"
    "3) 若已有 expired（14 天到期保留期）或 stopped 的同类实例，优先用 renew_instance 原地复原而非重复新建。"
    "4) 多卡实例运行训练/推理时默认充分利用全部已分配 GPU（如 torchrun --nproc_per_node=N 或 YOLO device=0,1,...），启动后用 nvidia-smi 复核各卡利用率与显存。"
    "5) 严格使用用户明确指定的数据集路径与配置文件进行训练或微调，严禁自行猜测、替换、下载或回退到默认示例数据集（如 coco128、MNIST、随机合成假数据等）；若用户未提供数据路径或路径不存在，必须先停止并向用户确认。"
    "6) 代码、权重与日志统一保存在 /data，公共数据集直接读取 /datasets；自定义训练脚本默认每步/每轮追加写入 /data/loss.jsonl 或调用 push_instance_loss 以便平台实时展示 Loss 曲线。"
    "7) 支持实例共创与零停机转移：创建者可通过 add_collaborator/approve_collaborator/remove_collaborator 管理共创成员与审批合作申请，其他成员可通过 request_collaboration 申请加入他人实例共创；转移实例使用 transfer_instance（不重启实例）。"
)

MCP_ADMIN_INSTRUCTIONS = (
    "8) 【管理员权限】当前账号为平台管理员，可跨账号管理全体成员实例、不受个人实例配额限制、可使用 transfer_instance 无停机免配额划转实例、可管理任意实例的共创成员与审批，并可调用 admin_list_users 与 admin_get_logs 查看成员配额及审计日志。"
    "对非自己名下的他人实例执行停止、重启、修改、执行命令、转移或变更共创成员前，必须先向管理员明确汇报实例名、归属人及当前运行状态并征得确认，避免误中断他人任务。"
)

MCP_USER_INSTRUCTIONS = (
    "8) 【普通成员权限】当前账号为普通成员，可管理自己名下及已加入共创的实例（查看其他未加入实例为只读）；可对他人实例发起 request_collaboration 申请合作，也可将自己名下实例通过 list_user_choices 与 transfer_instance 移交给队友（受目标成员实例配额限制）。"
)

MCP_TOOLS: List[Dict[str, Any]] = [
    {
        "name": "get_account",
        "description": "查看当前登录账号信息、角色以及实例配额（注意：max_instances 或 max_gpus 为 0 表示不限制，请直接以 max_instances_label / max_gpus_label 为准向用户汇报，不要误报为 0 配额）。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "get_gpus",
        "description": "查看当前可申请的 GPU 型号规格列表（gpu_models，含型号、显存容量与单实例最多可选张数；平台支持弹性共享调度，不限全平台总张数）。创建实例前必须先调用。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "list_instances",
        "description": "列出当前可见的算力实例，包含实例 ID、名称、状态（running/stopped/expired）、独立 IP、GPU 型号规格、租期到期时间与 14 天保留期。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "list_images",
        "description": "列出平台可用的预设及自定义镜像（包含 YOLO、PyTorch、大模型、机器人、Web 桌面等）。",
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
        "description": "创建新的 GPU 算力实例。调用前先调用 get_gpus 查看可用规格，再通过 gpu_requests 按 GPU 型号与张数申请（由平台自动调度，留空则创建纯 CPU 实例）。租期支持 1~3650 天。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "实例名（仅字母、数字、连字符），例如 yolo-train"},
                "image": {"type": "string", "description": "镜像引用（从 list_images 的 image_ref 获取）"},
                "gpu_requests": {
                    "type": "array",
                    "description": "按 GPU 型号与张数申请（profile_id 务必从 get_gpus 返回的 gpu_models 获取，如 rtx3050-6g / rtx4060-8g / rtx5070-12g / rtx5080-16g / rtx4090d-24g 等），支持混选",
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
                "duration_days": {"type": "integer", "default": 7, "minimum": 1, "maximum": 3650, "description": "租期天数，默认 7，最长 3650（10 年）"},
                "cpu_limit": {"type": "integer", "default": 0, "description": "CPU 核数上限，0 表示不限"},
                "memory_limit_gb": {"type": "integer", "default": 0, "description": "内存上限（GB），0 表示不限"},
                "shm_size_gb": {"type": "integer", "default": 0, "description": "共享内存 /dev/shm 大小（GB），0 表示默认"},
                "ssh_user": {"type": "string", "default": "root", "description": "SSH 用户名，默认 root"},
                "ssh_password": {"type": "string", "description": "SSH 密码，留空将自动生成安全随机密码"},
                "desktop_enabled": {"type": "boolean", "default": False, "description": "是否启用 Web 桌面"},
                "note": {"type": "string", "default": "", "description": "实例备注"},
            },
            "required": ["name", "image"],
            "additionalProperties": False,
        },
    },
    {
        "name": "renew_instance",
        "description": "为运行中、已停止或到期保留期（14 天内 expired）的实例续期，并可一键原地复原启动容器与 /data 数据，无需重建实例。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID（从 list_instances 获取）"},
                "days": {"type": "integer", "default": 7, "minimum": 1, "maximum": 3650, "description": "续期天数"},
                "start_after": {"type": "boolean", "default": True, "description": "续期后是否立即原地复原并启动实例"},
            },
            "required": ["instance_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "control_instance",
        "description": "启动（start）、停止（stop）或重启（restart）指定实例。",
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
        "name": "exec_in_instance",
        "description": "直接在指定实例容器内执行 Shell 命令（无需 SSH）。长耗时训练请用 nohup ... > /data/train.log 2>&1 & 后台运行；多卡实例请显式使用全部 GPU；训练任务必须严格使用用户指定的数据集路径，严禁自行猜测或使用默认示例数据集（如 coco128）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "command": {"type": "string", "description": "要在容器内执行的 bash 命令"},
                "workdir": {"type": "string", "default": "/data", "description": "工作目录，默认 /data"},
                "timeout": {"type": "integer", "default": 60, "minimum": 1, "maximum": 600, "description": "超时秒数（1~600）"},
            },
            "required": ["instance_id", "command"],
            "additionalProperties": False,
        },
    },
    {
        "name": "get_instance_loss",
        "description": "读取指定实例的实时训练与验证 Loss 曲线（自动识别 YOLO results.csv、HuggingFace trainer_state.json、通用 CSV/JSONL 与 /data/loss.jsonl）。",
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
        "description": "向指定实例上报一条训练/验证 Loss 数据点，用于平台实时折线图展示。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "epoch": {"type": "number", "description": "当前 epoch（可选）"},
                "step": {"type": "number", "description": "当前 step（可选）"},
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
        "description": "获取平台所有活跃成员的简要列表（id、username、display_name、role），常用于转移实例或添加共创成员前查找目标成员 ID。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "transfer_instance",
        "description": "将实例零停机转移给另一位活跃成员（仅变更归属人，不重启容器，不中断运行中的任务）。管理员转移不受目标配额限制；执行前请确认目标成员。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "target_user_id": {"type": "integer", "description": "目标成员 ID（从 list_user_choices 或 admin_list_users 获取）"},
            },
            "required": ["instance_id", "target_user_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "add_collaborator",
        "description": "【实例共创】由实例创建者或管理员直接添加另一位活跃成员加入该实例共创（无需审批，立即生效）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "user_id": {"type": "integer", "description": "要添加的成员 ID（从 list_user_choices 或 admin_list_users 获取）"},
            },
            "required": ["instance_id", "user_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "request_collaboration",
        "description": "【实例共创】向他人创建的实例提交合作申请，待创建者或管理员同意后即可共同访问和操作该实例。",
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
        "description": "【实例共创】由实例创建者或管理员同意某位成员的合作申请，使其加入实例共创。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "target_user_id": {"type": "integer", "description": "申请人成员 ID（见 list_instances 返回的 pending_requests）"},
            },
            "required": ["instance_id", "target_user_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "remove_collaborator",
        "description": "【实例共创】移除共创成员或拒绝合作申请（创建者/管理员），或取消自己的申请/退出共创（成员本人）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "integer", "description": "实例 ID"},
                "target_user_id": {"type": "integer", "description": "要移除/拒绝的成员 ID（退出或取消申请时填自己的 user id）"},
            },
            "required": ["instance_id", "target_user_id"],
            "additionalProperties": False,
        },
    },
]

MCP_ADMIN_TOOLS: List[Dict[str, Any]] = [
    {
        "name": "admin_list_users",
        "description": "【管理员专属】查看全平台成员列表、角色、启用状态、实例/GPU 配额与当前占用情况。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "admin_get_logs",
        "description": "【管理员专属】查看平台最近操作审计日志（包含操作人、动作、目标与详情）。",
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
            "total_quota": "不限制（单实例最多不超过 max_per_instance 张）",
            "gpu_models": models,
        }
    if name == "list_instances":
        rows = instances_router.list_instances(db=db, current_user=current_user)
        return [_sanitize_instance_for_ai(r) for r in rows]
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
                "serverInfo": {"name": "706-compute", "version": "1.6.0"},
                "instructions": MCP_BASE_INSTRUCTIONS + (MCP_ADMIN_INSTRUCTIONS if current_user.role == "admin" else MCP_USER_INSTRUCTIONS),
            },
        )

    if method == "ping":
        return _jsonrpc_ok(req_id, {})

    if method == "tools/list":
        tools = MCP_TOOLS + MCP_ADMIN_TOOLS if current_user.role == "admin" else MCP_TOOLS
        return _jsonrpc_ok(req_id, {"tools": tools})

    if method == "tools/call":
        tool_name = str(params.get("name") or "")
        arguments = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        try:
            result = _dispatch_tool(tool_name, arguments, db=db, current_user=current_user)
            return _jsonrpc_ok(req_id, _tool_result(result, is_error=False))
        except HTTPException as exc:
            return _jsonrpc_ok(req_id, _tool_result(f"HTTP {exc.status_code}: {exc.detail}", is_error=True))
        except ValidationError as exc:
            return _jsonrpc_ok(req_id, _tool_result(f"参数校验失败: {exc}", is_error=True))
        except Exception as exc:
            return _jsonrpc_ok(req_id, _tool_result(f"执行失败: {exc}", is_error=True))

    return _jsonrpc_err(req_id, -32601, f"Method not found: {method}")
