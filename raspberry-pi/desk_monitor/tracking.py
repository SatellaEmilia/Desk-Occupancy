"""Local YOLO tracking preview for people, poses, and associated faces."""

import os
import sys
from contextlib import suppress
from itertools import combinations, product
from math import dist, hypot, isfinite
from pathlib import Path
from statistics import median

from .camera import CameraCapture, load_opencv
from .faces import FaceAnalyzer


DEFAULT_MODELS = {"pose": "models/yolo11n-pose.pt", "world": "models/yolov8s-worldv2.pt"}
PREVIEW_MAX_WIDTH = 960
PREVIEW_MAX_HEIGHT = 540
PERSON_COLOR = (90, 255, 35)
FACE_COLOR = (255, 230, 85)
SKELETON = (
    ((75, 250, 105), ((0, 1), (0, 2), (1, 3), (2, 4), (3, 5), (4, 6))),
    ((255, 165, 50), ((5, 6), (5, 7), (7, 9), (6, 8), (8, 10))),
    ((245, 90, 220), ((5, 11), (6, 12), (11, 12))),
    ((70, 170, 255), ((11, 13), (12, 14), (13, 15), (14, 16))),
)
FACE_JOINTS = range(5)
TORSO_JOINTS = (5, 6, 11, 12)
HEAD_POSE_PAIRS = (*combinations(FACE_JOINTS, 2), *product(FACE_JOINTS, (5, 6)))
TORSO_POSE_PAIRS = ((5, 6), (5, 11), (6, 12))


def _has_clipped_leg_pose(keypoints, box, image_width):
    left, top, right, bottom = box
    # At a side edge, a person can have a visible leg while their upper body is out of frame.
    if min(left, image_width - right) > 2 or right - left > 0.5 * (bottom - top):
        return False

    for hip, knee, ankle in ((11, 13, 15), (12, 14, 16)):
        hip_x, hip_y, hip_confidence = keypoints[hip]
        knee_x, knee_y, knee_confidence = keypoints[knee]
        ankle_x, ankle_y, ankle_confidence = keypoints[ankle]
        if (
            hip_confidence >= 0.34 and knee_confidence >= 0.48 and ankle_confidence >= 0.50
            and left <= min(hip_x, knee_x, ankle_x) <= max(hip_x, knee_x, ankle_x) <= right
            and top <= hip_y < knee_y < ankle_y <= bottom
        ):
            return True
    return False


def _has_person_pose(keypoints, box, box_confidence, image_width):
    left, top, right, bottom = box
    points = {
        index: (x, y)
        for index, (x, y, confidence) in enumerate(keypoints)
        if isfinite(confidence) and confidence >= 0.60 and left <= x <= right and top <= y <= bottom
    }
    # A head can confirm a close-up. Without one, weak boxes can invent torso joints on furniture.
    pairs = HEAD_POSE_PAIRS
    if box_confidence >= 0.35:
        pairs += TORSO_POSE_PAIRS
    separation = max(2, 0.02 * min(right - left, bottom - top))
    return any(
        dist(points[first], points[second]) >= separation
        for first, second in pairs
        if first in points and second in points
    ) or _has_clipped_leg_pose(keypoints, box, image_width)


def _pose_is_duplicate(first_box, second_box, first_pose, second_pose):
    left, top, right, bottom = first_box
    x1, y1, x2, y2 = second_box
    intersection = max(0, min(right, x2) - max(left, x1)) * max(0, min(bottom, y2) - max(top, y1))
    first_area = (right - left) * (bottom - top)
    second_area = (x2 - x1) * (y2 - y1)
    if intersection <= 0 or intersection < 0.75 * min(first_area, second_area):
        return False

    # The same head can be detected in a close-up and inside a larger person box.
    scale = min(right - left, bottom - top, x2 - x1, y2 - y1)
    head_distances = _joint_distances(first_pose, second_pose, FACE_JOINTS)
    if len(head_distances) >= 2:
        limit = max(4, 0.10 * scale)
        return median(head_distances) <= limit and max(head_distances) <= 1.5 * limit

    overlap = intersection / (first_area + second_area - intersection)
    torso_distances = _joint_distances(first_pose, second_pose, TORSO_JOINTS)
    return overlap >= 0.55 and len(torso_distances) >= 3 and max(torso_distances) <= max(4, 0.08 * scale)


def _joint_distances(first_pose, second_pose, joints):
    distances = []
    for index in joints:
        x1, y1, first_confidence = first_pose[index]
        x2, y2, second_confidence = second_pose[index]
        if min(first_confidence, second_confidence) >= 0.65 and min(x1, y1, x2, y2) > 0:
            distances.append(hypot(x2 - x1, y2 - y1))
    return distances


def _filter_person_poses(predictor):
    for index, result in enumerate(predictor.results):
        if result.boxes is None or not len(result.boxes):
            continue
        if result.keypoints is None:
            predictor.results[index] = result[[]]
            continue
        boxes = result.boxes.xyxy.cpu().tolist()
        poses = result.keypoints.data.cpu().tolist()
        scores = result.boxes.conf.cpu().tolist()
        image_width = result.orig_shape[1]
        candidates = [
            i for i, (box, pose, score) in enumerate(zip(boxes, poses, scores))
            if _has_person_pose(pose, box, score, image_width)
        ]
        keep = []
        for candidate in sorted(candidates, key=scores.__getitem__, reverse=True):
            if not any(
                _pose_is_duplicate(boxes[candidate], boxes[other], poses[candidate], poses[other])
                for other in keep
            ):
                keep.append(candidate)
        if len(keep) < len(boxes):
            predictor.results[index] = result[sorted(keep)]


class PersonTracker:
    def __init__(self, detector, model_path, image_size):
        model_path = Path(model_path)
        if not model_path.exists():
            raise RuntimeError(f"Missing YOLO model {model_path}. See the tracking setup in README.md.")
        try:
            from ultralytics import YOLO, YOLOWorld
        except (ImportError, OSError) as error:
            raise RuntimeError("Could not import Ultralytics. See the tracking setup in README.md.") from error

        if detector == "pose":
            self._model = YOLO(str(model_path), task="pose")
            if self._model.task != "pose":
                raise ValueError(f"{model_path} is not a YOLO pose model.")
            # Register before the first track() call so ByteTrack receives only validated poses.
            self._model.add_callback("on_predict_postprocess_end", _filter_person_poses)
        else:
            self._model = YOLOWorld(str(model_path))
        self._image_size = image_size
        self._person_class = next((index for index, name in self._model.names.items() if name == "person"), None)
        if self._person_class is None:
            raise ValueError(f"{model_path} has no person class.")
        self._previous_ids = set()

    def update(self, frame):
        result = self._model.track(
            frame,
            persist=True,
            tracker="bytetrack.yaml",
            classes=[self._person_class],
            imgsz=self._image_size,
            save=False,
            verbose=False,
        )[0]
        ids = result.boxes.id if result.boxes is not None else None
        if ids is None:
            self._previous_ids.clear()
            return result
        ids = ids.int().cpu().tolist()
        visible = [index for index, track_id in enumerate(ids) if track_id in self._previous_ids]
        self._previous_ids = set(ids)
        return result[visible] if len(visible) < len(ids) else result


def _associate_faces(boxes, faces):
    """Link a face only when it and a person's upper body have a unique match."""
    candidates = {}
    ambiguous = set()
    for face in faces:
        x, y, width, height = face[:4]
        center_x, center_y = x + width / 2, y + height / 2
        owners = [
            index
            for index, (left, top, right, bottom) in enumerate(boxes)
            if left <= center_x <= right and top <= center_y <= top + (bottom - top) * 0.55
        ]
        if len(owners) == 1:
            candidates.setdefault(owners[0], []).append(face)
        else:
            ambiguous.update(owners)
    return {
        index: matches[0]
        for index, matches in candidates.items()
        if index not in ambiguous and len(matches) == 1
    }


def _visible_joints(keypoints, box, width, height):
    left, top, right, bottom = box
    points = []
    for index, (x, y, confidence) in enumerate(keypoints):
        minimum = 0.80 if index >= 11 else 0.70
        if (
            isfinite(confidence) and confidence >= minimum
            and max(left, 1) <= x <= min(right, width - 2)
            and max(top, 1) <= y <= min(bottom, height - 2)
        ):
            points.append((round(x), round(y)))
        else:
            points.append(None)
    for anchor, distal in ((5, (7, 9)), (6, (8, 10)), (11, (13, 15)), (12, (14, 16))):
        if points[anchor] is None:
            for index in distal:
                points[index] = None
    return points


def _draw_pose(cv2, image, keypoints, box):
    height, width = image.shape[:2]
    points = _visible_joints(keypoints, box, width, height)
    for color, edges in SKELETON:
        for first, second in edges:
            start, end = points[first], points[second]
            if start is None or end is None:
                continue
            cv2.line(image, start, end, color, 2, cv2.LINE_AA)
            cv2.circle(image, start, 3, color, -1, cv2.LINE_AA)
            cv2.circle(image, end, 3, color, -1, cv2.LINE_AA)


def _draw_label(cv2, image, label, left, top):
    font, scale = cv2.FONT_HERSHEY_SIMPLEX, 0.5
    (width, height), baseline = cv2.getTextSize(label, font, scale, 1)
    x = max(0, min(left, image.shape[1] - width - 8))
    y = max(height + 4, top - baseline - 4)
    cv2.rectangle(image, (x, y - height - 4), (x + width + 8, y + baseline + 3), (25, 25, 25), -1)
    cv2.putText(image, label, (x + 4, y), font, scale, (245, 245, 245), 1, cv2.LINE_AA)


def draw_tracks(cv2, frame, result, face_analyzer=None):
    image = frame.copy()
    boxes = result.boxes
    if boxes is None or boxes.id is None or not len(boxes):
        return image

    bounds = boxes.xyxy.cpu().tolist()
    ids = boxes.id.int().cpu().tolist()
    poses = result.keypoints.data.cpu().tolist() if result.keypoints is not None else None
    faces = _associate_faces(bounds, face_analyzer.detect(frame)) if face_analyzer is not None else {}
    recognize = face_analyzer is not None and face_analyzer.recognition_enabled
    for index, (box, track_id) in enumerate(zip(bounds, ids)):
        left, top, right, bottom = map(round, box)
        cv2.rectangle(image, (left, top), (right, bottom), PERSON_COLOR, 2)
        if poses is not None:
            _draw_pose(cv2, image, poses[index], box)
        label = f"Person #{track_id}"
        face = faces.get(index)
        if face is not None:
            x, y, width, height = face[:4]
            cv2.rectangle(image, (round(x), round(y)), (round(x + width), round(y + height)), FACE_COLOR, 2)
            if recognize:
                name = face_analyzer.identify(frame, face) or "Unknown"
                label += f" | {name}"
        elif recognize:
            label += " | Face not confirmed"
        _draw_label(cv2, image, label, left, top)
    return image


def _activate_enrollment(cv2, frame, faces, face_detector, face_recognizer, gallery, name):
    from .enroll import enroll_face

    photo = enroll_face(cv2, frame, faces, gallery, name)
    try:
        recognizer = FaceAnalyzer(cv2, face_detector, face_recognizer, gallery)
        detected = recognizer.detect(frame)
        if len(detected) != 1 or recognizer.identify(frame, detected[0]) != name:
            raise ValueError("The reference did not match clearly. Face the camera and press F again.")
        return recognizer
    except (OSError, RuntimeError, ValueError):
        photo.unlink()
        with suppress(OSError):
            photo.parent.rmdir()
        raise


def run_preview(
    camera, detector, model_path, image_size, face_detector, face_recognizer, gallery, *,
    live_desks=None, enroll_name=None,
):
    if sys.platform.startswith("linux") and not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        raise RuntimeError("Tracking needs a desktop session with a local display.")
    cv2 = load_opencv()
    if hasattr(cv2, "currentUIFramework") and not cv2.currentUIFramework():
        raise RuntimeError("Tracking needs GUI-enabled OpenCV. See the tracking setup in README.md.")

    tracker = PersonTracker(detector, model_path or DEFAULT_MODELS[detector], image_size)
    faces = None
    if face_detector is not None:
        faces = (
            FaceAnalyzer(cv2, face_detector) if enroll_name is not None
            else FaceAnalyzer(cv2, face_detector, face_recognizer, gallery)
        )
    enrollment_message = f"{enroll_name}: stand alone, face the camera and press F to enroll." if enroll_name else ""
    title = "Person and face tracking"
    with CameraCapture(camera) as capture:
        try:
            cv2.namedWindow(title, cv2.WINDOW_NORMAL | cv2.WINDOW_KEEPRATIO | cv2.WINDOW_GUI_NORMAL)
            print("Press Q or Esc to close the preview.", flush=True)
            first_frame = True
            while True:
                frame = capture.read_frame()
                result = tracker.update(frame)
                image = draw_tracks(cv2, frame, result, faces)
                if live_desks is not None:
                    live_desks.update(cv2, title, image, result, frame=frame)
                if enroll_name is not None:
                    _draw_label(cv2, image, enrollment_message, 8, 37)
                cv2.imshow(title, image)
                if first_frame:
                    height, width = image.shape[:2]
                    scale = min(1, PREVIEW_MAX_WIDTH / width, PREVIEW_MAX_HEIGHT / height)
                    cv2.resizeWindow(title, max(1, round(width * scale)), max(1, round(height * scale)))
                    first_frame = False
                key = cv2.waitKey(1) & 0xFF
                if enroll_name is not None and key in (ord("f"), ord("F")):
                    try:
                        faces = _activate_enrollment(cv2, frame, faces, face_detector, face_recognizer, gallery, enroll_name)
                    except (OSError, RuntimeError, ValueError) as error:
                        enrollment_message = str(error)
                    else:
                        print("Face enrollment complete. Recognition active.", flush=True)
                        enroll_name = None
                    continue
                if live_desks is None or not live_desks.key(key):
                    if key in (27, ord("q"), ord("Q")):
                        break
                if cv2.getWindowProperty(title, cv2.WND_PROP_VISIBLE) < 1:
                    break
        except cv2.error as error:
            raise RuntimeError(f"Could not run the tracking preview: {error}") from error
        finally:
            with suppress(cv2.error):
                cv2.destroyWindow(title)
