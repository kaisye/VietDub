"""One-shot LLM calls on top of the assistant's configured provider.

Shared by viral discovery, autopilot and the posting assistant (caption variants). Kept free of
the dubbing pipeline so the slim posting backend (main_posting.py) can use it.
"""
from __future__ import annotations

import asyncio
from typing import Any, Awaitable, Callable

from .assistant.engine import parse_json_object
from .assistant.providers import ProviderError, TurnResult, build_provider
from .assistant.settings import load_settings, provider_configured


class LLMUnavailable(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def llm_status() -> dict[str, Any]:
    settings = load_settings()
    name = settings.get("active_provider")
    ok, reason = provider_configured(settings, name)
    section = settings.get(name) or {}
    return {"configured": ok, "reason": reason, "provider": name, "model": section.get("model", "")}


async def _complete(system: str, user: str) -> str:
    """One turn (the provider's stream is drained). Tests patch this."""
    settings = load_settings()
    name = settings.get("active_provider")
    ok, reason = provider_configured(settings, name)
    if not ok:
        raise LLMUnavailable("not_configured", reason)
    provider = build_provider(settings, name)
    result: TurnResult | None = None
    try:
        async for event in provider.stream_turn(system, [{"role": "user", "content": user}], None, effort="low"):
            if isinstance(event, TurnResult):
                result = event
    except ProviderError as exc:
        raise LLMUnavailable(exc.code, exc.message) from exc
    if result is None:
        raise LLMUnavailable("provider_error", "Mô hình không trả lời.")
    if result.stop_reason == "refusal":
        raise LLMUnavailable("refusal", "Mô hình từ chối yêu cầu này.")
    return result.text or ""


async def complete_json(
    system: str, user: str, complete: Callable[[str, str], Awaitable[str]] | None = None
) -> dict[str, Any]:
    """A JSON object from the model; asks once more when the first answer is not JSON."""
    call = complete or _complete
    raw = await call(system, user)
    data = parse_json_object(raw)
    if data is None:
        raw = await call(system, user + "\n\nChỉ trả về đúng một đối tượng JSON hợp lệ, không thêm chữ nào khác.")
        data = parse_json_object(raw)
    if data is None:
        raise LLMUnavailable("invalid_output", "Mô hình không trả về JSON hợp lệ.")
    return data


def run_sync(coro):
    """Run an async helper from a worker thread (no running loop there)."""
    return asyncio.run(coro)
