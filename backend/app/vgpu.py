from __future__ import annotations

import logging
import shutil
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from fastapi import HTTPException, status
from sqlalchemy.orm import Session

from . import config
from .models import Instance, User

log = logging.getLogger("workshop706")

# 预设虚拟 GPU 规格目录（显存 -> 对应型号映射）
# 运行时会按宿主机物理 GPU 单卡最大显存自动过滤，只展示宿主机能够承载的规格。
# 在 4 × RTX 4090 D (24GB) 上会自动展示：6GB / 8GB / 12GB / 16GB / 24GB 整卡。
VGPU_PROFILES: List[Dict[str, Any]] = [
    {
        "id": "rtx3050-6g",
        "label": "RTX 3050 (6GB)",
        "short_name": "RTX 3050",
        "model_name": "NVIDIA GeForce RTX 3050 6GB",
        "memory_gb": 6,
        "memory_mb": 6144,
    },
    {
        "id": "rtx4060-8g",
        "label": "RTX 4060 (8GB)",
        "short_name": "RTX 4060",
        "model_name": "NVIDIA GeForce RTX 4060",
        "memory_gb": 8,
        "memory_mb": 8192,
    },
    {
        "id": "rtx3060-12g",
        "label": "RTX 3060 (12GB)",
        "short_name": "RTX 3060",
        "model_name": "NVIDIA GeForce RTX 3060 12GB",
        "memory_gb": 12,
        "memory_mb": 12288,
    },
    {
        "id": "rtx4060ti-16g",
        "label": "RTX 4060 Ti (16GB)",
        "short_name": "RTX 4060 Ti",
        "model_name": "NVIDIA GeForce RTX 4060 Ti 16GB",
        "memory_gb": 16,
        "memory_mb": 16384,
    },
    {
        "id": "rtx4090d-24g",
        "label": "RTX 4090 D (24GB 整卡)",
        "short_name": "RTX 4090 D",
        "model_name": "NVIDIA GeForce RTX 4090 D",
        "memory_gb": 24,
        "memory_mb": 24576,
    },
    {
        "id": "rtx5090-32g",
        "label": "RTX 5090 (32GB)",
        "short_name": "RTX 5090",
        "model_name": "NVIDIA GeForce RTX 5090",
        "memory_gb": 32,
        "memory_mb": 32768,
    },
    {
        "id": "rtx6000-48g",
        "label": "RTX 6000 Ada (48GB)",
        "short_name": "RTX 6000 Ada",
        "model_name": "NVIDIA RTX 6000 Ada Generation",
        "memory_gb": 48,
        "memory_mb": 49152,
    },
    {
        "id": "a100-80g",
        "label": "A100 (80GB)",
        "short_name": "A100 80GB",
        "model_name": "NVIDIA A100-SXM4-80GB",
        "memory_gb": 80,
        "memory_mb": 81920,
    },
]

_PROFILE_BY_ID: Dict[str, Dict[str, Any]] = {p["id"]: p for p in VGPU_PROFILES}

VGPU_CONTAINER_LIB_PATH = "/usr/local/lib/lib706vgpu.so"


def _bundled_vgpu_lib_path() -> Path:
    candidates = [
        Path("/app/vgpu/lib706vgpu.so"),
        config.BASE_DIR.parent / "vgpu" / "lib706vgpu.so",
    ]
    for path in candidates:
        if path.is_file():
            return path
    return candidates[0]


def host_vgpu_lib_target() -> Path:
    """宿主机与控制台容器同路径的 .so 位置（确保 DooD 挂载路径一致）。"""
    return config.GPU_USER_DIR / ".706_vgpu" / "lib706vgpu.so"


def ensure_vgpu_lib_synced() -> str:
    """启动时将内置编译好的 lib706vgpu.so 同步到宿主机共享路径。"""
    src = _bundled_vgpu_lib_path()
    dst = host_vgpu_lib_target()
    if not src.is_file():
        if dst.is_file():
            return str(dst)
        log.info("未发现内置 lib706vgpu.so（%s），vGPU 显存切分库暂未启用", src)
        return ""
    try:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        dst.chmod(0o644)
        log.info("已同步 vGPU 拦截库到 %s", dst)
        return str(dst)
    except OSError as exc:
        log.warning("同步 lib706vgpu.so 失败：%s", exc)
        return str(dst) if dst.is_file() else ""


def host_vgpu_lib_path() -> str:
    dst = host_vgpu_lib_target()
    return str(dst) if dst.is_file() else ""


def physical_gpu_capacity_gb(gpu: Dict[str, Any]) -> int:
    """将 nvidia-smi 的 memory_total (MiB) 规范化为整 GB（如 24564 MiB -> 24 GB）。"""
    mem_mb = int(gpu.get("memory_total") or 0)
    if mem_mb <= 0:
        return 0
    return max(1, int(round(mem_mb / 1024.0)))


def compute_gpu_memory_state(
    db: Session,
    gpus: List[Dict[str, Any]],
    exclude_instance_id: Optional[int] = None,
) -> Dict[int, Dict[str, Any]]:
    """计算每张物理卡的总显存、已分配显存、剩余可分配显存及切片明细。"""
    state: Dict[int, Dict[str, Any]] = {}
    for gpu in gpus:
        idx = int(gpu["index"])
        total_gb = physical_gpu_capacity_gb(gpu)
        state[idx] = {
            "index": idx,
            "name": str(gpu.get("name") or f"GPU {idx}"),
            "total_gb": total_gb,
            "allocated_gb": 0,
            "free_gb": total_gb,
            "exclusive": False,
            "slices": [],
        }

    rows = (
        db.query(Instance, User)
        .join(User, Instance.owner_id == User.id)
        .filter(Instance.status.in_(["running", "initializing"]))
        .all()
    )
    for inst, owner in rows:
        if exclude_instance_id is not None and inst.id == exclude_instance_id:
            continue
        allocs = inst.gpu_allocations if isinstance(inst.gpu_allocations, list) else []
        if allocs:
            for item in allocs:
                if not isinstance(item, dict):
                    continue
                phys_id = item.get("physical_gpu_id")
                if phys_id is None or int(phys_id) not in state:
                    continue
                phys_id = int(phys_id)
                mem_gb = max(1, int(item.get("memory_gb") or 0))
                slot = state[phys_id]
                slot["allocated_gb"] = min(slot["total_gb"], slot["allocated_gb"] + mem_gb)
                slot["free_gb"] = max(0, slot["total_gb"] - slot["allocated_gb"])
                if mem_gb >= slot["total_gb"]:
                    slot["exclusive"] = True
                slot["slices"].append(
                    {
                        "instance_id": inst.id,
                        "instance": inst.name,
                        "username": owner.username,
                        "display_name": owner.display_name or "",
                        "profile_id": str(item.get("profile_id") or ""),
                        "model_name": str(item.get("model_name") or slot["name"]),
                        "memory_gb": mem_gb,
                    }
                )
        else:
            # 兼容旧版未带 gpu_allocations 的实例
            for gpu_id in inst.gpu_ids or []:
                if gpu_id not in state:
                    continue
                slot = state[gpu_id]
                if not inst.gpu_shared:
                    slot["allocated_gb"] = slot["total_gb"]
                    slot["free_gb"] = 0
                    slot["exclusive"] = True
                    slot["slices"].append(
                        {
                            "instance_id": inst.id,
                            "instance": inst.name,
                            "username": owner.username,
                            "display_name": owner.display_name or "",
                            "profile_id": "legacy-full",
                            "model_name": slot["name"],
                            "memory_gb": slot["total_gb"],
                        }
                    )
    return state


def available_profiles(
    db: Session,
    gpus: List[Dict[str, Any]],
    exclude_instance_id: Optional[int] = None,
) -> List[Dict[str, Any]]:
    """返回宿主机当前支持的全部虚拟 GPU 规格及实时剩余可分配数量。"""
    if not gpus:
        return []
    state = compute_gpu_memory_state(db, gpus, exclude_instance_id=exclude_instance_id)
    max_phys_gb = max((s["total_gb"] for s in state.values()), default=0)
    primary_host_name = str(gpus[0].get("name") or "NVIDIA GPU")
    result: List[Dict[str, Any]] = []

    for profile in VGPU_PROFILES:
        mem_gb = int(profile["memory_gb"])
        if mem_gb > max_phys_gb:
            continue
        is_full = mem_gb == max_phys_gb
        model_name = primary_host_name if is_full else profile["model_name"]
        label = (
            f"{primary_host_name.replace('NVIDIA GeForce ', '').replace('NVIDIA ', '')} ({mem_gb}GB 整卡)"
            if is_full
            else profile["label"]
        )
        # 单个实例最多可分配张数（每张切片落在不同物理卡）
        max_for_instance = sum(
            1 for s in state.values() if not s["exclusive"] and s["free_gb"] >= mem_gb
        )
        # 全宿主机还能切出多少张该规格（可跨多实例共享同一物理卡）
        total_slices_available = sum(
            (s["free_gb"] // mem_gb) for s in state.values() if not s["exclusive"] and s["free_gb"] >= mem_gb
        )
        result.append(
            {
                "id": profile["id"],
                "label": label,
                "short_name": (
                    primary_host_name.replace("NVIDIA GeForce ", "").replace("NVIDIA ", "")
                    if is_full
                    else profile["short_name"]
                ),
                "model_name": model_name,
                "memory_gb": mem_gb,
                "memory_mb": int(profile["memory_mb"]),
                "is_full_card": is_full,
                "max_count_for_instance": max_for_instance,
                "total_slices_available": total_slices_available,
            }
        )
    return result


def plan_vgpu_allocations(
    db: Session,
    gpus: List[Dict[str, Any]],
    gpu_requests: List[Dict[str, Any]],
    exclude_instance_id: Optional[int] = None,
) -> Tuple[List[Dict[str, Any]], List[int], bool]:
    """根据用户选择的 GPU 型号与数量，使用 Best-Fit Decreasing 自动分配到物理卡。

    返回: (allocations, physical_gpu_ids, gpu_shared)
    """
    if not gpu_requests:
        return [], [], False
    if not gpus:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="未读取到宿主机 GPU 信息",
        )

    state = compute_gpu_memory_state(db, gpus, exclude_instance_id=exclude_instance_id)
    max_phys_gb = max((s["total_gb"] for s in state.values()), default=0)
    primary_host_name = str(gpus[0].get("name") or "NVIDIA GPU")

    # 展开所有单张切片请求
    wanted: List[Dict[str, Any]] = []
    for req in gpu_requests:
        pid = str(req.get("profile_id") or "").strip()
        cnt = int(req.get("count") or 0)
        if cnt <= 0:
            continue
        profile = _PROFILE_BY_ID.get(pid)
        if profile is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"不支持的 GPU 型号规格：{pid}",
            )
        mem_gb = int(profile["memory_gb"])
        if mem_gb > max_phys_gb:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"所选规格 {profile['label']} 超过宿主机单卡最大显存（{max_phys_gb} GB）",
            )
        is_full = mem_gb == max_phys_gb
        model_name = primary_host_name if is_full else profile["model_name"]
        for _ in range(cnt):
            wanted.append(
                {
                    "profile_id": pid,
                    "model_name": model_name,
                    "memory_gb": mem_gb,
                    "memory_mb": int(profile["memory_mb"]),
                    "is_full_card": is_full,
                }
            )

    if not wanted:
        return [], [], False

    if len(wanted) > len(gpus):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"单个实例最多分配 {len(gpus)} 张 GPU（不能超过宿主机物理卡总数 {len(gpus)} 张）",
        )

    total_wanted_gb = sum(w["memory_gb"] for w in wanted)
    total_free_gb = sum(s["free_gb"] for s in state.values() if not s["exclusive"])
    if total_wanted_gb > total_free_gb:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"宿主机剩余显存不足（需要 {total_wanted_gb} GB，当前剩余可分配 {total_free_gb} GB）",
        )

    # Best-Fit Decreasing：先放显存大的，每张切片优先落到“刚好能装下且剩余显存最少”的物理卡，减少碎片
    wanted.sort(key=lambda x: x["memory_gb"], reverse=True)
    used_phys_in_this_instance: set[int] = set()
    allocations: List[Dict[str, Any]] = []

    for item in wanted:
        mem_gb = item["memory_gb"]
        candidates = [
            s
            for idx, s in state.items()
            if idx not in used_phys_in_this_instance
            and not s["exclusive"]
            and s["free_gb"] >= mem_gb
        ]
        if not candidates:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"宿主机剩余物理卡无法容纳 {item['model_name']} ({mem_gb} GB)，请减少张数或改选更小显存规格",
            )
        # Best-Fit：free_gb 最小优先（同为整卡或剩余相同时按卡号升序）
        candidates.sort(key=lambda s: (s["free_gb"], s["index"]))
        chosen = candidates[0]
        chosen["free_gb"] -= mem_gb
        chosen["allocated_gb"] += mem_gb
        used_phys_in_this_instance.add(chosen["index"])
        allocations.append(
            {
                "physical_gpu_id": chosen["index"],
                "profile_id": item["profile_id"],
                "model_name": item["model_name"],
                "memory_gb": mem_gb,
                "memory_mb": item["memory_mb"],
            }
        )

    # 按物理卡编号升序排列，保证与 NVIDIA_VISIBLE_DEVICES 顺序一一对应
    allocations.sort(key=lambda a: a["physical_gpu_id"])
    gpu_ids = [int(a["physical_gpu_id"]) for a in allocations]
    # 只要不是全部独占整卡，就标记 gpu_shared=True 允许同物理卡上再切分给其他实例
    all_full = all(
        a["memory_gb"] >= state[a["physical_gpu_id"]]["total_gb"] for a in allocations
    )
    return allocations, gpu_ids, (not all_full)


def check_existing_allocations_fit(
    db: Session,
    gpus: List[Dict[str, Any]],
    allocations: List[Dict[str, Any]],
    exclude_instance_id: Optional[int] = None,
) -> Optional[str]:
    """启动已停止的 vGPU 实例前，校验其绑定的物理卡是否仍有足够剩余显存。"""
    if not allocations:
        return None
    state = compute_gpu_memory_state(db, gpus, exclude_instance_id=exclude_instance_id)
    for item in allocations:
        phys_id = int(item.get("physical_gpu_id", -1))
        mem_gb = int(item.get("memory_gb") or 0)
        slot = state.get(phys_id)
        if slot is None:
            return f"物理 GPU {phys_id} 不存在"
        if slot["exclusive"] or slot["free_gb"] < mem_gb:
            return f"物理 GPU {phys_id} 当前剩余显存不足（需要 {mem_gb} GB，剩余 {slot['free_gb']} GB）"
    return None


def build_vgpu_specs_env(allocations: List[Dict[str, Any]]) -> str:
    """生成容器环境变量 VGPU_SPECS（格式: ModelName0:MemMiB0;ModelName1:MemMiB1）。"""
    if not allocations:
        return ""
    parts: List[str] = []
    for item in allocations:
        if not isinstance(item, dict):
            continue
        name = str(item.get("model_name") or "").replace(";", " ").replace(":", " ").strip()
        mem_mb = int(item.get("memory_mb") or 0)
        if mem_mb <= 0 and item.get("memory_gb"):
            mem_mb = int(item["memory_gb"]) * 1024
        if name and mem_mb > 0:
            parts.append(f"{name}:{mem_mb}")
    return ";".join(parts)


def format_vgpu_summary(allocations: List[Dict[str, Any]]) -> str:
    """将 gpu_allocations 格式化为易读摘要，如 '2× RTX 3060 (12GB)'。"""
    if not allocations:
        return ""
    counts: Dict[str, int] = {}
    order: List[str] = []
    for item in allocations:
        if not isinstance(item, dict):
            continue
        model = str(item.get("model_name") or "GPU")
        short = model.replace("NVIDIA GeForce ", "").replace("NVIDIA ", "").strip()
        mem_gb = int(item.get("memory_gb") or 0)
        key = f"{short} ({mem_gb}GB)" if mem_gb > 0 and f"{mem_gb}GB" not in short.upper() else short
        if key not in counts:
            counts[key] = 0
            order.append(key)
        counts[key] += 1
    return " + ".join(f"{counts[k]}× {k}" for k in order)
