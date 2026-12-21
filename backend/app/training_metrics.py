from __future__ import annotations

import csv
import json
import math
import os
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .models import Instance, User
from .routers.storage import safe_user_path

API_LOSS_FILENAME = ".706_loss.jsonl"
MAX_SCAN_DEPTH = 6
MAX_SCAN_DIRS = 800
MAX_FILE_BYTES = 50 * 1024 * 1024
MAX_SOURCES = 25
MAX_POINTS = 1500

_SKIP_DIRS = {
    ".git",
    "__pycache__",
    "node_modules",
    ".venv",
    "venv",
    ".conda",
    "conda",
    ".cache",
    "site-packages",
    ".ipynb_checkpoints",
}


def _to_float(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool):
        return None
    try:
        num = float(str(val).strip())
        if math.isfinite(num):
            return num
    except (TypeError, ValueError):
        pass
    return None


def _fmt_mtime(ts: float) -> str:
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S")


def _search_roots(instance: Instance, owner: Optional[User]) -> List[Tuple[str, Path]]:
    roots: List[Tuple[str, Path]] = []
    seen: set[str] = set()

    host_dir = (instance.host_dir or "").strip()
    if host_dir:
        p = Path(host_dir)
        if p.is_dir():
            key = str(p.resolve())
            seen.add(key)
            roots.append(("/data", p))

    if owner and owner.username:
        for m in instance.mounts or []:
            if not isinstance(m, dict):
                continue
            target = str(m.get("target") or "").strip() or "/mnt"
            src = str(m.get("source") or "")
            try:
                p = safe_user_path(owner.username, src)
                if p.is_dir():
                    key = str(p.resolve())
                    if key not in seen:
                        seen.add(key)
                        roots.append((target.rstrip("/") or "/", p))
            except Exception:
                continue

    return roots


def _match_candidate(filename: str) -> Optional[str]:
    lower = filename.lower()
    if lower == API_LOSS_FILENAME:
        return "jsonl"
    if lower == "results.csv":
        return "csv"
    if lower == "trainer_state.json":
        return "hf_json"
    if lower.endswith(".jsonl"):
        if any(k in lower for k in ("loss", "metric", "train", "log", "history")):
            return "jsonl"
    if lower.endswith(".csv"):
        if any(k in lower for k in ("loss", "metric", "train", "history", "results", "log")):
            return "csv"
    return None


def discover_sources(instance: Instance, owner: Optional[User]) -> List[Dict[str, Any]]:
    candidates: List[Dict[str, Any]] = []
    roots = _search_roots(instance, owner)

    for mount_prefix, root in roots:
        # 优先检查根目录下的 .706_loss.jsonl
        api_file = root / API_LOSS_FILENAME
        if api_file.is_file():
            try:
                st = api_file.stat()
                if 0 < st.st_size <= MAX_FILE_BYTES:
                    candidates.append(
                        {
                            "id": f"{mount_prefix}/{API_LOSS_FILENAME}",
                            "label": f"{mount_prefix}/{API_LOSS_FILENAME}",
                            "format": "jsonl",
                            "path": api_file,
                            "mtime": st.st_mtime,
                            "updated_at": _fmt_mtime(st.st_mtime),
                            "size": st.st_size,
                        }
                    )
            except OSError:
                pass

        visited_dirs = 0
        root_depth = len(root.parts)
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            visited_dirs += 1
            if visited_dirs > MAX_SCAN_DIRS:
                break
            cur = Path(dirpath)
            depth = len(cur.parts) - root_depth
            if depth >= MAX_SCAN_DEPTH:
                dirnames[:] = []
            else:
                dirnames[:] = [
                    d for d in dirnames if d not in _SKIP_DIRS and not d.startswith(".")
                ]

            for fname in filenames:
                if fname == API_LOSS_FILENAME:
                    continue
                fmt = _match_candidate(fname)
                if not fmt:
                    continue
                fpath = cur / fname
                try:
                    st = fpath.stat()
                except OSError:
                    continue
                if st.st_size < 10 or st.st_size > MAX_FILE_BYTES:
                    continue
                rel = fpath.relative_to(root).as_posix()
                source_id = f"{mount_prefix}/{rel}"
                candidates.append(
                    {
                        "id": source_id,
                        "label": source_id,
                        "format": fmt,
                        "path": fpath,
                        "mtime": st.st_mtime,
                        "updated_at": _fmt_mtime(st.st_mtime),
                        "size": st.st_size,
                    }
                )

    candidates.sort(key=lambda item: item["mtime"], reverse=True)
    return candidates[:MAX_SOURCES]


def _classify_csv_columns(
    headers: List[str],
) -> Tuple[Optional[str], str, List[str], List[str], Dict[str, Tuple[Optional[str], Optional[str]]]]:
    """返回 (x_col, x_label, train_cols, val_cols, sub_map[name -> (train_col, val_col)])。"""
    clean_map = {h: h.strip().lower() for h in headers}

    x_col: Optional[str] = None
    x_label = "Step"
    for candidate, label in (
        ("epoch", "Epoch"),
        ("step", "Step"),
        ("global_step", "Step"),
        ("iter", "Iter"),
        ("iteration", "Iter"),
    ):
        for orig, low in clean_map.items():
            if low == candidate:
                x_col = orig
                x_label = label
                break
        if x_col:
            break

    train_cols: List[str] = []
    val_cols: List[str] = []
    sub_train: Dict[str, str] = {}
    sub_val: Dict[str, str] = {}

    for orig, low in clean_map.items():
        if orig == x_col:
            continue
        if "loss" not in low:
            continue
        is_val = any(tok in low for tok in ("val/", "val_", "eval/", "eval_", "valid/", "valid_", "test/", "test_"))
        is_train = any(tok in low for tok in ("train/", "train_", "tr_", "training_"))

        if is_val:
            val_cols.append(orig)
            # 提取子项名，如 val/box_loss -> box_loss
            suffix = low
            for pref in ("val/", "val_", "eval/", "eval_", "valid/", "valid_", "validation_", "test/", "test_"):
                if suffix.startswith(pref):
                    suffix = suffix[len(pref):]
                    break
            if suffix and suffix != "loss":
                sub_val[suffix] = orig
        elif is_train or low == "loss":
            train_cols.append(orig)
            suffix = low
            for pref in ("train/", "train_", "tr_", "training_"):
                if suffix.startswith(pref):
                    suffix = suffix[len(pref):]
                    break
            if suffix and suffix != "loss":
                sub_train[suffix] = orig

    # 如果同时有 train_loss 和其他 train/*_loss，避免重复累加：优先只保留非汇总的子项或主项
    sub_map: Dict[str, Tuple[Optional[str], Optional[str]]] = {}
    for key in sorted(set(sub_train.keys()) | set(sub_val.keys())):
        sub_map[key] = (sub_train.get(key), sub_val.get(key))

    return x_col, x_label, train_cols, val_cols, sub_map


def _parse_csv(path: Path) -> Tuple[str, List[Dict[str, Any]], List[str]]:
    points: List[Dict[str, Any]] = []
    with path.open("r", encoding="utf-8", errors="replace", newline="") as f:
        reader = csv.DictReader(f)
        if not reader.fieldnames:
            return "Step", [], []
        headers = [h for h in reader.fieldnames if h is not None]
        x_col, x_label, train_cols, val_cols, sub_map = _classify_csv_columns(headers)
        if not train_cols and not val_cols:
            return x_label, [], []

        for idx, row in enumerate(reader, start=1):
            x_val = _to_float(row.get(x_col)) if x_col else float(idx)
            if x_val is None:
                x_val = float(idx)

            tr_vals = [_to_float(row.get(c)) for c in train_cols]
            tr_valid = [v for v in tr_vals if v is not None]
            va_vals = [_to_float(row.get(c)) for c in val_cols]
            va_valid = [v for v in va_vals if v is not None]

            train_loss = round(sum(tr_valid), 6) if tr_valid else None
            val_loss = round(sum(va_valid), 6) if va_valid else None
            if train_loss is None and val_loss is None:
                continue

            pt: Dict[str, Any] = {
                "x": int(x_val) if x_val.is_integer() else round(x_val, 4),
                "train_loss": train_loss,
                "val_loss": val_loss,
            }
            if len(sub_map) > 1:
                sub: Dict[str, List[Optional[float]]] = {}
                for k, (tc, vc) in sub_map.items():
                    tv = _to_float(row.get(tc)) if tc else None
                    vv = _to_float(row.get(vc)) if vc else None
                    if tv is not None or vv is not None:
                        sub[k] = [
                            round(tv, 6) if tv is not None else None,
                            round(vv, 6) if vv is not None else None,
                        ]
                if sub:
                    pt["sub"] = sub
            points.append(pt)

    sub_series = sorted(sub_map.keys()) if len(sub_map) > 1 else []
    return x_label, points, sub_series


def _extract_json_point(rec: Dict[str, Any], fallback_x: int) -> Optional[Tuple[str, Dict[str, Any]]]:
    if not isinstance(rec, dict):
        return None
    lower_map = {str(k).strip().lower(): v for k, v in rec.items()}

    x_label = "Step"
    x_val: Optional[float] = None
    if "step" in lower_map or "global_step" in lower_map:
        x_val = _to_float(lower_map.get("step", lower_map.get("global_step")))
        x_label = "Step"
    elif "epoch" in lower_map:
        x_val = _to_float(lower_map.get("epoch"))
        x_label = "Epoch"
    elif "iter" in lower_map or "iteration" in lower_map:
        x_val = _to_float(lower_map.get("iter", lower_map.get("iteration")))
        x_label = "Iter"
    if x_val is None:
        x_val = float(fallback_x)

    train_loss: Optional[float] = None
    for k in ("train_loss", "train/loss", "training_loss", "tr_loss", "loss"):
        if k in lower_map:
            train_loss = _to_float(lower_map[k])
            if train_loss is not None:
                break

    val_loss: Optional[float] = None
    for k in ("val_loss", "val/loss", "eval_loss", "eval/loss", "valid_loss", "validation_loss", "test_loss"):
        if k in lower_map:
            val_loss = _to_float(lower_map[k])
            if val_loss is not None:
                break

    if train_loss is None and val_loss is None:
        return None

    return (
        x_label,
        {
            "x": int(x_val) if x_val.is_integer() else round(x_val, 4),
            "train_loss": round(train_loss, 6) if train_loss is not None else None,
            "val_loss": round(val_loss, 6) if val_loss is not None else None,
        },
    )


def _merge_points(raw: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    merged: Dict[float, Dict[str, Any]] = {}
    order: List[float] = []
    for pt in raw:
        key = float(pt["x"])
        if key not in merged:
            merged[key] = dict(pt)
            order.append(key)
        else:
            existing = merged[key]
            if pt.get("train_loss") is not None:
                existing["train_loss"] = pt["train_loss"]
            if pt.get("val_loss") is not None:
                existing["val_loss"] = pt["val_loss"]
    return [merged[k] for k in order]


def _parse_jsonl(path: Path) -> Tuple[str, List[Dict[str, Any]], List[str]]:
    raw_points: List[Dict[str, Any]] = []
    x_label = "Step"
    idx = 0
    with path.open("r", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line or not line.startswith("{"):
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            idx += 1
            parsed = _extract_json_point(rec, idx)
            if parsed is None:
                continue
            x_label, pt = parsed
            raw_points.append(pt)
    return x_label, _merge_points(raw_points), []


def _parse_hf_json(path: Path) -> Tuple[str, List[Dict[str, Any]], List[str]]:
    try:
        data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, json.JSONDecodeError):
        return "Step", [], []
    history = data.get("log_history") if isinstance(data, dict) else None
    if not isinstance(history, list):
        return "Step", [], []
    raw_points: List[Dict[str, Any]] = []
    x_label = "Step"
    for idx, rec in enumerate(history, start=1):
        parsed = _extract_json_point(rec, idx)
        if parsed is None:
            continue
        x_label, pt = parsed
        raw_points.append(pt)
    return x_label, _merge_points(raw_points), []


def _downsample(points: List[Dict[str, Any]], limit: int = MAX_POINTS) -> List[Dict[str, Any]]:
    if len(points) <= limit:
        return points
    keep: set[int] = {0, len(points) - 1}
    val_indices = [i for i, p in enumerate(points) if p.get("val_loss") is not None]
    if len(val_indices) <= limit // 2:
        keep.update(val_indices)
    else:
        step = len(val_indices) / (limit // 2)
        for k in range(limit // 2):
            keep.add(val_indices[int(k * step)])

    remaining = limit - len(keep)
    if remaining > 0:
        step = len(points) / remaining
        for k in range(remaining):
            keep.add(min(len(points) - 1, int(k * step)))
    return [points[i] for i in sorted(keep)]


def read_instance_loss(
    instance: Instance,
    owner: Optional[User],
    requested_source: str = "",
) -> Dict[str, Any]:
    discovered = discover_sources(instance, owner)
    sources_meta = [
        {
            "id": item["id"],
            "label": item["label"],
            "format": item["format"],
            "updated_at": item["updated_at"],
            "size": item["size"],
        }
        for item in discovered
    ]

    if not discovered:
        return {
            "instance_id": instance.id,
            "instance_name": instance.name,
            "sources": [],
            "active_source": None,
            "x_label": "Step",
            "sub_series": [],
            "points": [],
            "summary": None,
        }

    chosen = None
    if requested_source:
        for item in discovered:
            if item["id"] == requested_source:
                chosen = item
                break

    # 若未指定，按最新修改顺序找到第一个包含有效 loss 数据的文件
    x_label = "Step"
    points: List[Dict[str, Any]] = []
    sub_series: List[str] = []

    search_list = [chosen] if chosen else discovered
    active_item = None
    for item in search_list:
        fmt = item["format"]
        fpath: Path = item["path"]
        try:
            if fmt == "csv":
                xl, pts, subs = _parse_csv(fpath)
            elif fmt == "hf_json":
                xl, pts, subs = _parse_hf_json(fpath)
            else:
                xl, pts, subs = _parse_jsonl(fpath)
        except OSError:
            continue
        if pts or chosen is not None:
            active_item = item
            x_label, points, sub_series = xl, pts, subs
            break

    if active_item is None:
        active_item = discovered[0]

    total_points = len(points)
    latest_train: Optional[float] = None
    latest_val: Optional[float] = None
    best_val: Optional[float] = None
    best_val_x: Optional[Any] = None
    latest_x: Optional[Any] = points[-1]["x"] if points else None

    for pt in points:
        if pt.get("train_loss") is not None:
            latest_train = pt["train_loss"]
        if pt.get("val_loss") is not None:
            v = pt["val_loss"]
            latest_val = v
            if best_val is None or v < best_val:
                best_val = v
                best_val_x = pt["x"]

    sampled = _downsample(points, MAX_POINTS)

    return {
        "instance_id": instance.id,
        "instance_name": instance.name,
        "sources": sources_meta,
        "active_source": active_item["id"],
        "x_label": x_label,
        "sub_series": sub_series,
        "points": sampled,
        "summary": {
            "latest_x": latest_x,
            "latest_train": latest_train,
            "latest_val": latest_val,
            "best_val": best_val,
            "best_val_x": best_val_x,
            "total_points": total_points,
            "updated_at": active_item["updated_at"],
        }
        if points
        else None,
    }


def append_loss_point(
    instance: Instance,
    step: Optional[float] = None,
    epoch: Optional[float] = None,
    train_loss: Optional[float] = None,
    val_loss: Optional[float] = None,
    reset: bool = False,
) -> Path:
    host_dir = (instance.host_dir or "").strip()
    if not host_dir:
        raise RuntimeError("实例未绑定持久化目录")
    root = Path(host_dir)
    root.mkdir(parents=True, exist_ok=True)
    target = root / API_LOSS_FILENAME
    mode = "w" if reset else "a"
    rec: Dict[str, Any] = {}
    if step is not None:
        rec["step"] = step
    if epoch is not None:
        rec["epoch"] = epoch
    if train_loss is not None:
        rec["train_loss"] = train_loss
    if val_loss is not None:
        rec["val_loss"] = val_loss
    with target.open(mode, encoding="utf-8") as f:
        if rec:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    return target


def clear_api_loss(instance: Instance) -> bool:
    host_dir = (instance.host_dir or "").strip()
    if not host_dir:
        return False
    target = Path(host_dir) / API_LOSS_FILENAME
    if target.is_file():
        target.unlink()
        return True
    return False
