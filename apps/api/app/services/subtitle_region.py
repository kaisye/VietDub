"""Find where a video's burned-in subtitles sit, so the blur layer can cover them.

A handful of frames spread over the video are OCR'd (RapidOCR, the same engine as
hardsub_ocr). Text boxes are grouped into horizontal bands by their vertical centre.
Subtitles are the band that (a) shows text in many of the sampled frames and (b) whose
text keeps changing; a logo, a channel handle or a title card shows the same text every
time and is ignored. Neighbouring subtitle bands (two-line or bilingual subtitles) are
merged. The result uses the ``hard_sub_blur_*`` convention: centre x/y, width/height as
fractions of the frame.
"""

from __future__ import annotations

import logging
import re
import statistics
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

from .hardsub_ocr import _load_ocr_engine, _ocr_image
from .subtitle import _probe_duration

logger = logging.getLogger(__name__)

SAMPLES = 16
FRAME_WIDTH = 960
MIN_CONFIDENCE = 0.6
MIN_BOX_HEIGHT = 0.012
MAX_BOX_HEIGHT = 0.15
MIN_COVERAGE = 0.35  # share of sampled frames showing text in the band
CENTER_TOLERANCE = 0.12  # a subtitle line is centred: |centre x - 0.5| below this
MAX_LINES = 3
MIN_VARIETY = 0.5  # distinct texts / frames with text; a static logo is ~1/frames
PAD_X = 0.03


@dataclass
class TextBox:
    frame: int
    left: float
    top: float
    right: float
    bottom: float
    text: str

    @property
    def cy(self) -> float:
        return (self.top + self.bottom) / 2

    @property
    def cx(self) -> float:
        return (self.left + self.right) / 2

    @property
    def height(self) -> float:
        return self.bottom - self.top


@dataclass
class Band:
    boxes: list[TextBox]

    @property
    def cy(self) -> float:
        return statistics.median(box.cy for box in self.boxes)

    @property
    def line_height(self) -> float:
        return statistics.median(box.height for box in self.boxes)

    @property
    def top(self) -> float:
        return min(box.top for box in self.boxes)

    @property
    def bottom(self) -> float:
        return max(box.bottom for box in self.boxes)

    def frame_texts(self) -> dict[int, str]:
        texts: dict[int, list[TextBox]] = {}
        for box in self.boxes:
            texts.setdefault(box.frame, []).append(box)
        return {frame: _key(" ".join(b.text for b in sorted(items, key=lambda b: b.left))) for frame, items in texts.items()}

    def coverage(self, frames: int) -> float:
        return len(self.frame_texts()) / max(1, frames)

    def variety(self) -> float:
        texts = self.frame_texts()
        return len(set(texts.values())) / max(1, len(texts))

    def consistent(self) -> bool:
        """One font size: in most frames the main line is within +-35 % of the usual height."""
        per_frame: dict[int, TextBox] = {}
        for box in self.boxes:
            current = per_frame.get(box.frame)
            if current is None or abs(box.cx - 0.5) < abs(current.cx - 0.5):
                per_frame[box.frame] = box
        heights = [box.height for box in per_frame.values()]
        median = statistics.median(heights)
        close = sum(1 for height in heights if abs(height - median) <= 0.35 * median)
        return close >= 0.6 * len(heights)

    def score(self, frames: int) -> float:
        return self.coverage(frames) * self.variety()

    def is_subtitle(self, frames: int, *, min_coverage: float = MIN_COVERAGE) -> bool:
        return (
            len(self.frame_texts()) >= 2
            and self.coverage(frames) >= min_coverage
            and self.variety() >= MIN_VARIETY
            and self.consistent()
        )


def _key(text: str) -> str:
    return re.sub(r"[\W_]+", "", text.lower())


def boxes_from_ocr(frame: int, result: Iterable[Any], width: int, height: int) -> list[TextBox]:
    """RapidOCR ``[[points], text, confidence]`` -> normalised boxes worth considering."""
    boxes = []
    for entry in result or []:
        try:
            points, text, confidence = entry[0], str(entry[1] or ""), float(entry[2])
        except (IndexError, TypeError, ValueError):
            continue
        if confidence < MIN_CONFIDENCE or len(_key(text)) < 2:
            continue
        xs = [float(p[0]) for p in points]
        ys = [float(p[1]) for p in points]
        box = TextBox(frame, min(xs) / width, min(ys) / height, max(xs) / width, max(ys) / height, text)
        if MIN_BOX_HEIGHT <= box.height <= MAX_BOX_HEIGHT and box.right - box.left >= 0.03:
            boxes.append(box)
    return boxes


def group_bands(boxes: list[TextBox]) -> list[Band]:
    bands: list[Band] = []
    for box in sorted(boxes, key=lambda b: b.cy):
        for band in bands:
            if abs(box.cy - band.cy) <= 0.6 * max(box.height, band.line_height):
                band.boxes.append(box)
                break
        else:
            bands.append(Band([box]))
    return bands


def region_from_boxes(boxes: list[TextBox], frames: int) -> dict[str, Any] | None:
    """The subtitle area as ``{x, y, width, height, ...}`` (centre-based fractions), or None."""
    # Subtitle lines are centred; side labels, logos and corner handles are not.
    centred = [box for box in boxes if abs(box.cx - 0.5) <= CENTER_TOLERANCE]
    all_bands = group_bands(centred)
    bands = [band for band in all_bands if band.is_subtitle(frames)]
    if not bands:
        return None
    best = max(bands, key=lambda band: band.score(frames))

    def near(band: Band, group: list[Band]) -> bool:
        top = min(b.top for b in group)
        bottom = max(b.bottom for b in group)
        gap = max(band.top - bottom, top - band.bottom)
        ratio = band.line_height / best.line_height
        return gap <= 1.2 * max(band.line_height, best.line_height) and 0.6 <= ratio <= 1.6

    # Second line / bilingual line right above or below (looser coverage: shorter lines are rarer).
    others = [band for band in all_bands if band is not best and band.is_subtitle(frames, min_coverage=MIN_COVERAGE / 2)]
    chosen = [best]
    changed = True
    while changed and len(chosen) < MAX_LINES:
        changed = False
        for band in others:
            if band not in chosen and near(band, chosen):
                chosen.append(band)
                changed = True
                break
    # Text all over the frame (slides, infographics): no single subtitle area stands out.
    rivals = [
        band for band in all_bands
        if band not in chosen
        and len(band.frame_texts()) >= 2
        and band.variety() >= MIN_VARIETY  # a fixed title or logo is no rival
        and band.coverage(frames) >= 0.6 * best.coverage(frames)
    ]
    if rivals:
        return None
    lines = [box for band in chosen for box in band.boxes]
    line_height = statistics.median(box.height for box in lines)
    left = max(0.0, min(box.left for box in lines) - PAD_X)
    right = min(1.0, max(box.right for box in lines) + PAD_X)
    # Subtitles grow from the centre: cover the widest line on both sides.
    half = max(0.5 - left, right - 0.5)
    left, right = max(0.0, 0.5 - half), min(1.0, 0.5 + half)
    top = max(0.0, min(box.top for box in lines) - 0.45 * line_height)
    bottom = min(1.0, max(box.bottom for box in lines) + 0.45 * line_height)
    return {
        "x": round((left + right) / 2, 4),
        "y": round((top + bottom) / 2, 4),
        "width": round(right - left, 4),
        "height": round(bottom - top, 4),
        "frames": frames,
        "frames_with_text": len(best.frame_texts()),
        "lines": len(chosen),
    }


def _sample_frames(video_path: Path, directory: Path, samples: int) -> list[Path]:
    duration = _probe_duration(video_path)
    if duration <= 0:
        return []
    start, end = duration * 0.04, duration * 0.96
    step = (end - start) / max(1, samples - 1)
    frames = []
    for index in range(samples):
        target = directory / f"f{index:03d}.jpg"
        command = [
            "ffmpeg", "-y", "-loglevel", "error", "-ss", f"{start + step * index:.3f}", "-i", str(video_path),
            "-frames:v", "1", "-vf", f"scale={FRAME_WIDTH}:-2", "-q:v", "3", str(target),
        ]
        try:
            subprocess.run(command, capture_output=True, timeout=60, check=False)
        except subprocess.TimeoutExpired:
            continue
        if target.is_file() and target.stat().st_size > 0:
            frames.append(target)
    return frames


def detect_subtitle_region(video_path: Path, source_language: str | None = None, *, samples: int = SAMPLES) -> dict[str, Any] | None:
    """OCR a few frames and return where the burned-in subtitles are, or None when there are none."""
    import cv2

    engine = _load_ocr_engine(source_language)
    boxes: list[TextBox] = []
    with tempfile.TemporaryDirectory(prefix="aether_subregion_") as directory:
        frames = _sample_frames(video_path, Path(directory), samples)
        for index, path in enumerate(frames):
            image = cv2.imread(str(path))
            if image is None:
                continue
            height, width = image.shape[:2]
            boxes.extend(boxes_from_ocr(index, _ocr_image(engine, path), width, height))
    region = region_from_boxes(boxes, len(frames))
    logger.info("Subtitle region for %s: %s (%d frames, %d text boxes)", video_path.name, region, len(frames), len(boxes))
    return region
