"""Local camera capture and desk-zone person detection."""

from __future__ import annotations

import logging
import os
import sys
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from shutil import which
from statistics import median
from subprocess import run
from time import monotonic
from typing import TYPE_CHECKING

from .config import save_desk_zones
from .picodet import INPUT_SIZE as PICODET_INPUT_SIZE, PicoDet
from .preview import publish_preview
from .zone_editor import ZoneEditor

if TYPE_CHECKING:
    from numpy import float32
    from numpy.typing import NDArray


PERSON_CLASS = 15  # Person in the MobileNet-SSD PASCAL VOC label set.
DEFAULT_WEIGHTS = "models/mobilenet_iter_73000.caffemodel"
DEFAULT_MODEL_CONFIG = "models/deploy.prototxt"
LOGGER = logging.getLogger(__name__)
PREVIEW_TRACK_SECONDS = 3.0
PREVIEW_REACQUIRE_SECONDS = 0.6
PREVIEW_LOW_CONFIDENCE = 0.15


@dataclass(frozen=True)
class _Person:
    box: tuple[float, float, float, float]
    confidence: float

    @property
    def center(self):
        left, top, right, bottom = self.box
        return (left + right) / 2, (top + bottom) / 2

    def overlaps(self, other: _Person) -> bool:
        intersection = self._intersection(other)
        # Cropped and full-frame detections can enclose the same person at different scales.
        return intersection > 0.25 * (self.area + other.area - intersection) or (
            intersection >= 0.85 * min(self.area, other.area)
        )

    def iou(self, other: _Person) -> float:
        intersection = self._intersection(other)
        return intersection / (self.area + other.area - intersection)

    @property
    def area(self) -> float:
        left, top, right, bottom = self.box
        return (right - left) * (bottom - top)

    def _intersection(self, other: _Person) -> float:
        left, top, right, bottom = self.box
        x0, y0, x1, y1 = other.box
        shared_width = max(0, min(right, x1) - max(left, x0))
        shared_height = max(0, min(bottom, y1) - max(top, y0))
        return shared_width * shared_height


@dataclass(frozen=True)
class _PreviewTrack:
    person: _Person
    detected_at: float
    seen_at: float
    points: NDArray[float32] | None = None


class _PreviewTracker:
    """Follow image features for short gaps between detections in the preview."""

    def __init__(self, cv2):
        self._cv2 = cv2
        self._previous_gray = None
        self._previous_tick = None
        self._tracks: list[_PreviewTrack] = []

    def update(self, frame, detections: list[_Person], now: float, confidence: float) -> list[_PreviewTrack]:
        height, width = frame.shape[:2]
        scale = min(1, 640 / max(height, width))
        if scale < 1:
            size = max(2, round(width * scale)), max(2, round(height * scale))
            frame = self._cv2.resize(frame, size, interpolation=self._cv2.INTER_AREA)
        gray = self._cv2.cvtColor(frame, self._cv2.COLOR_BGR2GRAY)
        previous_gray, self._previous_gray = self._previous_gray, gray
        previous_tick, self._previous_tick = self._previous_tick, now

        tracks = [_PreviewTrack(person, now, now) for person in detections if person.confidence >= confidence]
        weak = [person for person in detections if person.confidence < confidence]
        dormant = []
        if previous_gray is not None and previous_gray.shape == gray.shape:
            for previous in self._tracks:
                if now - previous.detected_at > PREVIEW_TRACK_SECONDS or any(
                    previous.person.overlaps(track.person) for track in tracks
                ):
                    continue
                tracked = None
                if previous.seen_at == previous_tick:
                    tracked = self._follow(previous_gray, gray, previous, now)
                elif now - previous.seen_at > PREVIEW_REACQUIRE_SECONDS:
                    continue

                reference = tracked.person if tracked is not None else previous.person
                if any(reference.overlaps(track.person) for track in tracks):
                    continue
                # Weak boxes can adjust the shape of an existing track as a person turns.
                candidates = ((reference.iou(person), person.confidence, i) for i, person in enumerate(weak))
                overlap, _, index = max(candidates, default=(0, 0, -1))
                if overlap >= 0.20 and not any(weak[index].overlaps(track.person) for track in tracks):
                    tracked = _PreviewTrack(weak.pop(index), previous.detected_at, now)
                if tracked is not None:
                    tracks.append(tracked)
                elif now - previous.seen_at <= PREVIEW_REACQUIRE_SECONDS:
                    dormant.append(_PreviewTrack(previous.person, previous.detected_at, previous.seen_at))
        self._tracks = tracks + dormant
        return tracks

    def _features(self, gray, person: _Person):
        height, width = gray.shape
        left, top, right, bottom = person.box
        # Focus on the middle of the person box to reduce background features.
        dx, dy = (right - left) * 0.2, (bottom - top) * 0.2
        x0, x1 = round((left + dx) * width), round((right - dx) * width)
        y0, y1 = round((top + dy) * height), round((bottom - dy) * height)
        if x1 - x0 < 5 or y1 - y0 < 5:
            return None
        points = self._cv2.goodFeaturesToTrack(gray[y0:y1, x0:x1], 30, 0.02, 4)
        if points is not None:
            points += (x0, y0)
        return points

    def _follow(self, previous_gray, gray, track: _PreviewTrack, now: float) -> _PreviewTrack | None:
        points = track.points
        if points is None:
            points = self._features(previous_gray, track.person)
        if points is None or len(points) < 4:
            return None

        forward, forward_ok, error = self._cv2.calcOpticalFlowPyrLK(previous_gray, gray, points, None)
        if forward is None:
            return None
        backward, backward_ok, _ = self._cv2.calcOpticalFlowPyrLK(gray, previous_gray, forward, None)
        if backward is None:
            return None

        round_trip = abs(backward - points).reshape(-1, 2).max(axis=1)
        valid = (forward_ok.ravel() != 0) & (backward_ok.ravel() != 0)
        valid &= (round_trip <= 1.5) & (error.ravel() < 25)
        moved = forward[valid]
        if len(moved) < max(4, (len(points) + 1) // 2):
            return None

        movement = (moved - points[valid]).reshape(-1, 2)
        height, width = gray.shape
        dx = float(median(movement[:, 0])) / width
        dy = float(median(movement[:, 1])) / height
        x, y = track.person.center
        if not (0 <= x + dx <= 1 and 0 <= y + dy <= 1):
            return None
        left, top, right, bottom = track.person.box
        box = max(0, left + dx), max(0, top + dy), min(1, right + dx), min(1, bottom + dy)
        return _PreviewTrack(_Person(box, track.person.confidence), track.detected_at, now, moved)


def load_opencv():
    try:
        import cv2
    except ImportError as error:
        raise RuntimeError("Camera mode requires OpenCV (python3-opencv on Raspberry Pi OS).") from error
    return cv2


class CameraCapture:
    def __init__(self, camera: dict):
        self._config = camera
        self._backend = camera.get("backend", "picamera2")
        self._capture = None
        self._cv2 = load_opencv()

    def __enter__(self):
        if self._backend == "rtsp":
            from .rtsp import RtspCapture

            self._capture = RtspCapture(self._cv2, self._config)
            return self

        index = self._config.get("device", 0)
        size = self._config.get("width", 640), self._config.get("height", 480)
        try:
            if self._backend == "picamera2":
                self._open_picamera(index, size)
            elif self._backend == "usb":
                self._open_usb(index, size)
            else:
                raise ValueError(f"Unknown camera backend {self._backend!r}.")
        except Exception as error:
            with suppress(Exception):
                self._close()
            raise RuntimeError(f"Could not start {self._backend} camera {index}: {error}") from error
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        try:
            self._close()
        except Exception as error:
            if exc_type is None:
                raise RuntimeError(f"Could not close the camera: {error}") from error

    def _open_picamera(self, index, size):
        try:
            from libcamera import controls
            from picamera2 import Picamera2
        except ImportError as error:
            raise RuntimeError("Install python3-picamera2 and run with Raspberry Pi OS system Python.") from error

        self._capture = Picamera2(index)
        sensor = self._config.get("sensor")
        sensor_options = {"sensor": sensor} if sensor is not None else {}
        # Picamera2 packs RGB888 as B, G, R in Python, matching OpenCV.
        config = self._capture.create_video_configuration(
            main={"size": size, "format": "RGB888"},
            buffer_count=2,
            queue=False,
            **sensor_options,
        )
        self._capture.configure(config)
        if "AfMode" in self._capture.camera_controls:
            self._capture.set_controls({"AfMode": controls.AfModeEnum.Continuous})
        self._capture.start()

    def _open_usb(self, index, size):
        self._capture = self._cv2.VideoCapture(index)
        if not self._capture.isOpened():
            raise RuntimeError("Device could not be opened. Check the camera index and close other camera apps.")
        self._capture.set(self._cv2.CAP_PROP_FRAME_WIDTH, size[0])
        self._capture.set(self._cv2.CAP_PROP_FRAME_HEIGHT, size[1])

    def _close(self):
        capture, self._capture = self._capture, None
        if capture is None:
            return
        if self._backend == "picamera2":
            capture.close()
        else:
            capture.release()

    def read_frame(self):
        if self._capture is None:
            raise RuntimeError("Camera is not open.")
        if self._backend == "rtsp":
            return self._capture.read_frame()
        try:
            if self._backend == "picamera2":
                job = self._capture.capture_array(wait=False)
                frame = job.get_result(timeout=5.0)
            else:
                success, frame = self._capture.read()
                if not success:
                    frame = None
        except Exception as error:
            raise RuntimeError(f"Could not capture a frame ({type(error).__name__}): {error}") from error
        if frame is None or frame.size == 0:
            raise RuntimeError("The camera returned no image.")
        return frame


class CameraSource(CameraCapture):
    def __init__(self, camera: dict, desks: list[dict]):
        super().__init__(camera)
        self._desks = desks
        self._confidence = camera.get("confidence", 0.5)
        self._preview_detections = (set(), ())

    def __enter__(self):
        self._net = self._load_detector()
        self._contrast = self._cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
        return super().__enter__()

    def _load_detector(self):
        model = Path(self._config.get("model", DEFAULT_WEIGHTS))
        if not model.is_file():
            raise RuntimeError(f"Missing model file {model}. See the model download steps in README.md.")
        if model.suffix.lower() == ".onnx":
            try:
                detector = PicoDet(self._cv2, model)
            except self._cv2.error as error:
                raise RuntimeError(f"Could not load the PicoDet model: {error}") from error
            LOGGER.info("Person detector: PicoDet 416 (%s)", model.name)
            return detector

        if not hasattr(self._cv2.dnn, "readNetFromCaffe"):
            raise RuntimeError(
                "The MobileNet-SSD detector needs OpenCV 4.x with Caffe support. "
                "Use the python3-opencv package on Raspberry Pi OS."
            )
        model_config = Path(self._config.get("model_config", DEFAULT_MODEL_CONFIG))
        if not model_config.is_file():
            raise RuntimeError(f"Missing model file {model_config}. See the model download steps in README.md.")
        try:
            return self._cv2.dnn.readNetFromCaffe(str(model_config), str(model))
        except self._cv2.error as error:
            raise RuntimeError(f"Could not load the MobileNet-SSD model: {error}") from error

    def _people_in_frame(self, frame, *, preview=False):
        minimum = min(PREVIEW_LOW_CONFIDENCE, self._confidence) if preview else self._confidence
        try:
            detections = self._detect_people(frame, minimum)
            if isinstance(self._net, PicoDet) and not any(
                person.confidence >= self._confidence for person in detections
            ):
                # Keep full-scene context. An isolated jacket on a chair can resemble a person.
                adjusted = self._cv2.resize(
                    frame, (PICODET_INPUT_SIZE, PICODET_INPUT_SIZE), interpolation=self._cv2.INTER_CUBIC
                )
                detections.extend(self._detect_people(self._enhance_contrast(adjusted), minimum))
            confirmed = []
            for person in sorted(detections, key=lambda candidate: candidate.confidence, reverse=True):
                if person.confidence >= self._confidence and not any(person.overlaps(hit) for hit in confirmed):
                    confirmed.append(person)
            weak = [person for person in detections if person.confidence < self._confidence]
            if not isinstance(self._net, PicoDet):
                occupied = self._occupied_desks(confirmed)
                for desk in self._desks:
                    if desk["id"] in occupied:
                        continue
                    for person in self._detect_near_desk(frame, desk["zone"], minimum):
                        if person.confidence < self._confidence:
                            weak.append(person)
                        elif not any(person.overlaps(existing) for existing in confirmed):
                            confirmed.append(person)
                            occupied.update(self._occupied_desks([person]))
            return confirmed + [person for person in weak if not any(person.overlaps(hit) for hit in confirmed)]
        except self._cv2.error as error:
            raise RuntimeError(f"Person detection failed: {error}") from error

    def _detect_people(self, frame, minimum):
        if isinstance(self._net, PicoDet):
            return [_Person(box, score) for box, score in self._net.detect(frame, minimum)]

        blob = self._cv2.dnn.blobFromImage(
            frame, 1 / 127.5, (300, 300), (127.5, 127.5, 127.5)
        )
        self._net.setInput(blob)
        detections = self._net.forward()
        people = []
        for row in detections[0, 0]:
            confidence = float(row[2])
            if not (row[1] == PERSON_CLASS and confidence >= minimum):
                continue
            left, top, right, bottom = map(float, row[3:7].clip(0, 1))
            if left < right and top < bottom:
                people.append(_Person((left, top, right, bottom), confidence))
        return people

    def _detect_near_desk(self, frame, zone, minimum):
        height, width = frame.shape[:2]
        left, top, right, bottom = zone
        zone_width, zone_height = right - left, bottom - top
        side_margin = max(0.10 * zone_width, (0.42 - zone_width) / 2)
        above = max(0.10 * zone_height, (0.55 - zone_height) / 3)
        # Include the torso below the chair zone, which is drawn around the person's center.
        below = max(0.50 * zone_height, 2 * (0.55 - zone_height) / 3)
        x0, x1 = round(max(0, left - side_margin) * width), round(min(1, right + side_margin) * width)
        y0, y1 = round(max(0, top - above) * height), round(min(1, bottom + below) * height)
        if x0 == x1 or y0 == y1:
            return []

        cv2 = self._cv2
        crop = cv2.resize(frame[y0:y1, x0:x1], (300, 300), interpolation=cv2.INTER_AREA)
        people = []
        for person in self._detect_people(self._enhance_contrast(crop), minimum):
            left, top, right, bottom = person.box
            box = (
                (x0 + left * (x1 - x0)) / width,
                (y0 + top * (y1 - y0)) / height,
                (x0 + right * (x1 - x0)) / width,
                (y0 + bottom * (y1 - y0)) / height,
            )
            people.append(_Person(box, person.confidence))
        return people

    def _enhance_contrast(self, frame):
        cv2 = self._cv2
        lab = cv2.cvtColor(frame, cv2.COLOR_BGR2LAB)
        lab[:, :, 0] = self._contrast.apply(lab[:, :, 0])
        return cv2.cvtColor(lab, cv2.COLOR_LAB2BGR)

    def _occupied_desks(self, people):
        occupied = set()
        for person in people:
            x, y = person.center
            nearest = None
            nearest_distance = float("inf")
            for desk in self._desks:
                left, top, right, bottom = desk["zone"]
                if left <= x <= right and top <= y <= bottom:
                    distance = (x - (left + right) / 2) ** 2 + (y - (top + bottom) / 2) ** 2
                    if distance < nearest_distance:
                        nearest = desk["id"]
                        nearest_distance = distance
            if nearest is not None:
                occupied.add(nearest)
        return occupied

    def read(self, *, preview=None) -> set[str]:
        """Return the desk IDs with detected people in their chair zones."""
        frame = self.read_frame()
        people = self._people_in_frame(frame)
        occupied = self._occupied_desks(people)
        self._preview_detections = (occupied, tuple(person.box for person in people))
        if preview is not None:
            self.preview(preview, frame)
        return occupied

    def preview(self, monitor, frame=None):
        """Render a fresh image with the most recent sampled detections."""
        if frame is None:
            frame = self.read_frame()
        occupied, person_boxes = self._preview_detections
        publish_preview(monitor, self._cv2, frame, self._desks, occupied, person_boxes)


def _ask_desk_name(current_name: str) -> str | None:
    dialog = which("zenity")
    if dialog:
        result = run(
            [dialog, "--entry", "--title=Rename desk", "--text=Desk name", f"--entry-text={current_name}"],
            capture_output=True,
            encoding="utf-8",
        )
        if result.returncode == 0:
            return result.stdout.rstrip("\r\n")
        if result.returncode == 1:
            return None
        raise RuntimeError("Could not open the rename dialog.")
    print(f"Renaming {current_name}. Press Enter to cancel.", flush=True)
    try:
        return input("New desk name ") or None
    except EOFError:
        return None


def calibrate(camera: dict, desks: list[dict], *, config_path: str | Path = "config.json") -> None:
    """Edit desk zones in a local camera preview and save them to the config."""
    if sys.platform.startswith("linux") and not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        raise RuntimeError("Calibration needs a desktop session with a local display.")

    config_path = Path(config_path).resolve()
    draft_desks = [dict(desk) for desk in desks]
    with CameraSource(camera, draft_desks) as source:
        cv2 = source._cv2
        tracker = _PreviewTracker(cv2)
        name = "Desk zone calibration"
        status = ""
        discard_prompt = False

        def mouse(event, x, y, flags, _):
            nonlocal status, discard_prompt
            if event == cv2.EVENT_LBUTTONDOWN:
                editor.press(x, y)
                status = ""
                discard_prompt = False
            elif event == cv2.EVENT_MOUSEMOVE and flags & cv2.EVENT_FLAG_LBUTTON:
                editor.drag(x, y)
            elif event == cv2.EVENT_LBUTTONUP:
                editor.release(x, y)

        def pixel(x, y):
            return round(x * (width - 1)), round(y * (height - 1))

        try:
            frame = source.read_frame()
            height, width = frame.shape[:2]
            editor = ZoneEditor(desks, width, height)
            cv2.namedWindow(name, cv2.WINDOW_NORMAL | cv2.WINDOW_KEEPRATIO | cv2.WINDOW_GUI_NORMAL)
            cv2.imshow(name, frame)
            scale = min(1, 1280 / width, 720 / height)
            cv2.resizeWindow(name, max(1, round(width * scale)), max(1, round(height * scale)))
            cv2.setMouseCallback(name, mouse)
            print("Click a desk to select it. Drag inside to move it or drag a white corner to resize it.")
            print("Press A, then click two opposite corners for each desk. Press Esc when done adding.")
            print("N rename, R redraw, D remove, S save, Q quit. Use Tab to select the next desk.", flush=True)

            while True:
                draft_desks[:] = editor.desks
                people = source._people_in_frame(frame, preview=True)
                occupied = source._occupied_desks(person for person in people if person.confidence >= source._confidence)
                now = monotonic()
                tracks = tracker.update(frame, people, now, source._confidence)
                for desk in draft_desks:
                    left, top, right, bottom = desk["zone"]
                    color = (90, 215, 115) if desk["id"] in occupied else (245, 170, 95)
                    corner = pixel(left, top)
                    cv2.rectangle(frame, corner, pixel(right, bottom), color, 2)
                    label_origin = (corner[0] + 3, max(16, corner[1] - 5))
                    cv2.putText(frame, desk["label"], label_origin, cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 1)

                for track in tracks:
                    person = track.person
                    left, top, right, bottom = person.box
                    color = (0, 220, 255)
                    corner = pixel(left, top)
                    cv2.rectangle(frame, corner, pixel(right, bottom), color, 1)
                    cv2.circle(frame, pixel(*person.center), 4, color, -1)
                    label_origin = (corner[0] + 3, min(height - 4, corner[1] + 14))
                    label = "Tracking" if track.detected_at < now else f"{person.confidence:.0%}"
                    cv2.putText(frame, label, label_origin, cv2.FONT_HERSHEY_SIMPLEX, 0.45, color, 1)

                radius = max(3, editor.handle_radius // 2)
                for x, y in editor.corners:
                    cv2.rectangle(frame, (x - radius, y - radius), (x + radius, y + radius), (255, 255, 255), -1)
                    cv2.rectangle(frame, (x - radius, y - radius), (x + radius, y + radius), (25, 25, 25), 1)
                if editor.redraw_anchor is not None:
                    cv2.circle(frame, editor.redraw_anchor, 5, (255, 255, 255), -1)

                hint = status
                if editor.redrawing:
                    corner = "first" if editor.redraw_anchor is None else "opposite"
                    action = "Add desks" if editor.adding else "Redraw desk"
                    escape = "Esc finishes adding." if editor.adding else "Esc cancels."
                    hint = f"{action}. Click the {corner} corner. {escape}"
                elif not hint and editor.dirty:
                    hint = "Unsaved desk changes."
                cv2.rectangle(frame, (0, 0), (width - 1, 61 if hint else 42), (24, 24, 24), -1)
                cv2.putText(frame, f"Desks: {len(draft_desks)}   Drag inside to move or drag a corner to resize.", (8, 16),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.45, (240, 240, 240), 1)
                cv2.putText(frame, "A Add desks   N Rename   R Redraw   D Remove   S Save   Q Quit", (8, 34),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.45, (240, 240, 240), 1)
                if hint:
                    cv2.putText(frame, hint, (8, 53), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (240, 240, 240), 1)
                cv2.imshow(name, frame)
                key = cv2.waitKey(1) & 0xFF
                if key in (ord("s"), ord("S")):
                    discard_prompt = False
                    if not editor.dirty:
                        status = "No desk changes to save."
                    elif not editor.desks:
                        status = "Add at least one desk before saving."
                    else:
                        try:
                            save_desk_zones(config_path, editor.changes())
                        except (OSError, ValueError) as error:
                            status = "Save failed. See the terminal."
                            print(f"Could not save desk changes: {error}", file=sys.stderr, flush=True)
                        else:
                            editor.mark_saved()
                            editor.cancel_redraw()
                            status = "Desk changes saved."
                            print(f"Saved desk changes to {config_path}", flush=True)
                elif key in (ord("a"), ord("A")):
                    editor.begin_add(repeat=True)
                    status = ""
                    discard_prompt = False
                elif key in (ord("n"), ord("N")) and editor.selected_id is not None:
                    editor.cancel_redraw()
                    discard_prompt = False
                    current_name = next(desk["label"] for desk in editor.desks if desk["id"] == editor.selected_id)
                    try:
                        new_name = _ask_desk_name(current_name)
                        if new_name is None:
                            status = "Rename canceled."
                        else:
                            editor.rename_selected(new_name)
                            status = "Desk name updated. Press S to save."
                    except ValueError as error:
                        status = str(error)
                    except (OSError, RuntimeError) as error:
                        status = "Could not open the rename dialog. See the terminal."
                        print(error, file=sys.stderr, flush=True)
                elif key in (ord("r"), ord("R")) and editor.selected_id is not None:
                    editor.begin_redraw()
                    status = ""
                    discard_prompt = False
                elif key in (ord("d"), ord("D")) and editor.selected_id is not None:
                    editor.delete_selected()
                    status = "Desk removed. Press S to save." if editor.desks else "Press A to draw a desk before saving."
                    discard_prompt = False
                elif key == 9:
                    editor.select_next()
                    status = ""
                    discard_prompt = False
                elif key == 27 and editor.redrawing:
                    status = "Finished adding desks." if editor.adding else "Drawing canceled."
                    editor.cancel_redraw()
                elif key in (27, ord("q"), ord("Q")):
                    if not editor.dirty:
                        break
                    editor.cancel_redraw()
                    status = "Unsaved changes. S saves. X discards and quits."
                    discard_prompt = True
                elif discard_prompt and key in (ord("x"), ord("X")):
                    break
                try:
                    if cv2.getWindowProperty(name, cv2.WND_PROP_VISIBLE) < 1:
                        break
                except cv2.error:
                    break
                frame = source.read_frame()
        except cv2.error as error:
            raise RuntimeError(f"Could not display the calibration preview: {error}") from error
        finally:
            with suppress(cv2.error):
                cv2.destroyWindow(name)
