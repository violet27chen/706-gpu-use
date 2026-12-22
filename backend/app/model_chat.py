from __future__ import annotations

import json
from collections.abc import Iterator
from http.client import HTTPException as HTTPClientError
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

MAX_RESPONSE_BYTES = 1024 * 1024
MAX_STREAM_BYTES = 4 * MAX_RESPONSE_BYTES


class ModelChatError(Exception):
    def __init__(self, message: str, upstream_status: int | None = None, retry_after: int = 0):
        super().__init__(message)
        self.upstream_status = upstream_status
        self.retry_after = retry_after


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


def model_base_url(base_url: str) -> str:
    try:
        url = urlsplit(base_url)
        if (url.scheme not in ("http", "https") or not url.hostname or url.username is not None
                or url.query or url.fragment or any(char.isspace() for char in base_url)):
            raise ValueError
    except ValueError:
        raise ModelChatError("接口地址无效，请填写 HTTP 或 HTTPS Base URL。") from None
    return base_url.rstrip("/")


def _suffix_length(value: str, prefix: str) -> int:
    for length in range(min(len(value), len(prefix) - 1), 0, -1):
        if value.endswith(prefix[:length]):
            return length
    return 0


class _ThinkingTags:
    def __init__(self) -> None:
        self.channel = "answer"
        self.pending = ""

    def feed(self, text: str, *, final: bool = False) -> Iterator[tuple[str, str]]:
        self.pending += text
        while self.pending:
            tag = "</think>" if self.channel == "reasoning" else "<think>"
            lowered = self.pending.lower()
            index = lowered.find(tag)
            if index < 0:
                held = 0 if final else _suffix_length(lowered, tag)
                boundary = len(self.pending) - held
                if boundary:
                    yield self.channel, self.pending[:boundary]
                self.pending = self.pending[boundary:]
                break
            if index:
                yield self.channel, self.pending[:index]
            self.pending = self.pending[index + len(tag):]
            self.channel = "answer" if self.channel == "reasoning" else "reasoning"


class _StreamRedactor:
    def __init__(self, key: str) -> None:
        self.key = key
        self.pending = ""

    def feed(self, text: str, *, final: bool = False) -> str:
        if not self.key:
            return text
        value = self.pending + text
        # Redact full matches before keeping only a possible split match for the next event.
        value = value.replace(self.key, "[密钥已隐藏]")
        held = 0 if final else _suffix_length(value, self.key)
        boundary = len(value) - held
        self.pending = value[boundary:]
        return value[:boundary]


def _sse_payloads(response: Any) -> Iterator[dict[str, Any] | None]:
    data: list[bytes] = []
    total = 0
    while True:
        line = response.readline(MAX_RESPONSE_BYTES + 1)
        total += len(line)
        if len(line) > MAX_RESPONSE_BYTES or total > MAX_STREAM_BYTES:
            raise ModelChatError("模型返回的数据过大。")
        if line.startswith(b"data:"):
            data.append(line[5:].removesuffix(b"\n").removesuffix(b"\r").lstrip(b" "))
        elif (not line or not line.strip()) and data:
            raw = b"\n".join(data)
            data.clear()
            if raw.strip() == b"[DONE]":
                yield None
                return
            value = json.loads(raw)
            if not isinstance(value, dict):
                raise ModelChatError("模型返回了无法读取的流式消息。")
            yield value
        if not line:
            return


def _stream_error(error: Any) -> ModelChatError:
    fields = error if isinstance(error, dict) else {}
    code = fields.get("code") or fields.get("type")
    if code == "no_healthy_account":
        return ModelChatError("上游没有可用账号，请恢复账号或更换模型。", 503)
    if code in ("rate_limit_error", "rate_limit_exceeded", "insufficient_quota"):
        return ModelChatError("模型服务限流或额度不足。", 429)
    return ModelChatError("模型服务中断了回复。", 503)


def _openai_chunks(message: dict[str, Any]) -> Iterator[tuple[str, str]]:
    reasoning = message.get("reasoning_content") or message.get("reasoning")
    if isinstance(reasoning, str) and reasoning:
        yield "reasoning", reasoning
    elif isinstance(message.get("reasoning_details"), list):
        for block in message["reasoning_details"]:
            if isinstance(block, dict):
                text = block.get("text") or block.get("summary")
                if isinstance(text, str) and text:
                    yield "reasoning", text
    content = message.get("content")
    if isinstance(content, str) and content:
        yield "answer", content


def _anthropic_chunk(block: dict[str, Any]) -> tuple[str, str] | None:
    if block.get("type") in ("text", "text_delta") and isinstance(block.get("text"), str):
        return "answer", block["text"]
    if block.get("type") in ("thinking", "thinking_delta") and isinstance(block.get("thinking"), str):
        return "reasoning", block["thinking"]
    return None


def _response_chunks(response: Any, anthropic: bool) -> Iterator[tuple[str, str]]:
    if response.headers.get_content_type() != "text/event-stream":
        raw = response.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ModelChatError("模型返回的数据过大。")
        result = json.loads(raw)
        if result.get("error"):
            raise _stream_error(result["error"])
        if anthropic:
            for block in result["content"]:
                chunk = _anthropic_chunk(block)
                if chunk:
                    yield chunk
        else:
            yield from _openai_chunks(result["choices"][0]["message"])
        return

    finished = False
    for event in _sse_payloads(response):
        if event is None or event.get("type") == "message_stop":
            return
        if event.get("error"):
            raise _stream_error(event["error"])
        if anthropic:
            block = event.get("delta") or event.get("content_block")
            if isinstance(block, dict):
                chunk = _anthropic_chunk(block)
                if chunk:
                    yield chunk
        else:
            choices = event.get("choices")
            if choices:
                choice = choices[0]
                yield from _openai_chunks(choice.get("delta") or {})
                finished |= bool(choice.get("finish_reason"))
    if not finished:
        raise ModelChatError("模型连接在回复完成前中断。")


def stream_model(
    provider: str, base_url: str, model: str, api_key: str, messages: list[dict[str, str]],
) -> Iterator[tuple[str, str]]:
    base = model_base_url(base_url)

    anthropic = uses_anthropic_messages(provider)
    headers = {"Content-Type": "application/json", "Accept": "text/event-stream, application/json"}
    payload: dict[str, Any] = {"model": model, "messages": messages, "stream": True}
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

    tags = _ThinkingTags()
    redactors = {channel: _StreamRedactor(api_key) for channel in ("answer", "reasoning")}
    has_answer = False
    try:
        request = Request(endpoint, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
        with build_opener(_RejectRedirects()).open(request, timeout=30) as response:
            for channel, text in _response_chunks(response, anthropic):
                chunks = tags.feed(text) if channel == "answer" else ((channel, text),)
                for target, chunk in chunks:
                    text = redactors[target].feed(chunk)
                    if text:
                        has_answer |= target == "answer" and bool(text.strip())
                        yield target, text
        for target, chunk in tags.feed("", final=True):
            text = redactors[target].feed(chunk)
            if text:
                has_answer |= target == "answer" and bool(text.strip())
                yield target, text
        for target, redactor in redactors.items():
            text = redactor.feed("", final=True)
            if text:
                has_answer |= target == "answer" and bool(text.strip())
                yield target, text
    except HTTPError as exc:
        with exc:
            retry_after = exc.headers.get("Retry-After", "")
            seconds = min(int(retry_after[:5]), 300) if retry_after.isascii() and retry_after.isdigit() else 0
            raise ModelChatError(_upstream_error_message(exc), exc.code, seconds) from None
    except (TimeoutError, URLError) as exc:
        if isinstance(exc, TimeoutError) or isinstance(getattr(exc, "reason", None), TimeoutError):
            raise ModelChatError("等待模型回复超时。") from None
        raise ModelChatError("无法连接模型接口，请检查接口地址和服务器网络。") from None
    except (KeyError, IndexError, TypeError, ValueError, AttributeError):
        raise ModelChatError("模型接口返回了无法读取的回复。") from None
    except (OSError, HTTPClientError):
        raise ModelChatError("模型请求失败，请检查接口地址和 API Key。") from None
    if not has_answer:
        raise ModelChatError("模型接口未返回文本回复。")
