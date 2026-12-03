"""Autopilot API: Douyin creators / world news whose best posts are dubbed and planned automatically.

The desktop app asks ``GET /api/autopilot/due``, reads each creator page (or, for world news,
each search query) in a hidden webview, and sends what it read to
``POST /api/autopilot/sources/{id}/ingest``.
"""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from .database import get_db
from .models import AutopilotPick, AutopilotSource, Channel, ProductionPreset
from .services import autopilot
from .services.publishing import PUBLISH_SCOPE
from .services.viral.providers import parse_source_url, resolve_short_link

router = APIRouter(prefix="/api/autopilot", tags=["autopilot"])


class SourceFields(BaseModel):
    name: str | None = Field(default=None, max_length=200)
    enabled: bool | None = None
    preset_id: str | None = None
    channel_id: str | None = None
    min_ratio: float | None = Field(default=None, ge=1.0, le=50.0)
    max_per_day: int | None = Field(default=None, ge=1, le=20)
    max_age_days: int | None = Field(default=None, ge=1, le=365)
    min_duration: int | None = Field(default=None, ge=0, le=3600)
    max_duration: int | None = Field(default=None, ge=5, le=7200)
    auto_publish: bool | None = None
    check_every_hours: int | None = Field(default=None, ge=1, le=72)
    tz_offset_minutes: int | None = Field(default=None, ge=-720, le=840)
    # world_news only: Douyin search queries
    keywords: list[str] | None = Field(default=None, max_length=10)


class SourceCreate(SourceFields):
    kind: str = Field(default="creator", pattern="^(creator|world_news)$")
    url: str | None = Field(default=None, max_length=2048)


class IngestRequest(BaseModel):
    status: str = "ok"
    error: str | None = None
    url: str | None = None
    profile: dict[str, Any] | None = None
    has_more: bool | None = None
    items: list[dict[str, Any]] = Field(default_factory=list, max_length=600)
    tz_offset_minutes: int | None = None


def _source_or_404(db: Session, source_id: str) -> AutopilotSource:
    source = db.get(AutopilotSource, source_id)
    if source is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy kênh nguồn.")
    return source


def _pick_or_404(db: Session, pick_id: str) -> AutopilotPick:
    pick = db.get(AutopilotPick, pick_id)
    if pick is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy video.")
    return pick


_USER_PATH = re.compile(r"https?://(?:[\w-]+\.)*(?:douyin|iesdouyin)\.com/(?:share/)?user/([A-Za-z0-9_-]+)")


def _creator_url(url: str) -> tuple[str, str]:
    """A creator link (also when it carries ?modal_id= of an opened video, or is a v.douyin.com short link)."""
    text = url.strip()
    match = _USER_PATH.search(text)
    if match and match.group(1) != "self":
        return f"https://www.douyin.com/user/{match.group(1)}", match.group(1)
    parsed = parse_source_url(text)
    if parsed and parsed.get("kind") == "short_link":
        parsed = resolve_short_link(parsed["url"])
    if not parsed or parsed.get("platform") != "douyin" or parsed.get("kind") != "creator":
        raise HTTPException(status_code=422, detail="Dán link kênh Douyin dạng https://www.douyin.com/user/...")
    return parsed["url"], parsed["id"]


def _clean_keywords(values: list[str]) -> str:
    out: list[str] = []
    for value in values:
        text = " ".join(str(value or "").split())[:40]
        if text and text not in out:
            out.append(text)
    if not out:
        raise HTTPException(status_code=422, detail="Nhập ít nhất một từ khoá tìm tin.")
    return "\n".join(out)


def _apply(db: Session, source: AutopilotSource, fields: SourceFields) -> None:
    values = fields.model_dump(exclude_unset=True, exclude={"url", "kind"})
    keywords = values.pop("keywords", None)
    if keywords is not None and source.kind == "world_news":
        source.keywords = _clean_keywords(keywords)
    if "preset_id" in values and values["preset_id"]:
        preset = db.get(ProductionPreset, values["preset_id"])
        if preset is None or getattr(preset, "archived_at", None):
            raise HTTPException(status_code=422, detail="Cấu hình đã lưu không còn tồn tại.")
    if "channel_id" in values and values["channel_id"]:
        channel = db.get(Channel, values["channel_id"])
        if channel is None or channel.platform != "facebook":
            raise HTTPException(status_code=422, detail="Chọn một Page Facebook đã kết nối.")
    for key, value in values.items():
        if key in ("preset_id", "channel_id"):
            value = value or None
        if key == "name" and value is not None:
            value = value.strip()
        if value is not None or key in ("preset_id", "channel_id"):
            setattr(source, key, value)
    if source.max_duration <= source.min_duration:
        raise HTTPException(status_code=422, detail="Độ dài tối đa phải lớn hơn độ dài tối thiểu.")
    source.updated_at = autopilot.utcnow()


def _view(db: Session, source: AutopilotSource) -> dict[str, Any]:
    view = autopilot.source_view(db, source)
    channel = db.get(Channel, source.channel_id) if source.channel_id else None
    problem = None
    if channel is not None and (
        channel.source != "oauth" or PUBLISH_SCOPE not in channel.scopes.replace(",", " ").split()
    ):
        problem = "Page chưa cấp quyền đăng bài: vào Kênh → Kết nối lại Page (pages_manage_posts)."
    view["channel_name"] = channel.name if channel else None
    view["channel_problem"] = problem
    return view


@router.get("/sources")
def list_sources(db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    rows = db.query(AutopilotSource).order_by(AutopilotSource.created_at).all()
    return [_view(db, row) for row in rows]


@router.post("/sources", status_code=201)
def create_source(payload: SourceCreate, db: Session = Depends(get_db)) -> dict[str, Any]:
    if payload.kind == "world_news":
        return _create_world_news(payload, db)
    if not payload.url or len(payload.url.strip()) < 10:
        raise HTTPException(status_code=422, detail="Dán link kênh Douyin dạng https://www.douyin.com/user/...")
    url, creator_id = _creator_url(payload.url)
    existing = db.query(AutopilotSource).filter_by(platform="douyin", kind="creator", creator_id=creator_id).first()
    if existing is not None:
        raise HTTPException(status_code=409, detail=f"Kênh này đã có trong Autopilot ({existing.name or creator_id}).")
    now = autopilot.utcnow()
    source = AutopilotSource(
        platform="douyin", url=url, creator_id=creator_id, enabled=True, min_ratio=2.0, max_per_day=2,
        max_age_days=30, min_duration=15, max_duration=600, auto_publish=False, check_every_hours=6,
        tz_offset_minutes=420, created_at=now, updated_at=now,
    )
    db.add(source)
    _apply(db, source, payload)
    db.commit()
    db.refresh(source)
    return _view(db, source)


def _create_world_news(payload: SourceCreate, db: Session) -> dict[str, Any]:
    existing = db.query(AutopilotSource).filter_by(kind="world_news").first()
    if existing is not None:
        raise HTTPException(status_code=409, detail="Nguồn Tin thế giới đã có trong Autopilot.")
    now = autopilot.utcnow()
    # News goes stale fast: recent videos only, read more often, a lower bar (rate is per hour).
    source = AutopilotSource(
        kind="world_news", platform="douyin", name=autopilot.WORLD_NEWS_NAME, url="", creator_id="",
        keywords="\n".join(autopilot.WORLD_NEWS_KEYWORDS), enabled=True, min_ratio=1.5, max_per_day=2,
        max_age_days=2, min_duration=15, max_duration=600, auto_publish=False, check_every_hours=3,
        tz_offset_minutes=420, created_at=now, updated_at=now,
    )
    db.add(source)
    _apply(db, source, payload)
    db.commit()
    db.refresh(source)
    return _view(db, source)


@router.patch("/sources/{source_id}")
def patch_source(source_id: str, payload: SourceFields, db: Session = Depends(get_db)) -> dict[str, Any]:
    source = _source_or_404(db, source_id)
    _apply(db, source, payload)
    db.commit()
    return _view(db, source)


@router.delete("/sources/{source_id}", status_code=204)
def delete_source(source_id: str, db: Session = Depends(get_db)) -> None:
    source = _source_or_404(db, source_id)
    db.query(AutopilotPick).filter_by(source_id=source.id).delete()
    db.delete(source)
    db.commit()


@router.get("/due")
def due_sources(db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    now = autopilot.utcnow()
    rows = db.query(AutopilotSource).filter(AutopilotSource.enabled.is_(True)).all()
    return [
        {"id": row.id, "url": row.url, "name": row.name, "kind": row.kind or "creator", "keywords": autopilot.keyword_list(row)}
        for row in rows
        if autopilot.is_due(row, now)
    ]


@router.post("/sources/{source_id}/ingest")
def ingest(source_id: str, payload: IngestRequest, db: Session = Depends(get_db)) -> dict[str, Any]:
    source = _source_or_404(db, source_id)
    result = autopilot.ingest(db, source, payload.model_dump())
    autopilot.wake()
    return {**result, "source": _view(db, source)}


@router.get("/picks")
def list_picks(
    source_id: str | None = None,
    limit: int = Query(default=60, ge=1, le=300),
    db: Session = Depends(get_db),
) -> list[dict[str, Any]]:
    autopilot.advance(db)
    query = db.query(AutopilotPick)
    if source_id:
        query = query.filter_by(source_id=source_id)
    rows = query.order_by(AutopilotPick.created_at.desc()).limit(limit).all()
    return [autopilot.pick_view(db, row) for row in rows]


@router.post("/picks/{pick_id}/approve")
def approve_pick(pick_id: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    pick = _pick_or_404(db, pick_id)
    try:
        autopilot.approve(db, pick)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return autopilot.pick_view(db, pick)


@router.post("/picks/{pick_id}/skip")
def skip_pick(pick_id: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    pick = _pick_or_404(db, pick_id)
    autopilot.skip(db, pick)
    return autopilot.pick_view(db, pick)
