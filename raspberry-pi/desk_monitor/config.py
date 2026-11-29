"""Read and validate the camera installation settings and save desk zones."""

import json
import os
import re
from contextlib import suppress
from dataclasses import dataclass
from datetime import timedelta, timezone, tzinfo
from pathlib import Path
from stat import S_IMODE
from tempfile import NamedTemporaryFile
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


CAMERA_BACKENDS = ("picamera2", "usb", "rtsp")


@dataclass(frozen=True)
class Settings:
    timezone_name: str
    timezone: tzinfo
    desks: list[dict]
    camera: dict
    database: str
    retention_days: int
    sample_seconds: float
    occupied_seconds_to_confirm: float
    vacant_seconds_to_confirm: float


def number(value, name, minimum, maximum, *, integer=False):
    valid_types = (int,) if integer else (int, float)
    if type(value) not in valid_types or not minimum <= value <= maximum:
        raise ValueError(f"{name} must be between {minimum} and {maximum}")
    return value


def nonempty_string(value, name):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} must be a nonempty string")
    return value.strip()


def _desk_entries(raw, *, allow_empty=False):
    desks = raw.get("desks")
    if not isinstance(desks, list) or (not desks and not allow_empty):
        raise ValueError("Configure at least one desk in desks")
    desk_ids = set()
    for index, desk in enumerate(desks, 1):
        if not isinstance(desk, dict):
            raise ValueError(f"Desk {index} must be an object")
        desk_id = nonempty_string(desk.get("id"), f"Desk {index} id")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", desk_id) or desk_id in desk_ids:
            raise ValueError(f"Desk id {desk_id!r} must be unique and use letters, digits, hyphens or underscores")
        desk_ids.add(desk_id)
        yield desk_id, desk


def _desk_zone(bounds, desk_id):
    if not isinstance(bounds, (list, tuple)) or len(bounds) != 4:
        raise ValueError(f"Desk {desk_id} zone must contain [left, top, right, bottom]")
    left, top, right, bottom = (number(value, f"Desk {desk_id} zone coordinate", 0, 1) for value in bounds)
    if left >= right or top >= bottom:
        raise ValueError(f"Desk {desk_id} zone must have positive width and height")
    return left, top, right, bottom


def _normalized_desk(desk, desk_id):
    return {
        **desk,
        "id": desk_id,
        "label": nonempty_string(desk.get("label", desk_id), f"Desk {desk_id} label"),
        "zone": list(_desk_zone(desk.get("zone"), desk_id)),
    }


def load_config(path, *, allow_empty_desks=False):
    path = Path(path).resolve()
    raw = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(raw, dict):
        raise ValueError("The config must be a JSON object")
    timezone_name = nonempty_string(raw.get("timezone", "Asia/Bangkok"), "timezone")
    try:
        zone = ZoneInfo(timezone_name)
    except ZoneInfoNotFoundError as error:
        raise ValueError(f"Time zone {timezone_name!r} is unavailable. Install time zone data and use an IANA name.") from error

    desks = [
        _normalized_desk(desk, desk_id)
        for desk_id, desk in _desk_entries(raw, allow_empty=allow_empty_desks)
    ]

    camera = raw.get("camera", {})
    if not isinstance(camera, dict):
        raise ValueError("camera must be an object")
    if camera.get("backend", "picamera2") not in CAMERA_BACKENDS:
        raise ValueError("camera.backend must be picamera2, usb, or rtsp")
    if "url_env" in camera:
        camera["url_env"] = nonempty_string(camera["url_env"], "camera.url_env")
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", camera["url_env"]):
            raise ValueError("camera.url_env must be an environment variable name")
    for key, default, minimum, maximum in (("device", 0, 0, 99), ("width", 640, 2, 4096), ("height", 480, 2, 4096)):
        camera[key] = number(camera.get(key, default), f"camera.{key}", minimum, maximum, integer=True)
    if "sensor" in camera:
        sensor = camera["sensor"]
        if not isinstance(sensor, dict):
            raise ValueError("camera.sensor must be an object")
        size = sensor.get("output_size")
        if not isinstance(size, list) or len(size) != 2:
            raise ValueError("camera.sensor.output_size must contain a width and height")
        camera["sensor"] = {
            "output_size": tuple(number(value, "camera.sensor.output_size", 2, 16384, integer=True) for value in size),
            "bit_depth": number(sensor.get("bit_depth"), "camera.sensor.bit_depth", 8, 16, integer=True),
        }
    camera["confidence"] = number(camera.get("confidence", 0.5), "camera.confidence", 0, 1)
    for key, default in (("model", "models/mobilenet_iter_73000.caffemodel"), ("model_config", "models/deploy.prototxt")):
        camera[key] = str(path.parent / nonempty_string(camera.get(key, default), f"camera.{key}"))

    return Settings(
        timezone_name=timezone_name,
        timezone=zone,
        desks=desks,
        camera=camera,
        database=str(path.parent / nonempty_string(raw.get("database", "data/occupancy.sqlite3"), "database")),
        retention_days=number(raw.get("retention_days", 30), "retention_days", 1, 365, integer=True),
        sample_seconds=number(raw.get("sample_seconds", 2), "sample_seconds", 0.25, 60),
        occupied_seconds_to_confirm=number(raw.get("occupied_seconds_to_confirm", 4), "occupied_seconds_to_confirm", 0, 600),
        vacant_seconds_to_confirm=number(raw.get("vacant_seconds_to_confirm", 6), "vacant_seconds_to_confirm", 0, 600),
    )


def initialize_tracking_config(path, camera):
    """Create a configuration awaiting the first desk zone."""
    path = Path(path)
    raw = {
        "camera": {"model": "models/picodet_m_416_coco_lcnet.onnx", **camera},
        "desks": [],
    }
    try:
        with path.open("x", encoding="utf-8") as output:
            json.dump(raw, output, indent=2)
            output.write("\n")
    except FileExistsError:
        pass
    return load_config(path, allow_empty_desks=True)


def save_desk_zones(path, changes, *, camera_size=None):
    """Save desk zone and label edits, using None for an added or removed desk."""
    if not changes and camera_size is None:
        return
    path = Path(path).resolve(strict=True)
    original = path.read_bytes()
    raw = json.loads(original.decode("utf-8-sig"))
    if not isinstance(raw, dict):
        raise ValueError("The config must be a JSON object")
    desks = dict(_desk_entries(raw, allow_empty=True))
    for desk_id, (previous, updated) in changes.items():
        if previous is None:
            if desk_id in desks:
                raise ValueError(f"Desk {desk_id} already exists in the config. Reopen calibration.")
            if updated is None or updated.get("id") != desk_id:
                raise ValueError(f"The new desk must have ID {desk_id!r}.")
            raw["desks"].append(_normalized_desk(updated, desk_id))
            continue
        if desk_id not in desks:
            raise ValueError(f"Desk {desk_id} was removed from the config. Reopen calibration.")
        desk = desks[desk_id]

        if updated is None:
            if _normalized_desk(desk, desk_id) != _normalized_desk(previous, desk_id):
                raise ValueError(f"Desk {desk_id} was changed in the config. Reopen calibration.")
            raw["desks"].remove(desk)
            continue

        before = _normalized_desk(previous, desk_id)
        after = _normalized_desk(updated, desk_id)
        current = _normalized_desk(desk, desk_id)
        for field in ("zone", "label"):
            if before[field] == after[field]:
                continue
            if current[field] != before[field]:
                raise ValueError(f"Desk {desk_id} {field} was changed in the config. Reopen calibration.")
            desk[field] = after[field]

    for desk_id, desk in _desk_entries(raw):
        _normalized_desk(desk, desk_id)

    if camera_size is not None:
        camera = raw.setdefault("camera", {})
        if not isinstance(camera, dict):
            raise ValueError("camera must be an object")
        width, height = camera_size
        camera["width"] = number(width, "camera width", 2, 4096, integer=True)
        camera["height"] = number(height, "camera height", 2, 4096, integer=True)

    mode = S_IMODE(path.stat().st_mode)
    temporary = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as output:
            temporary = Path(output.name)
            json.dump(raw, output, indent=2, ensure_ascii=False)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        temporary.chmod(mode)
        if path.read_bytes() != original:
            raise ValueError("The config changed during saving. Try saving again.")
        temporary.replace(path)
    finally:
        if temporary is not None:
            with suppress(FileNotFoundError):
                temporary.unlink()


def demo_settings():
    return Settings(
        timezone_name="Asia/Bangkok",
        timezone=timezone(timedelta(hours=7), "Asia/Bangkok"),
        desks=[{"id": f"desk-{n:02}", "label": f"Desk {n:02}"} for n in range(1, 7)],
        camera={},
        database=":memory:",
        retention_days=7,
        sample_seconds=2,
        occupied_seconds_to_confirm=2,
        vacant_seconds_to_confirm=4,
    )
