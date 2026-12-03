from __future__ import annotations

import json

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.post_assistant_api import parse_variants, router
from app.services.viral import llm


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(router)
    return TestClient(app)


def test_one_version_per_target_in_batches(monkeypatch):
    calls = []

    async def fake(system, user):
        payload = json.loads(user)
        calls.append(payload)
        # The model skips the last destination of each batch.
        return {"variants": [{"i": d["i"], "text": f"v{d['i']} {payload['caption']}"} for d in payload["destinations"][:-1]]}

    monkeypatch.setattr(llm, "complete_json", fake)
    targets = [f"Nhóm {n}" for n in range(10)]
    response = _client().post("/api/post-assistant/variants", json={"caption": "Bán nhà 2 tỷ", "targets": targets})
    assert response.status_code == 200
    body = response.json()
    assert len(calls) == 2 and [d["i"] for d in calls[1]["destinations"]] == [8, 9]
    assert body["variants"][0] == "v0 Bán nhà 2 tỷ"
    assert body["variants"][7] == "Bán nhà 2 tỷ" and body["variants"][9] == "Bán nhà 2 tỷ"  # skipped: original
    assert body["rewritten"] == 8


def test_no_ai_configured(monkeypatch):
    async def unavailable(system, user):
        raise llm.LLMUnavailable("not_configured", "no model")

    monkeypatch.setattr(llm, "complete_json", unavailable)
    response = _client().post("/api/post-assistant/variants", json={"caption": "x", "targets": ["a"]})
    assert response.status_code == 503 and "AI" in response.json()["detail"]


def test_parse_variants_ignores_junk():
    data = {"variants": [{"i": "1", "text": " ok "}, {"i": 5, "text": "not asked"}, {"i": 1, "text": "dup"}, "x", {"i": None}]}
    assert parse_variants(data, [0, 1]) == {1: "ok"}
    assert parse_variants(["nope"], [0]) == {}
