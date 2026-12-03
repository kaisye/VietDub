"""Posting assistant: one caption rewritten for each place it is posted.

Posting the same text into twenty Facebook groups in a row is what gets an account limited,
so the desktop posting assistant asks for a differently worded version per group / channel.
The posting itself happens in the desktop app (src-tauri/src/post_assistant.rs).
"""

from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

router = APIRouter(prefix="/api/post-assistant", tags=["post-assistant"])

BATCH = 8

VARIANTS_SYSTEM = (
    "You are a social media editor. Rewrite one post caption into several versions, one per "
    "destination (Facebook groups, TikTok / YouTube channels...). Every version must say the same "
    "thing in different words: change the opening line, sentence order, word choice and emoji, so no "
    "two versions read alike. Keep the caption's language. Keep every fact, number, price, phone "
    "number, link, @mention and hashtag exactly as written (hashtags may move). Do not add claims, "
    "offers or calls to action that are not in the original. Keep a similar length and line breaks. "
    'Return JSON only: {"variants": [{"i": <index>, "text": "<caption>"}]}.'
)


class VariantsBody(BaseModel):
    caption: str = Field(min_length=1, max_length=5000)
    targets: list[str] = Field(min_length=1, max_length=60)


def _batch_prompt(caption: str, targets: list[tuple[int, str]]) -> str:
    return json.dumps(
        {"caption": caption, "destinations": [{"i": i, "name": name[:120]} for i, name in targets]},
        ensure_ascii=False,
    )


def parse_variants(data: Any, wanted: list[int]) -> dict[int, str]:
    out: dict[int, str] = {}
    items = data.get("variants") if isinstance(data, dict) else None
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        try:
            index = int(item.get("i"))
        except (TypeError, ValueError):
            continue
        text = str(item.get("text") or "").strip()
        if index in wanted and text and index not in out:
            out[index] = text[:6000]
    return out


@router.post("/variants")
def caption_variants(body: VariantsBody) -> dict[str, Any]:
    """``{variants: [text per target, in order]}``; a target the model skipped keeps the original."""
    from .services.viral import llm

    targets = list(enumerate(body.targets))
    result: dict[int, str] = {}
    try:
        for start in range(0, len(targets), BATCH):
            chunk = targets[start : start + BATCH]
            data = llm.run_sync(llm.complete_json(VARIANTS_SYSTEM, _batch_prompt(body.caption, chunk)))
            result.update(parse_variants(data, [i for i, _ in chunk]))
    except llm.LLMUnavailable as exc:
        if not result:
            raise HTTPException(503, f"Chưa viết lại được bằng AI (cần cấu hình AI trong Trợ lý): {exc}") from exc
    return {"variants": [result.get(i, body.caption) for i, _ in targets], "rewritten": len(result)}
