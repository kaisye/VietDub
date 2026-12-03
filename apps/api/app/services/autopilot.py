"""Autopilot: watch Douyin, dub the stand-out posts, plan them on a Facebook Page.

A source is either a creator (``kind="creator"``) or world news (``kind="world_news"``):
Douyin video search for a few international-news queries, where an LLM keeps only news
about the world outside China and one video per story (see ``choose_news``).

The desktop app reads the creator / search pages (a hidden webview, see douyin_reader.rs,
because Douyin's API needs signed requests) and posts the result to ``ingest``. From there:

1. every post is stored / re-scored as a ViralVideo (so it also shows in Viral discovery);
2. a post is *picked* when its interactions (likes + comments + shares + saves) are at least
   ``min_ratio`` x the creator's median over the posts read, it is recent enough, its length
   fits, and it was never picked or dubbed before; at most ``max_per_day`` per 24 h;
3. each pick becomes a dubbing job created from the source's saved setup, queued at once;
4. ``advance`` (background loop) follows the jobs: when one is ready, a post is planned on
   the Page at the next free slot, either as a draft waiting for approval or scheduled with
   auto-publish (services/publishing.py does the upload).
"""

from __future__ import annotations

import logging
import statistics
import threading
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import HTTPException
from sqlalchemy.orm import Session

from .. import database
from ..models import AutopilotPick, AutopilotSource, Channel, MediaJob, MediaJobStatus, ScheduledPost, ViralVideo
from . import content_calendar as cc
from . import publishing
from .viral import scan
from .viral.providers import VideoItem, parse_aweme

logger = logging.getLogger(__name__)

SOURCE_ID = "douyin_webview"
KINDS = ("creator", "world_news")
WORLD_NEWS_NAME = "Tin thế giới"
# Douyin search queries for world news (Simplified Chinese, what Douyin users type).
WORLD_NEWS_KEYWORDS = ("国际新闻", "国际局势", "海外新闻", "外媒报道", "全球热点")
NEWS_CLASSIFY_LIMIT = 30  # best candidates shown to the LLM per read
RECENT_TOPIC_DAYS = 4  # a story picked in this window is not dubbed again
READ_STATUSES = ("ok", "verify", "missing", "empty", "error")
LOOP_SECONDS = 60.0
SLOT_DAYS = 21
# A job that waits for a human review step is left alone; these end the pick.
FAILED_JOB = (MediaJobStatus.failed, MediaJobStatus.cancelled)

session_factory = None  # tests swap in their own sessionmaker


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _session() -> Session:
    return (session_factory or database.SessionLocal)()


# ------------------------------------------------------------------------------- selection


def interactions(item: VideoItem) -> int:
    return sum(int(v or 0) for v in (item.likes, item.comments, item.shares, item.collects))


def parse_items(raw_items: list[Any], profile: dict[str, Any] | None) -> list[tuple[VideoItem, dict[str, Any]]]:
    """Douyin post dicts -> VideoItems (photo posts dropped, followers filled from the profile)."""
    followers = (profile or {}).get("follower_count")
    out = []
    seen: set[str] = set()
    for raw in raw_items:
        if not isinstance(raw, dict) or not raw.get("aweme_id") or str(raw["aweme_id"]) in seen:
            continue  # the same video can come back from several search queries
        seen.add(str(raw["aweme_id"]))
        if raw.get("images"):
            continue  # photo carousel: nothing to dub
        item = parse_aweme(raw, SOURCE_ID)
        if item.followers is None and isinstance(followers, int):
            item.followers = followers
        out.append((item, raw))
    return out


def choose(
    source: AutopilotSource,
    items: list[tuple[VideoItem, dict[str, Any]]],
    *,
    taken: set[str],
    budget: int,
    now: datetime,
) -> tuple[list[tuple[VideoItem, float]], dict[str, Any]]:
    """The posts to dub now (best first) and a summary of why others were left out."""
    counts = [interactions(item) for item, _raw in items]
    median = statistics.median(counts) if counts else 0
    summary = {"read": len(items), "median": median, "too_old": 0, "length": 0, "below": 0, "done": 0}
    candidates: list[tuple[VideoItem, float]] = []
    oldest = now - timedelta(days=max(1, source.max_age_days))
    for item, _raw in items:
        if item.external_id in taken:
            summary["done"] += 1
            continue
        if item.published_at is None or item.published_at < oldest:
            summary["too_old"] += 1
            continue
        duration = item.duration or 0
        if duration and not (source.min_duration <= duration <= source.max_duration):
            summary["length"] += 1
            continue
        ratio = interactions(item) / median if median > 0 else 0.0
        if ratio < source.min_ratio:
            summary["below"] += 1
            continue
        candidates.append((item, round(ratio, 2)))
    candidates.sort(key=lambda pair: pair[1], reverse=True)
    summary["candidates"] = len(candidates)
    return candidates[: max(0, budget)], summary


def news_rate(item: VideoItem, now: datetime) -> float:
    """Interactions per hour since posting (a news video's pull, whatever its account size)."""
    if item.published_at is None:
        return 0.0
    hours = max(1.0, (now - item.published_at).total_seconds() / 3600)
    return interactions(item) / hours


NEWS_SYSTEM = (
    "You sort Douyin video captions for a Vietnamese Facebook page that reposts world news. "
    "Return JSON only."
)


def classify_world_news(entries: list[tuple[str, str, str]], recent_topics: list[str]) -> dict[str, dict[str, Any]]:
    """``[(id, account, caption)]`` -> ``{id: {"world": bool, "story": str, "repeat": bool}}`` (LLM).

    Raises ``llm.LLMUnavailable`` when no model is configured or it fails.
    """
    from .viral import llm

    if not entries:
        return {}
    lines = "\n".join(
        f"{index}\t{' '.join(account.split())[:40]}\t{' '.join(caption.split())[:240]}"
        for index, (_id, account, caption) in enumerate(entries)
    )
    recent = "\n".join(f"- {topic}" for topic in recent_topics[:40]) or "(none)"
    user = (
        "Each line is `n<TAB>account<TAB>caption` of a Douyin video.\n"
        "world: true only when the video reports a news event that happens outside China "
        "(politics, conflicts, disasters, accidents, economy, science, society in other countries). "
        "false when it is about China or Chinese people at home (Hong Kong, Macau and Taiwan count as China), "
        "about Chinese officials, diplomacy or the military, or is not news at all "
        "(entertainment, celebrities, sport results, ads, vlogs, opinion with no event).\n"
        "story: the news story in 3-8 English words, worded the same for videos about the same story.\n"
        "repeat: true when the story is one of these stories already posted:\n"
        f"{recent}\n\n"
        'Return JSON {"items": [{"n": 0, "world": true, "story": "...", "repeat": false}, ...]} '
        "with one entry per line.\n\n" + lines
    )
    data = llm.run_sync(llm.complete_json(NEWS_SYSTEM, user))
    out: dict[str, dict[str, Any]] = {}
    for entry in data.get("items") or []:
        if not isinstance(entry, dict):
            continue
        try:
            index = int(entry.get("n"))
        except (TypeError, ValueError):
            continue
        if 0 <= index < len(entries):
            out[entries[index][0]] = {
                "world": entry.get("world") is True,
                "story": " ".join(str(entry.get("story") or "").split())[:300],
                "repeat": entry.get("repeat") is True,
            }
    return out


def choose_news(
    source: AutopilotSource,
    items: list[tuple[VideoItem, dict[str, Any]]],
    *,
    taken: set[str],
    recent_topics: list[str],
    budget: int,
    now: datetime,
    classify=None,
) -> tuple[list[tuple[VideoItem, float, str]], dict[str, Any]]:
    """World-news videos to dub now: fast-rising, about the world outside China, one per story."""
    summary: dict[str, Any] = {"read": len(items), "median": 0, "too_old": 0, "length": 0, "below": 0, "done": 0, "domestic": 0, "repeat": 0}
    oldest = now - timedelta(days=max(1, source.max_age_days))
    fresh: list[VideoItem] = []
    for item, _raw in items:
        if item.published_at is None or item.published_at < oldest:
            summary["too_old"] += 1
            continue
        duration = item.duration or 0
        if duration and not (source.min_duration <= duration <= source.max_duration):
            summary["length"] += 1
            continue
        fresh.append(item)
    median = statistics.median(news_rate(item, now) for item in fresh) if fresh else 0
    summary["median"] = round(median, 1)
    scored: list[tuple[VideoItem, float]] = []
    for item in fresh:
        if item.external_id in taken:
            summary["done"] += 1
            continue
        ratio = news_rate(item, now) / median if median > 0 else 0.0
        if ratio < source.min_ratio:
            summary["below"] += 1
            continue
        scored.append((item, round(ratio, 2)))
    scored.sort(key=lambda pair: pair[1], reverse=True)
    scored = scored[:NEWS_CLASSIFY_LIMIT]
    if not scored or budget <= 0:
        summary["candidates"] = len(scored)
        return [], summary
    verdicts = (classify or classify_world_news)(
        [(item.external_id, item.creator_name, item.title) for item, _ratio in scored], recent_topics
    )
    chosen: list[tuple[VideoItem, float, str]] = []
    stories: set[str] = set()
    for item, ratio in scored:
        verdict = verdicts.get(item.external_id)
        if not verdict or not verdict["world"]:
            summary["domestic"] += 1
            continue
        key = verdict["story"].lower()
        if verdict["repeat"] or (key and key in stories):
            summary["repeat"] += 1
            continue
        stories.add(key)
        chosen.append((item, ratio, verdict["story"]))
    summary["candidates"] = len(chosen)
    return chosen[: max(0, budget)], summary


def recent_topics(db: Session, source: AutopilotSource, now: datetime) -> list[str]:
    rows = (
        db.query(AutopilotPick.topic)
        .filter(
            AutopilotPick.source_id == source.id,
            AutopilotPick.created_at >= now - timedelta(days=RECENT_TOPIC_DAYS),
            AutopilotPick.topic != "",
        )
        .order_by(AutopilotPick.created_at.desc())
    )
    return [row[0] for row in rows]


def keyword_list(source: AutopilotSource) -> list[str]:
    return [line.strip() for line in (source.keywords or "").splitlines() if line.strip()]


def _taken_ids(db: Session, source: AutopilotSource, items: list[tuple[VideoItem, dict[str, Any]]]) -> set[str]:
    ids = [item.external_id for item, _raw in items]
    if not ids:
        return set()
    taken = {row[0] for row in db.query(AutopilotPick.external_id).filter(AutopilotPick.source_id == source.id, AutopilotPick.external_id.in_(ids))}
    dubbed = db.query(ViralVideo.external_id).filter(
        ViralVideo.platform == "douyin", ViralVideo.external_id.in_(ids), ViralVideo.media_job_id.isnot(None)
    )
    return taken | {row[0] for row in dubbed}


def picks_today(db: Session, source_id: str, now: datetime) -> int:
    return (
        db.query(AutopilotPick)
        .filter(AutopilotPick.source_id == source_id, AutopilotPick.created_at >= now - timedelta(hours=24), AutopilotPick.state != "skipped")
        .count()
    )


# ---------------------------------------------------------------------------------- ingest


def ingest(db: Session, source: AutopilotSource, payload: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
    """Store what the desktop read (creator page or news search), pick posts and start their jobs."""
    now = now or utcnow()
    status = str(payload.get("status") or "error")
    status = status if status in READ_STATUSES else "error"
    source.last_checked_at = now
    source.updated_at = now
    source.last_status = status
    source.last_error = str(payload.get("error") or "")[:2000]
    if isinstance(payload.get("tz_offset_minutes"), int):
        source.tz_offset_minutes = payload["tz_offset_minutes"]
    profile = payload.get("profile") if isinstance(payload.get("profile"), dict) else None
    if profile:
        if profile.get("nickname"):
            source.name = source.name or str(profile["nickname"])[:200]
        if isinstance(profile.get("follower_count"), int):
            source.followers = profile["follower_count"]
    items = parse_items(payload.get("items") or [], profile)
    source.last_found = len(items) if status == "ok" else source.last_found
    if status != "ok":
        db.commit()
        return {"status": status, "picked": [], "summary": {}}
    if not items:
        source.last_status = "empty"
        db.commit()
        return {"status": "empty", "picked": [], "summary": {"read": 0}}
    news = source.kind == "world_news"
    if not news and not source.name:
        source.name = items[0][0].creator_name[:200]
    if not news and not source.creator_id:
        source.creator_id = items[0][0].creator_id

    rows = scan.upsert_items(db, [item for item, _raw in items], now=now)
    try:
        scan.rescore(db, rows, window="30d", now=now)
    except Exception:  # noqa: BLE001 - scoring is informative only here
        logger.exception("Autopilot rescore failed for source %s", source.id)
    by_external = {row.external_id: row for row in rows}

    budget = 0 if not source.enabled else max(0, source.max_per_day - picks_today(db, source.id, now))
    taken = _taken_ids(db, source, items)
    if news:
        try:
            chosen, summary = choose_news(
                source, items, taken=taken, recent_topics=recent_topics(db, source, now), budget=budget, now=now
            )
        except Exception as exc:  # noqa: BLE001 - LLM missing / down: nothing is picked this time
            logger.info("Autopilot world-news filter failed: %s", exc)
            message = getattr(exc, "message", None) or str(exc) or type(exc).__name__
            source.last_error = f"Chưa lọc được tin thế giới (cần AI trong Trợ lý): {message}"[:2000]
            chosen, summary = [], {"read": len(items), "error": source.last_error}
    else:
        pairs, summary = choose(source, items, taken=taken, budget=budget, now=now)
        chosen = [(item, ratio, "") for item, ratio in pairs]
    summary["budget"] = budget
    picked = []
    for item, ratio, topic in chosen:
        row = by_external.get(item.external_id)
        pick = AutopilotPick(
            source_id=source.id,
            external_id=item.external_id,
            viral_video_id=row.id if row else None,
            url=item.url,
            title=(item.title or "")[:1000],
            thumbnail_url=item.thumbnail or "",
            ratio=ratio,
            score=row.score if row else None,
            topic=topic,
            state="dubbing",
            created_at=now,
            updated_at=now,
        )
        db.add(pick)
        db.commit()  # the job creation commits / rolls back on its own
        start_job(db, source, pick, row)
        db.commit()
        picked.append(pick_view(db, pick))
    db.commit()
    return {"status": "ok", "picked": picked, "summary": summary}


def start_job(db: Session, source: AutopilotSource, pick: AutopilotPick, row: ViralVideo | None) -> None:
    """Create and queue the dubbing job of a pick from the source's saved setup."""
    from ..production_api import create_quick_video_job
    from ..schemas import ProjectVideoCreate, QuickVideoJobCreate

    payload = QuickVideoJobCreate(
        source=ProjectVideoCreate(
            video_url=pick.url,
            source_title=(pick.title or None) and pick.title[:500],
            thumbnail_url=pick.thumbnail_url or None,
            content=pick.title,
            platform="Facebook",
            overrides={"source": {"strategy": "url"}},
        ),
        preset_id=source.preset_id or None,
        run=True,
    )
    try:
        created = create_quick_video_job(payload, db)
    except HTTPException as exc:
        db.rollback()
        db.add(pick)
        pick.state = "failed"
        pick.error = f"Không tạo được job: {exc.detail}"
        return
    except Exception as exc:  # noqa: BLE001
        logger.exception("Autopilot could not create a job for %s", pick.url)
        db.rollback()
        db.add(pick)
        pick.state = "failed"
        pick.error = f"Không tạo được job: {type(exc).__name__}: {exc}"
        return
    pick.media_job_id = created.job.id
    if row is not None:
        row.media_job_id = created.job.id
        row.status = "dubbed"


# --------------------------------------------------------------------------------- advance


def _vietnamese_title(db: Session, pick: AutopilotPick) -> str:
    row = db.get(ViralVideo, pick.viral_video_id) if pick.viral_video_id else None
    if row is not None and row.title_vi:
        return row.title_vi
    original = (pick.title or "").strip()
    if not original:
        return "Video mới"
    try:
        from .viral import llm

        out = llm.run_sync(llm.translate_titles({"0": original}))
        title = (out.get("0") or "").strip()
    except Exception as exc:  # noqa: BLE001 - LLM not configured / down: keep the original
        logger.info("Autopilot title translation skipped: %s", exc)
        title = ""
    if title and row is not None:
        row.title_vi = title[:1000]
    return title or original


def next_slot(db: Session, source: AutopilotSource, now: datetime) -> datetime | None:
    result = cc.suggest_slots(
        db,
        platform="facebook",
        channel_id=source.channel_id,
        tz_offset_minutes=source.tz_offset_minutes,
        days=SLOT_DAYS,
        limit=1,
        now=now,
    )
    slots = result.get("slots") or []
    return datetime.fromisoformat(slots[0]["scheduled_at"]) if slots else None


def plan_post(db: Session, source: AutopilotSource, pick: AutopilotPick, job: MediaJob, now: datetime) -> None:
    title = _vietnamese_title(db, pick)[:500]
    auto = bool(source.auto_publish)
    news = source.kind == "world_news"
    if news:
        why = f"Tương tác mỗi giờ gấp {pick.ratio:g} lần trung vị đợt tìm" if pick.ratio else ""
    else:
        why = f"Tương tác gấp {pick.ratio:g} lần trung vị kênh" if pick.ratio else ""
    notes = "\n".join(
        line
        for line in (
            f"Autopilot · nguồn Douyin: {pick.url}",
            f"Nguồn: {source.name}" if source.name else "",
            f"Tin: {pick.topic}" if pick.topic else "",
            why,
            f"Tiêu đề gốc: {pick.title}" if pick.title and pick.title != title else "",
        )
        if line
    )
    post = ScheduledPost(
        title=title,
        caption=title,
        platform="facebook",
        channel_id=source.channel_id,
        media_job_id=job.id,
        scheduled_at=next_slot(db, source, now),
        status="scheduled" if auto else "draft",
        auto_publish=auto,
        publish_state="pending" if auto else "",
        label="Autopilot",
        color="violet",
        notes=notes,
        created_at=now,
        updated_at=now,
    )
    db.add(post)
    db.flush()
    pick.post_id = post.id
    pick.state = "scheduled" if auto else "review"
    if pick.viral_video_id:
        row = db.get(ViralVideo, pick.viral_video_id)
        if row is not None:
            row.calendar_post_id = post.id
    if auto:
        publishing.wake()


def advance(db: Session, now: datetime | None = None) -> int:
    """Move picks along: finished jobs get a post, posts that went out mark the pick published."""
    now = now or utcnow()
    changed = 0
    for pick in db.query(AutopilotPick).filter(AutopilotPick.state.in_(("dubbing", "review", "scheduled"))).all():
        before = (pick.state, pick.error)
        try:
            if pick.state == "dubbing":
                _advance_dubbing(db, pick, now)
            else:
                post = db.get(ScheduledPost, pick.post_id) if pick.post_id else None
                if post is None or post.status == "cancelled":
                    pick.state = "skipped"
                elif post.status == "published":
                    pick.state = "published"
                elif post.status == "scheduled" and pick.state == "review":
                    pick.state = "scheduled"  # approved from the calendar
                elif post.publish_state == "failed":
                    pick.error = post.publish_error or "Đăng bài thất bại."
        except Exception as exc:  # noqa: BLE001 - one pick must not stop the others
            logger.exception("Autopilot could not advance pick %s", pick.id)
            pick.error = f"{type(exc).__name__}: {exc}"
        if (pick.state, pick.error) != before:
            pick.updated_at = now
            changed += 1
        db.commit()
    return changed


def _advance_dubbing(db: Session, pick: AutopilotPick, now: datetime) -> None:
    job = db.get(MediaJob, pick.media_job_id) if pick.media_job_id else None
    if job is None:
        pick.state = "failed"
        pick.error = pick.error or "Job lồng tiếng đã bị xoá."
        return
    if job.status in FAILED_JOB:
        pick.state = "failed"
        pick.error = job.error_message or ("Job đã bị huỷ." if job.status == MediaJobStatus.cancelled else "Job lồng tiếng thất bại.")
        return
    if job.status != MediaJobStatus.ready or not job.output_url:
        return
    source = db.get(AutopilotSource, pick.source_id)
    if source is None:
        return
    channel = db.get(Channel, source.channel_id) if source.channel_id else None
    if channel is None:
        pick.state = "ready"  # dubbed; no Page chosen, nothing to plan
        return
    plan_post(db, source, pick, job, now)


def approve(db: Session, pick: AutopilotPick, *, now: datetime | None = None) -> None:
    """A drafted post is fine: schedule it (keeping its slot when still ahead) and auto-publish."""
    now = now or utcnow()
    post = db.get(ScheduledPost, pick.post_id) if pick.post_id else None
    if post is None:
        raise ValueError("Video này chưa có bài đăng để duyệt.")
    source = db.get(AutopilotSource, pick.source_id)
    if post.scheduled_at is None or post.scheduled_at < now + publishing.MIN_REMOTE_LEAD:
        post.scheduled_at = next_slot(db, source, now) if source else None
    post.status = "scheduled"
    post.auto_publish = True
    post.publish_state = "pending"
    post.publish_error = ""
    post.updated_at = now
    pick.state = "scheduled"
    pick.error = ""
    pick.updated_at = now
    db.commit()
    publishing.wake()


def skip(db: Session, pick: AutopilotPick, *, now: datetime | None = None) -> None:
    now = now or utcnow()
    post = db.get(ScheduledPost, pick.post_id) if pick.post_id else None
    if post is not None and post.publish_state not in ("uploading", "remote_scheduled", "published"):
        post.status = "cancelled"
        post.auto_publish = False
        post.publish_state = ""
        post.updated_at = now
    pick.state = "skipped"
    pick.updated_at = now
    db.commit()


# ----------------------------------------------------------------------------------- views


def is_due(source: AutopilotSource, now: datetime) -> bool:
    if not source.enabled:
        return False
    if source.last_checked_at is None:
        return True
    return now - source.last_checked_at >= timedelta(hours=max(1, source.check_every_hours))


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def pick_view(db: Session, pick: AutopilotPick) -> dict[str, Any]:
    job = db.get(MediaJob, pick.media_job_id) if pick.media_job_id else None
    post = db.get(ScheduledPost, pick.post_id) if pick.post_id else None
    return {
        "id": pick.id,
        "source_id": pick.source_id,
        "external_id": pick.external_id,
        "url": pick.url,
        "title": pick.title,
        "thumbnail_url": pick.thumbnail_url,
        "ratio": pick.ratio,
        "score": pick.score,
        "topic": pick.topic or "",
        "state": pick.state,
        "error": pick.error,
        "media_job_id": pick.media_job_id,
        "job_status": job.status.value if job else None,
        "job_progress": job.progress if job else None,
        "post_id": pick.post_id,
        "post_title": post.title if post else None,
        "scheduled_at": _iso(post.scheduled_at) if post else None,
        "publish_state": post.publish_state if post else None,
        "published_url": post.published_url if post else None,
        "created_at": _iso(pick.created_at),
    }


def source_view(db: Session, source: AutopilotSource, now: datetime | None = None) -> dict[str, Any]:
    now = now or utcnow()
    counts: dict[str, int] = {}
    for (state,) in db.query(AutopilotPick.state).filter(AutopilotPick.source_id == source.id):
        counts[state] = counts.get(state, 0) + 1
    next_check = None
    if source.enabled:
        next_check = (
            now
            if source.last_checked_at is None
            else source.last_checked_at + timedelta(hours=max(1, source.check_every_hours))
        )
    return {
        "id": source.id,
        "name": source.name,
        "platform": source.platform,
        "kind": source.kind or "creator",
        "keywords": keyword_list(source),
        "url": source.url,
        "creator_id": source.creator_id,
        "followers": source.followers,
        "enabled": source.enabled,
        "preset_id": source.preset_id,
        "channel_id": source.channel_id,
        "min_ratio": source.min_ratio,
        "max_per_day": source.max_per_day,
        "max_age_days": source.max_age_days,
        "min_duration": source.min_duration,
        "max_duration": source.max_duration,
        "auto_publish": source.auto_publish,
        "check_every_hours": source.check_every_hours,
        "last_status": source.last_status,
        "last_error": source.last_error,
        "last_checked_at": _iso(source.last_checked_at),
        "last_found": source.last_found,
        "next_check_at": _iso(next_check),
        "picks_today": picks_today(db, source.id, now),
        "counts": counts,
    }


# ------------------------------------------------------------------------------------ loop

_wake = threading.Event()
_thread: threading.Thread | None = None


def wake() -> None:
    _wake.set()


def _loop() -> None:
    while True:
        _wake.wait(LOOP_SECONDS)
        _wake.clear()
        try:
            with _session() as db:
                advance(db)
        except Exception:  # noqa: BLE001
            logger.exception("Autopilot loop iteration failed")


def start() -> None:
    global _thread
    if _thread is not None:
        return
    _thread = threading.Thread(target=_loop, name="autopilot", daemon=True)
    _thread.start()

