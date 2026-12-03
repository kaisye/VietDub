from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import database
from app.autopilot_api import router as autopilot_router
from app.models import AutopilotPick, AutopilotSource, Channel, MediaJob, MediaJobStatus, ProductionPreset, ScheduledPost, ViralVideo
from app.services import autopilot
from app.services.viral.providers import VideoItem

from test_channels_support import channels_env  # noqa: F401 - fixture

NOW = datetime(2026, 12, 3, 3, 0, 0)
SEC_UID = "MS4wLjABAAAAtest_creator-1"


def _aweme(aweme_id: str, likes: int, *, days_ago: float = 2, duration_ms: int = 60_000, images: int = 0, desc: str = "视频"):
    created = NOW - timedelta(days=days_ago)
    return {
        "aweme_id": aweme_id,
        "desc": f"{desc} {aweme_id}",
        "create_time": int(created.replace(tzinfo=timezone.utc).timestamp()),
        "duration": duration_ms,
        "images": images,
        "statistics": {"play_count": 0, "digg_count": likes, "comment_count": likes // 20, "share_count": likes // 50, "collect_count": likes // 30},
        "author": {"nickname": "Tác giả", "sec_uid": SEC_UID, "follower_count": 500_000},
        "video": {"cover": {"url_list": [f"https://p.douyinpic.com/{aweme_id}.jpg"]}},
    }


@pytest.fixture
def ap(channels_env, monkeypatch):  # noqa: F811
    app = FastAPI()
    app.include_router(autopilot_router)
    Session = channels_env["Session"]

    def override_db():
        db = Session()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[database.get_db] = override_db
    monkeypatch.setattr(autopilot, "utcnow", lambda: NOW)
    monkeypatch.setattr(autopilot.cc, "utcnow", lambda: NOW)
    monkeypatch.setattr(autopilot.publishing, "wake", lambda: None)
    monkeypatch.setattr(autopilot, "wake", lambda: None)
    monkeypatch.setattr(autopilot, "_vietnamese_title", lambda db, pick: f"VI {pick.external_id}")

    def fake_start_job(db, source, pick, row):
        job = MediaJob(video_url=pick.url, source_title=pick.title, preset_id=source.preset_id, status=MediaJobStatus.queued)
        db.add(job)
        db.flush()
        pick.media_job_id = job.id
        if row is not None:
            row.media_job_id = job.id

    monkeypatch.setattr(autopilot, "start_job", fake_start_job)
    with Session() as db:
        page = Channel(
            platform="facebook", name="VietNote", source="oauth", status="connected", external_id="1234",
            scopes="pages_show_list pages_manage_posts",
        )
        preset = ProductionPreset(name="TikTok giọng nam", category="Setup")
        db.add_all([page, preset])
        db.commit()
        ids = {"page_id": page.id, "preset_id": preset.id}
    return {**channels_env, **ids, "client": TestClient(app)}


def _source(ap, **extra):
    body = {
        "url": f"https://www.douyin.com/user/{SEC_UID}?from_tab_name=main&modal_id=7400000000000000001",
        "preset_id": ap["preset_id"],
        "channel_id": ap["page_id"],
        "max_per_day": 2,
        **extra,
    }
    res = ap["client"].post("/api/autopilot/sources", json=body)
    assert res.status_code == 201, res.text
    return res.json()


def _ingest(ap, source_id, items, status="ok"):
    res = ap["client"].post(
        f"/api/autopilot/sources/{source_id}/ingest",
        json={"status": status, "profile": {"nickname": "Tác giả", "follower_count": 500_000}, "items": items, "tz_offset_minutes": 420},
    )
    assert res.status_code == 200, res.text
    return res.json()


def _finish_job(ap, job_id):
    with ap["Session"]() as db:
        job = db.get(MediaJob, job_id)
        job.status = MediaJobStatus.ready
        job.output_url = "/storage/outputs/x.mp4"
        db.commit()


def _advance(ap):
    with ap["Session"]() as db:
        return autopilot.advance(db, NOW)


# -- pure selection -----------------------------------------------------------------------
def _item(ext, likes, *, days_ago=2.0, duration=60.0):
    return (
        VideoItem(platform="douyin", external_id=ext, url="", likes=likes, comments=0, shares=0, collects=0,
                  published_at=NOW - timedelta(days=days_ago), duration=duration),
        {},
    )


def test_choose_picks_outliers_against_the_creators_median():
    source = AutopilotSource(min_ratio=2.0, max_age_days=30, min_duration=15, max_duration=600)
    normal = [_item(f"n{i}", likes) for i, likes in enumerate((900, 1000, 1000, 1000, 1100, 1200, 1000, 950))]
    items = normal + [_item("d", 5000), _item("e", 3000), _item("f", 1500),
                      _item("old", 90_000, days_ago=90), _item("long", 90_000, duration=3600), _item("done", 90_000)]
    chosen, summary = autopilot.choose(source, items, taken={"done"}, budget=5, now=NOW)
    assert summary["median"] == 1150
    assert [(item.external_id, ratio) for item, ratio in chosen] == [("d", 4.35), ("e", 2.61)]
    assert (summary["too_old"], summary["length"], summary["done"]) == (1, 1, 1)


def test_choose_respects_the_daily_budget():
    source = AutopilotSource(min_ratio=1.5, max_age_days=30, min_duration=0, max_duration=600)
    items = [_item(str(i), 100) for i in range(5)] + [_item("x", 1000), _item("y", 900)]
    chosen, _ = autopilot.choose(source, items, taken=set(), budget=1, now=NOW)
    assert [item.external_id for item, _ in chosen] == ["x"]
    chosen, _ = autopilot.choose(source, items, taken=set(), budget=0, now=NOW)
    assert chosen == []


# -- API flow -----------------------------------------------------------------------------
def test_creator_link_is_normalised_and_unique(ap):
    source = _source(ap)
    assert source["url"] == f"https://www.douyin.com/user/{SEC_UID}"
    assert source["channel_name"] == "VietNote" and source["channel_problem"] is None
    dup = ap["client"].post("/api/autopilot/sources", json={"url": f"https://douyin.com/user/{SEC_UID}"})
    assert dup.status_code == 409
    bad = ap["client"].post("/api/autopilot/sources", json={"url": "https://www.douyin.com/video/7400000000000000001"})
    assert bad.status_code == 422
    due = ap["client"].get("/api/autopilot/due").json()
    assert [row["id"] for row in due] == [source["id"]]


def test_ingest_picks_dubs_and_drafts_posts_for_approval(ap):
    source = _source(ap)
    items = [_aweme(f"1{i}", 1000 + i * 10) for i in range(6)]
    items += [_aweme("900", 20_000), _aweme("901", 8_000), _aweme("902", 6_000), _aweme("photo", 99_000, images=4)]
    out = _ingest(ap, source["id"], items)
    assert out["status"] == "ok"
    assert [p["external_id"] for p in out["picked"]] == ["900", "901"]  # best first, 2/day
    assert out["source"]["name"] == "Tác giả" and out["source"]["last_found"] == 9  # photo post dropped
    assert all(p["state"] == "dubbing" and p["media_job_id"] for p in out["picked"])
    with ap["Session"]() as db:
        assert db.query(ViralVideo).filter_by(platform="douyin").count() == 9
        assert db.query(ViralVideo).filter_by(external_id="900").one().media_job_id

    # Read again the same day: nothing new (already picked, and the budget is spent).
    again = _ingest(ap, source["id"], items)
    assert again["picked"] == [] and again["summary"]["budget"] == 0
    assert ap["client"].get("/api/autopilot/due").json() == []

    # Job finishes -> a draft post on the Page at the next free slot, waiting for approval.
    first = out["picked"][0]
    _finish_job(ap, first["media_job_id"])
    assert _advance(ap) == 1
    picks = {p["external_id"]: p for p in ap["client"].get("/api/autopilot/picks").json()}
    drafted = picks["900"]
    assert drafted["state"] == "review" and drafted["post_title"] == "VI 900"
    assert picks["901"]["state"] == "dubbing"
    with ap["Session"]() as db:
        post = db.get(ScheduledPost, drafted["post_id"])
        assert (post.platform, post.channel_id, post.status, post.auto_publish) == ("facebook", ap["page_id"], "draft", False)
        assert post.media_job_id == first["media_job_id"] and post.scheduled_at > NOW
        assert "douyin.com/video/900" in post.notes

    approved = ap["client"].post(f"/api/autopilot/picks/{drafted['id']}/approve").json()
    assert approved["state"] == "scheduled" and approved["publish_state"] == "pending"
    with ap["Session"]() as db:
        post = db.get(ScheduledPost, drafted["post_id"])
        assert (post.status, post.auto_publish) == ("scheduled", True)
        post.status = "published"
        db.commit()
    _advance(ap)
    assert {p["external_id"]: p["state"] for p in ap["client"].get("/api/autopilot/picks").json()}["900"] == "published"


def test_auto_publish_sources_schedule_directly_and_failures_are_reported(ap):
    source = _source(ap, auto_publish=True, max_per_day=3)
    items = [_aweme(f"1{i}", 1000) for i in range(5)] + [_aweme("900", 9000), _aweme("901", 9000)]
    picked = _ingest(ap, source["id"], items)["picked"]
    _finish_job(ap, picked[0]["media_job_id"])
    with ap["Session"]() as db:
        job = db.get(MediaJob, picked[1]["media_job_id"])
        job.status = MediaJobStatus.failed
        job.error_message = "Tải video thất bại"
        db.commit()
    _advance(ap)
    picks = {p["id"]: p for p in ap["client"].get("/api/autopilot/picks").json()}
    assert picks[picked[0]["id"]]["state"] == "scheduled"
    assert picks[picked[0]["id"]]["publish_state"] == "pending"
    assert (picks[picked[1]["id"]]["state"], picks[picked[1]["id"]]["error"]) == ("failed", "Tải video thất bại")


def test_skipping_cancels_the_draft(ap):
    source = _source(ap)
    picked = _ingest(ap, source["id"], [_aweme(f"1{i}", 1000) for i in range(5)] + [_aweme("900", 9000)])["picked"]
    _finish_job(ap, picked[0]["media_job_id"])
    _advance(ap)
    skipped = ap["client"].post(f"/api/autopilot/picks/{picked[0]['id']}/skip").json()
    assert skipped["state"] == "skipped"
    with ap["Session"]() as db:
        assert db.get(ScheduledPost, skipped["post_id"]).status == "cancelled"


def test_blocked_reads_are_recorded_without_picking(ap):
    source = _source(ap)
    out = _ingest(ap, source["id"], [], status="verify")
    assert out["status"] == "verify" and out["picked"] == []
    assert out["source"]["last_status"] == "verify"
    with ap["Session"]() as db:
        assert db.query(AutopilotPick).count() == 0


def test_disabled_sources_read_but_never_pick(ap):
    source = _source(ap, enabled=False)
    out = _ingest(ap, source["id"], [_aweme(f"1{i}", 1000) for i in range(5)] + [_aweme("900", 9000)])
    assert out["picked"] == [] and out["summary"]["budget"] == 0
    assert ap["client"].get("/api/autopilot/due").json() == []


def test_without_a_page_the_pick_stops_at_ready(ap):
    source = _source(ap, channel_id=None)
    picked = _ingest(ap, source["id"], [_aweme(f"1{i}", 1000) for i in range(5)] + [_aweme("900", 9000)])["picked"]
    _finish_job(ap, picked[0]["media_job_id"])
    _advance(ap)
    assert ap["client"].get("/api/autopilot/picks").json()[0]["state"] == "ready"


def test_sources_can_be_updated_and_deleted(ap):
    source = _source(ap)
    res = ap["client"].patch(f"/api/autopilot/sources/{source['id']}", json={"min_ratio": 3, "auto_publish": True, "channel_id": None})
    assert res.status_code == 200, res.text
    assert (res.json()["min_ratio"], res.json()["auto_publish"], res.json()["channel_id"]) == (3, True, None)
    bad = ap["client"].patch(f"/api/autopilot/sources/{source['id']}", json={"min_duration": 300, "max_duration": 100})
    assert bad.status_code == 422
    assert ap["client"].delete(f"/api/autopilot/sources/{source['id']}").status_code == 204
    assert ap["client"].get("/api/autopilot/sources").json() == []


# ------------------------------------------------------------------------------ world news


def _news(aweme_id: str, likes: int, *, hours_ago: float, desc: str, author: str = "新闻号"):
    raw = _aweme(aweme_id, likes, days_ago=hours_ago / 24, desc=desc)
    raw["author"] = {"nickname": author, "sec_uid": f"sec_{aweme_id}", "follower_count": 1_000_000}
    return raw


def _classify_by_caption(entries, recent):
    """Stand-in for the LLM: 'world' / 'story' / 'repeat' read from the caption."""
    out = {}
    for external_id, _account, caption in entries:
        story = caption.split("|")[1].rsplit(" ", 1)[0]  # _aweme appends the id to the caption
        out[external_id] = {"world": "WORLD" in caption, "story": story, "repeat": story in recent}
    return out


def test_world_news_source_is_unique_and_keywords_are_editable(ap):
    client = ap["client"]
    created = client.post("/api/autopilot/sources", json={"kind": "world_news", "preset_id": ap["preset_id"]})
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["kind"] == "world_news" and body["name"] == "Tin thế giới"
    assert body["keywords"] == list(autopilot.WORLD_NEWS_KEYWORDS)
    assert (body["max_age_days"], body["check_every_hours"]) == (2, 3)
    assert client.post("/api/autopilot/sources", json={"kind": "world_news"}).status_code == 409

    patched = client.patch(f"/api/autopilot/sources/{body['id']}", json={"keywords": [" 国际新闻 ", "", "俄乌", "国际新闻"]})
    assert patched.json()["keywords"] == ["国际新闻", "俄乌"]
    assert client.patch(f"/api/autopilot/sources/{body['id']}", json={"keywords": ["  "]}).status_code == 422

    due = client.get("/api/autopilot/due").json()
    assert due == [{"id": body["id"], "url": "", "name": "Tin thế giới", "kind": "world_news", "keywords": ["国际新闻", "俄乌"]}]
    # A creator link still works next to it.
    assert _source(ap)["kind"] == "creator"


def test_world_news_picks_fast_rising_world_stories_once(ap, monkeypatch):
    client = ap["client"]
    monkeypatch.setattr(autopilot, "classify_world_news", _classify_by_caption)
    source = client.post(
        "/api/autopilot/sources", json={"kind": "world_news", "preset_id": ap["preset_id"], "channel_id": ap["page_id"], "max_per_day": 5}
    ).json()
    items = [
        _news("1", 90_000, hours_ago=3, desc="WORLD|Earthquake in Japan"),
        _news("2", 80_000, hours_ago=3, desc="WORLD|Earthquake in Japan", author="另一个号"),  # same story
        _news("3", 70_000, hours_ago=2, desc="China|Local festival"),  # domestic
        _news("4", 60_000, hours_ago=4, desc="WORLD|US election result"),
        _news("5", 1_000, hours_ago=10, desc="WORLD|Slow story"),  # below the bar
        _news("6", 900_000, hours_ago=24 * 5, desc="WORLD|Old story"),  # too old
        _news("7", 2_000, hours_ago=12, desc="WORLD|Another slow one"),
    ] + [_news(f"s{i}", 3_000, hours_ago=8, desc=f"WORLD|filler {i}") for i in range(4)]
    payload = {"status": "ok", "items": items + [items[0]]}  # duplicates across queries are fine
    result = client.post(f"/api/autopilot/sources/{source['id']}/ingest", json=payload).json()
    assert result["status"] == "ok", result
    assert [p["external_id"] for p in result["picked"]] == ["1", "4"], result["summary"]
    assert [p["topic"] for p in result["picked"]] == ["Earthquake in Japan", "US election result"]
    summary = result["summary"]
    assert (summary["too_old"], summary["domestic"], summary["repeat"]) == (1, 1, 1)
    assert summary["below"] >= 1

    # The next read: the same stories (also from new videos) are not dubbed again.
    again = [
        _news("8", 95_000, hours_ago=1, desc="WORLD|Earthquake in Japan", author="第三个号"),
        _news("9", 50_000, hours_ago=1, desc="WORLD|Flood in Brazil"),
        _news("10", 500, hours_ago=6, desc="WORLD|Quiet"),
        _news("11", 400, hours_ago=6, desc="WORLD|Quiet 2"),
    ]
    result = client.post(f"/api/autopilot/sources/{source['id']}/ingest", json={"status": "ok", "items": again}).json()
    assert [p["external_id"] for p in result["picked"]] == ["9"]
    assert result["summary"]["repeat"] == 1
    with ap["Session"]() as db:
        assert db.query(AutopilotSource).get(source["id"]).creator_id == ""


def test_world_news_without_llm_picks_nothing_and_says_why(ap, monkeypatch):
    from app.services.viral import llm

    def unavailable(entries, recent):
        raise llm.LLMUnavailable("not_configured", "Chưa cấu hình nhà cung cấp AI.")

    monkeypatch.setattr(autopilot, "classify_world_news", unavailable)
    client = ap["client"]
    source = client.post("/api/autopilot/sources", json={"kind": "world_news", "preset_id": ap["preset_id"]}).json()
    items = [_news(str(i), 10_000 * (i + 1), hours_ago=2, desc=f"WORLD|story {i}") for i in range(4)]
    result = client.post(f"/api/autopilot/sources/{source['id']}/ingest", json={"status": "ok", "items": items}).json()
    assert result["picked"] == []
    assert "Chưa lọc được tin thế giới" in result["source"]["last_error"]
    assert "Chưa cấu hình" in result["summary"]["error"]


def test_classify_world_news_reads_the_llm_answer(monkeypatch):
    from app.services.viral import llm

    seen = {}

    async def fake_complete_json(system, user):
        seen["user"] = user
        return {"items": [{"n": 0, "world": True, "story": "  Flood   in Brazil ", "repeat": False}, {"n": 1, "world": "yes"}, {"n": 7}, "junk"]}

    monkeypatch.setattr(llm, "complete_json", fake_complete_json)
    out = autopilot.classify_world_news([("a", "号", "巴西洪水"), ("b", "号", "本地新闻")], ["Earthquake in Japan"])
    assert out == {
        "a": {"world": True, "story": "Flood in Brazil", "repeat": False},
        "b": {"world": False, "story": "", "repeat": False},
    }
    assert "Earthquake in Japan" in seen["user"] and "巴西洪水" in seen["user"]
