"""Save a reference photo after an explicit local capture."""

import os
import re
from contextlib import suppress
from math import ceil, floor, isfinite
from pathlib import Path
from tempfile import NamedTemporaryFile
from uuid import uuid4

from .faces import MIN_FACE_PIXELS


ENROLLMENT_MIN_PIXELS = 60
NAME_PATTERN = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9_.' -]{0,62}[A-Za-z0-9])?")
RESERVED_NAMES = re.compile(r"(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])", re.IGNORECASE)


def _private_directory(directory):
    for parent in (*reversed(directory.parents), directory):
        is_junction = getattr(parent, "is_junction", lambda: False)
        if parent.is_symlink() or is_junction():
            raise ValueError("Choose a regular folder for the face gallery instead of a link.")
        parent.mkdir(mode=0o700, exist_ok=True)


def enroll_face(cv2, frame, detector, gallery: Path, name: str) -> Path:
    """Save one usable face crop after the user presses the capture key."""
    if (
        not isinstance(name, str)
        or not NAME_PATTERN.fullmatch(name)
        or RESERVED_NAMES.fullmatch(name.partition(".")[0].strip())
    ):
        raise ValueError(
            "Use a short name with Latin letters, numbers, spaces, periods, apostrophes, hyphens or underscores. "
            "Start and end with a letter or number."
        )

    faces = detector.detect(frame)
    if len(faces) != 1:
        raise ValueError("Stand alone in view and look at the camera so it detects exactly one face.")
    x, y, width, height = map(float, faces[0][:4])
    if not all(map(isfinite, (x, y, width, height))) or min(width, height) < ENROLLMENT_MIN_PIXELS:
        raise ValueError(f"Move closer until your face is at least {ENROLLMENT_MIN_PIXELS} pixels wide and tall.")
    frame_height, frame_width = frame.shape[:2]
    if x < 1 or y < 1 or x + width > frame_width - 1 or y + height > frame_height - 1:
        raise ValueError("Move toward the middle of the frame so your whole face is visible.")

    padding = 0.35
    left, top = max(0, floor(x - padding * width)), max(0, floor(y - padding * height))
    right = min(frame_width, ceil(x + (1 + padding) * width))
    bottom = min(frame_height, ceil(y + (1 + padding) * height))
    crop = frame[top:bottom, left:right]
    retry = "The saved crop needs one clear face. Look directly at the camera and try again."
    try:
        success, encoded = cv2.imencode(".jpg", crop)
        decoded = cv2.imdecode(encoded, cv2.IMREAD_COLOR) if success else None
    except cv2.error as error:
        raise ValueError(retry) from error
    if decoded is None:
        raise ValueError(retry)
    faces = detector.detect(decoded)
    if len(faces) != 1 or min(faces[0][2:4]) < MIN_FACE_PIXELS:
        raise ValueError(retry)

    directory = (Path(gallery) / name).absolute()
    destination = directory / f"face-{uuid4().hex}.jpg"
    temporary = None
    try:
        _private_directory(directory)
        with NamedTemporaryFile(dir=directory, suffix=".tmp", delete=False) as output:
            temporary = Path(output.name)
            output.write(encoded.tobytes())
            output.flush()
            os.fsync(output.fileno())
        os.link(temporary, destination)
    except OSError as error:
        raise ValueError(f"Could not save the enrollment photo in {directory}: {error}") from error
    finally:
        if temporary is not None:
            with suppress(FileNotFoundError):
                temporary.unlink()
    return destination
