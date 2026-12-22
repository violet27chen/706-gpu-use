from __future__ import annotations

import json
import threading
import time
from dataclasses import dataclass, field
from hashlib import sha256
from typing import Any
from uuid import uuid4

from .model_chat import ModelChatError, model_base_url
from .schemas import OpenClawPoolModelRequest


@dataclass(frozen=True)
class PoolModel:
    id: str
    model: str
    provider: str
    base_url: str
    api_key: str = field(repr=False)

    @property
    def identity(self) -> bytes:
        return sha256(json.dumps((self.id, self.model, self.provider, self.base_url, self.api_key)).encode()).digest()


def normalize_model_key(value: str) -> str:
    key = value.strip()
    return key if key.strip("*•") else ""


def validate_model_key(value: str) -> str:
    key = normalize_model_key(value)
    if len(key) > 512 or any(ord(char) < 33 or ord(char) > 126 for char in key):
        raise ValueError("API Key 长度或格式无效。")
    return key


def update_pool_models(
    entries: list[OpenClawPoolModelRequest], saved: list[dict[str, Any]], default_base_url: str,
) -> list[dict[str, Any]]:
    previous = {entry["id"]: entry for entry in saved}
    updated: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in entries:
        row_id = entry.id or uuid4().hex[:16]
        if row_id in seen or (entry.id and entry.id not in previous):
            raise ValueError("模型池已更新，请刷新配置后重试。")
        seen.add(row_id)
        model = entry.model.strip()
        if not model:
            raise ValueError("请填写模型池中每个模型的 ID。")
        if entry.use_default_connection:
            model_base_url(default_base_url)
            stored = previous.get(row_id, {})
            provider, base_url, key = (stored.get(field, "") for field in ("provider", "base_url", "api_key"))
        else:
            provider = entry.provider.strip() or "openai"
            base_url = model_base_url(entry.base_url.strip())
            new_key = validate_model_key(entry.api_key.get_secret_value()) if entry.api_key else ""
            key = new_key or previous.get(row_id, {}).get("api_key", "")
        updated.append({
            "id": row_id, "model": model, "provider": provider, "base_url": base_url,
            "use_default_connection": entry.use_default_connection, "api_key": key,
        })
    return updated


def pool_models(settings: dict[str, Any]) -> list[PoolModel]:
    primary = PoolModel(
        "default", settings["default_model"], settings["default_provider"],
        settings["default_base_url"], settings["default_api_key"],
    )
    candidates = [primary] if primary.model and primary.base_url else []
    for entry in settings.get("pool_models", []):
        if entry["use_default_connection"]:
            if primary.base_url:
                candidates.append(PoolModel(entry["id"], entry["model"], primary.provider, primary.base_url, primary.api_key))
        else:
            candidates.append(PoolModel(entry["id"], entry["model"], entry["provider"], entry["base_url"], entry["api_key"]))
    return candidates


class ModelRotation:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.cursor = 0
        self.cooldowns: dict[bytes, float] = {}

    def order(self, models: list[PoolModel]) -> list[PoolModel]:
        if not models:
            return []
        with self.lock:
            offset = self.cursor % len(models)
            self.cursor += 1
            now = time.monotonic()
            self.cooldowns = {key: until for key, until in self.cooldowns.items() if until > now}
            queue = models[offset:] + models[:offset]
            return sorted(queue, key=lambda model: self.cooldowns.get(model.identity, 0))

    def failed(self, model: PoolModel, error: ModelChatError) -> None:
        seconds = error.retry_after or (60 if error.upstream_status == 429 else 15)
        with self.lock:
            self.cooldowns[model.identity] = time.monotonic() + min(seconds, 300)
