from __future__ import annotations

import json
from http.client import HTTPException as HTTPClientError
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

MAX_RESPONSE_BYTES = 1024 * 1024


class ModelChatError(Exception):
    def __init__(self, message: str, upstream_status: int | None = None):
        super().__init__(message)
        self.upstream_status = upstream_status


class _RejectRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def uses_anthropic_messages(provider: str) -> bool:
    return "anthropic" in provider.lower()


def _upstream_error_message(error: HTTPError) -> str:
    if error.code == 503:
        try:
            body = json.loads(error.read(16 * 1024))
            if body["error"]["code"] == "no_healthy_account":
                return "上游没有可用账号。请恢复模型服务的上游账号，或在默认配置中更换模型。"
        except (ValueError, KeyError, TypeError, OSError, HTTPClientError):
            pass
        return "模型服务暂不可用，请稍后重试。"
    if 300 <= error.code < 400:
        return "模型接口发生重定向，请检查默认接口地址。"
    return {
        400: "模型接口拒绝了请求，请检查模型 ID 和接口兼容性。",
        401: "模型服务未通过鉴权，请检查 API Key。",
        403: "模型服务拒绝了访问，请检查 API Key 和模型权限。",
        404: "未找到模型接口，请检查接口地址和模型 ID。",
        429: "模型服务限流或额度不足，请检查额度后重试。",
    }.get(error.code, "模型服务返回错误，请检查供应商状态。")


def chat_with_model(
    provider: str, base_url: str, model: str, api_key: str, messages: list[dict[str, str]],
) -> str:
    try:
        url = urlsplit(base_url)
        if url.scheme not in ("http", "https") or not url.hostname or url.username is not None:
            raise ValueError
        if url.query or url.fragment:
            raise ValueError
    except ValueError:
        raise ModelChatError("默认接口地址无效，请填写 HTTP 或 HTTPS Base URL。") from None

    base = base_url.rstrip("/")
    anthropic = uses_anthropic_messages(provider)
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    payload: dict[str, Any] = {"model": model, "messages": messages}
    if anthropic:
        endpoint = f"{base}/messages" if base.endswith("/v1") else f"{base}/v1/messages"
        headers["anthropic-version"] = "2023-06-01"
        if api_key:
            headers["x-api-key"] = api_key
        payload["max_tokens"] = 512
    else:
        endpoint = f"{base}/chat/completions"
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"

    try:
        request = Request(endpoint, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
        with build_opener(_RejectRedirects()).open(request, timeout=45) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
    except HTTPError as exc:
        with exc:
            raise ModelChatError(_upstream_error_message(exc), upstream_status=exc.code) from None
    except (TimeoutError, URLError) as exc:
        if isinstance(exc, TimeoutError) or isinstance(getattr(exc, "reason", None), TimeoutError):
            raise ModelChatError("等待模型回复超时。") from None
        raise ModelChatError("无法连接模型接口，请检查接口地址和服务器网络。") from None
    except (OSError, ValueError, HTTPClientError):
        raise ModelChatError("模型请求失败，请检查接口地址和 API Key。") from None

    if len(raw) > MAX_RESPONSE_BYTES:
        raise ModelChatError("模型返回的数据过大。")
    try:
        result = json.loads(raw)
        if anthropic:
            reply = "\n".join(block["text"] for block in result["content"] if block["type"] == "text")
        else:
            reply = result["choices"][0]["message"]["content"]
    except (ValueError, KeyError, IndexError, TypeError):
        raise ModelChatError("模型接口返回了无法读取的回复。") from None
    if not isinstance(reply, str) or not reply.strip():
        raise ModelChatError("模型接口未返回文本回复。")
    return reply.replace(api_key, "[密钥已隐藏]") if api_key else reply
