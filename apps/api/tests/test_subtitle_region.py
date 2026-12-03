from __future__ import annotations

import json

import pytest

from app.models import MediaJob
from app.services import subtitle_region as sr
from app.services.renderer import normalize_subtitle_style


def _line(frame, text, *, cx=0.5, cy=0.9, width=0.5, height=0.05):
    return sr.TextBox(frame, cx - width / 2, cy - height / 2, cx + width / 2, cy + height / 2, text)


def test_changing_centred_lines_are_found_and_static_text_is_ignored():
    boxes = []
    for frame in range(16):
        boxes.append(_line(frame, f"subtitle line number {frame}", width=0.4 + 0.02 * (frame % 5)))
        boxes.append(_line(frame, "@channel handle", cx=0.85, cy=0.05, width=0.2, height=0.03))  # corner watermark
        boxes.append(_line(frame, "BIG TITLE", cy=0.12, width=0.6, height=0.07))  # same title card every frame
    region = sr.region_from_boxes(boxes, 16)
    assert region is not None
    assert region["x"] == 0.5 and abs(region["y"] - 0.9) < 0.02
    assert 0.5 <= region["width"] <= 0.62  # widest line + padding, centred
    assert 0.06 < region["height"] < 0.12
    assert region["lines"] == 1 and region["frames_with_text"] == 16


def test_two_line_subtitles_are_merged():
    boxes = []
    for frame in range(12):
        boxes.append(_line(frame, f"first line {frame}", cy=0.84))
        if frame % 2 == 0:
            boxes.append(_line(frame, f"second line {frame}", cy=0.9))
    region = sr.region_from_boxes(boxes, 12)
    assert region["lines"] == 2
    assert region["y"] - region["height"] / 2 < 0.82 and region["y"] + region["height"] / 2 > 0.92


def test_no_subtitles_when_text_is_rare_or_everywhere():
    rare = [_line(frame, f"text {frame}") for frame in range(3)]
    assert sr.region_from_boxes(rare, 16) is None
    # Slides: centred text at many heights, each about as frequent as the others.
    slides = [_line(frame, f"slide {frame} row {row}", cy=0.2 + 0.15 * row) for frame in range(10) for row in range(4)]
    assert sr.region_from_boxes(slides, 16) is None


def test_side_labels_do_not_stretch_the_area():
    boxes = []
    for frame in range(16):
        boxes.append(_line(frame, f"subtitle {frame}", width=0.3))
        boxes.append(_line(frame, f"Planet {frame} 12 742 km", cx=0.82, cy=0.88, width=0.2, height=0.09))
    region = sr.region_from_boxes(boxes, 16)
    assert region["width"] < 0.45


def test_ocr_results_are_normalised_and_filtered():
    result = [
        [[[100, 900], [500, 900], [500, 950], [100, 950]], "字幕 hello", 0.95],
        [[[10, 10], [20, 10], [20, 15], [10, 15]], "ab", 0.95],  # too small
        [[[100, 100], [600, 100], [600, 150], [100, 150]], "low", 0.3],  # low confidence
        [[[100, 200], [600, 200], [600, 250], [100, 250]], "!", 0.99],  # no letters
    ]
    boxes = sr.boxes_from_ocr(3, result, 1000, 1000)
    assert len(boxes) == 1
    box = boxes[0]
    assert (box.frame, round(box.left, 2), round(box.top, 2), round(box.bottom, 2)) == (3, 0.1, 0.9, 0.95)


def test_style_flag_is_normalised():
    assert normalize_subtitle_style({})["hard_sub_blur_auto"] is False
    assert normalize_subtitle_style({"hard_sub_blur_auto": 1})["hard_sub_blur_auto"] is True


class _Db:
    def commit(self):
        pass


def _job_with_style(style):
    from app.services.production_configuration import resolve_configuration, stable_json

    resolved = resolve_configuration(overrides={"subtitle": {"style_overrides": style}})
    job = MediaJob(video_url="https://example.com/v.mp4", logs="")
    job.configuration_snapshot_json = stable_json(resolved.configuration.model_dump(mode="json"))
    return job, resolved.configuration


@pytest.mark.parametrize("found", [True, False])
def test_worker_writes_the_region_into_the_snapshot_once(monkeypatch, tmp_path, found):
    from app import worker

    region = {"x": 0.5, "y": 0.91, "width": 0.7, "height": 0.1, "frames": 16, "frames_with_text": 12, "lines": 1}
    calls = []
    monkeypatch.setattr(sr, "detect_subtitle_region", lambda path, lang=None: calls.append(path) or (region if found else None))
    monkeypatch.setattr(worker, "_set_step", lambda *a, **k: None)
    monkeypatch.setattr(worker, "_persist_job_log", lambda job: None)
    job, configuration = _job_with_style({"hard_sub_blur_auto": True})

    updated = worker._auto_blur_hard_subtitles(_Db(), job, tmp_path / "v.mp4", configuration)
    style = updated.subtitle.style_snapshot
    assert style["hard_sub_blur_auto"] is False
    assert style["hard_sub_blur_enabled"] is found
    if found:
        assert (style["hard_sub_blur_y"], style["hard_sub_blur_width"]) == (0.91, 0.7)
        assert (style["position_x"], style["position_y"]) == (0.5, 0.91)  # new subtitles centred in the blur
    saved = json.loads(job.configuration_snapshot_json)["subtitle"]["style_snapshot"]
    assert saved["hard_sub_blur_auto"] is False and saved["hard_sub_blur_enabled"] is found
    assert "Auto blur" in job.logs

    # A resumed run does not look again.
    worker._auto_blur_hard_subtitles(_Db(), job, tmp_path / "v.mp4", updated)
    assert len(calls) == 1


def test_worker_skips_when_not_asked(monkeypatch, tmp_path):
    from app import worker

    monkeypatch.setattr(sr, "detect_subtitle_region", lambda *a, **k: pytest.fail("should not run"))
    job, configuration = _job_with_style({})
    assert worker._auto_blur_hard_subtitles(_Db(), job, tmp_path / "v.mp4", configuration) is configuration
