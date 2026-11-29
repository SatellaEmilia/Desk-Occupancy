"""Send aggregate reports and optional camera previews to the hosted dashboard."""

import argparse
import base64
import json
import logging
import time
from datetime import date, timedelta
from http.client import HTTPException
from pathlib import Path
from threading import Condition, Thread
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


LOGGER = logging.getLogger(__name__)
REPORT_BODY_LIMIT = 1536 * 1024
CAMERA_FRAME_LIMIT = 320 * 1024
CAMERA_UPLOAD_INTERVAL = 2.5
CAMERA_REQUEST_SECONDS = 15


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, *args):
        # An authenticated request stays on the configured endpoint.
        return None


LOCAL = build_opener(ProxyHandler({}), _NoRedirect())
HOSTED = build_opener(_NoRedirect())


def aggregate_report(report):
    if report["mode"] != "camera":
        raise ValueError("The local dashboard is not using camera observations")
    fields = ("date", "today", "timezone", "mode", "source_status", "last_reading_at")
    aggregate = {
        **{name: report[name] for name in fields},
        "demo_paused": False,
        "desks": [
            {name: desk[name] for name in ("id", "label", "status", "occupied_seconds", "observed_seconds")}
            for desk in report["desks"]
        ],
        "hours": [
            {name: hour[name] for name in ("label", "occupied_seconds", "observed_seconds")}
            for hour in report["hours"]
        ],
    }
    if "live_desks" in report:
        aggregate["live_desks"] = [
            {name: desk[name] for name in ("id", "label", "status")}
            for desk in report["live_desks"]
        ]
    if "desk_hours" in report:
        aggregate["desk_hours"] = {
            desk_id: [{name: hour[name] for name in ("label", "occupied_seconds", "observed_seconds")} for hour in hours]
            for desk_id, hours in report["desk_hours"].items()
        }
    return aggregate


def local_report(port, day=None):
    query = f"?date={day.isoformat()}" if day is not None else ""
    with LOCAL.open(f"http://127.0.0.1:{port}/api/day{query}", timeout=5) as response:
        return aggregate_report(json.load(response))


def _json_body(payload):
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _report_batches(reports):
    current = reports[0]
    batch = [current]
    current_size = len(_json_body({"reports": batch}))
    size = current_size
    for historical in reports[1:]:
        entry_size = 1 + len(_json_body(historical))
        if size + entry_size > REPORT_BODY_LIMIT:
            yield batch
            batch = [current]
            size = current_size
        batch.append(historical)
        size += entry_size
    yield batch


def _publisher_request(endpoint, token, payload, *, camera_preview=False):
    body = _json_body(payload)
    request = Request(endpoint, data=body, headers={
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    })
    if camera_preview:
        request.add_header("X-Desk-Camera-Publisher", "1")
    return request


def _camera_requested(response, field):
    try:
        result = json.loads(response.read(4096))
    except (OSError, HTTPException, ValueError):
        return False
    return isinstance(result, dict) and result.get(field) is True


def send_reports(endpoint, token, reports, *, camera_preview=False):
    request = _publisher_request(endpoint, token, {"reports": reports}, camera_preview=camera_preview)
    with HOSTED.open(request, timeout=12) as response:
        if response.status not in (200, 201, 204):
            raise RuntimeError(f"The hosted dashboard returned status {response.status}")
        if camera_preview:
            return _camera_requested(response, "camera_requested")
    return False


def _local_camera_frame(port):
    request = Request(f"http://127.0.0.1:{port}/api/camera.jpg", headers={"X-Desk-Preview": "1"})
    try:
        with LOCAL.open(request, timeout=3) as response:
            if response.headers.get_content_type() != "image/jpeg":
                raise ValueError("The local camera preview is not a JPEG")
            jpeg = response.read(CAMERA_FRAME_LIMIT + 1)
    except HTTPError as error:
        if error.code == 503:
            error.close()
            return None
        raise
    if not jpeg or len(jpeg) > CAMERA_FRAME_LIMIT:
        raise ValueError("The local camera preview is empty or too large")
    return jpeg


def _send_camera_frame(endpoint, token, jpeg):
    request = _publisher_request(endpoint, token, {"image": base64.b64encode(jpeg).decode("ascii")})
    with HOSTED.open(request, timeout=5) as response:
        return _camera_requested(response, "requested")


class _CameraPublisher:
    """Publish frames in the background while the hosted service requests them."""

    def __init__(self, endpoint, token, port):
        self._endpoint = endpoint
        self._token = token
        self._port = port
        self._condition = Condition()
        self._requested_until = 0
        self._closed = False
        self._worker = Thread(target=self._run, name="camera-preview-sync", daemon=True)
        self._worker.start()

    def set_requested(self, requested):
        with self._condition:
            self._requested_until = time.monotonic() + CAMERA_REQUEST_SECONDS if requested else 0
            self._condition.notify()

    def close(self):
        with self._condition:
            self._closed = True
            self._condition.notify()
        self._worker.join(timeout=6)

    def _request_is_active(self):
        return time.monotonic() < self._requested_until

    def _run(self):
        last_failed = False
        while True:
            with self._condition:
                self._condition.wait_for(lambda: self._closed or self._request_is_active())
                if self._closed:
                    return
                original_request = self._requested_until
            try:
                jpeg = _local_camera_frame(self._port)
                with self._condition:
                    should_send = not self._closed and self._request_is_active()
                if jpeg is not None and should_send:
                    requested = _send_camera_frame(self._endpoint, self._token, jpeg)
                    with self._condition:
                        # A newer report response takes precedence over this upload's response.
                        if self._requested_until == original_request:
                            self._requested_until = time.monotonic() + CAMERA_REQUEST_SECONDS if requested else 0
                    last_failed = False
            except (OSError, HTTPException, ValueError) as error:
                if not last_failed:
                    LOGGER.warning("Hosted camera preview could not sync (%s).", type(error).__name__)
                last_failed = True
            with self._condition:
                self._condition.wait_for(lambda: self._closed, timeout=CAMERA_UPLOAD_INTERVAL)


def run(config_path, *, once=False):
    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    endpoint, token = config["url"], config["token"]
    parsed = urlsplit(endpoint)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username is not None or parsed.query or parsed.fragment:
        raise ValueError("Use an HTTPS ingest URL without credentials or query parameters")
    if not isinstance(token, str) or len(token) < 32:
        raise ValueError("The ingest token must be at least 32 characters")
    port = config.get("source_port", 8765)
    interval = config.get("interval_seconds", 30)
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("The local dashboard port is invalid")
    if type(interval) is not int or not 15 <= interval <= 60:
        raise ValueError("The sync interval must be between 15 and 60 seconds")
    camera_preview = config.get("camera_preview", False)
    if type(camera_preview) is not bool:
        raise ValueError("camera_preview must be a boolean")

    camera = None
    if camera_preview and not once:
        camera_endpoint = parsed._replace(path="/api/camera").geturl()
        camera = _CameraPublisher(camera_endpoint, token, port)
    try:
        _sync_reports(endpoint, token, port, interval, once, camera)
    finally:
        if camera is not None:
            camera.close()


def _sync_reports(endpoint, token, port, interval, once, camera):
    last_day = None
    failures = 0
    while True:
        try:
            current = local_report(port)
            today = date.fromisoformat(current["date"])
            reports = [current]
            backfill = 7 if last_day is None else min(7, max(0, (today - last_day).days))
            for offset in range(1, backfill + 1):
                historical = local_report(port, today - timedelta(days=offset))
                desks = historical["desks"]
                has_history = bool(desks) if "live_desks" in historical else any(
                    desk["observed_seconds"] > 0 for desk in desks
                )
                if historical["today"] == current["today"] and has_history:
                    reports.append(historical)
            for batch in _report_batches(reports):
                requested = send_reports(endpoint, token, batch, camera_preview=camera is not None)
                if camera is not None:
                    camera.set_requested(requested)
            if last_day is None or failures:
                LOGGER.info("Hosted dashboard sync active")
            last_day = today
            failures = 0
            if once:
                return
        except (OSError, KeyError, ValueError, RuntimeError) as error:
            if once:
                raise
            failures = min(4, failures + 1)
            LOGGER.warning("Dashboard sync failed (%s). Retrying.", type(error).__name__)
        time.sleep(min(240, interval * 2 ** max(0, failures - 1)))


def main():
    parser = argparse.ArgumentParser(description="Sync the Pi's desk reports and optional camera preview to Vercel")
    parser.add_argument("--config", required=True, help="path to the private sync configuration")
    parser.add_argument("--once", action="store_true", help="send one update and exit")
    arguments = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        run(arguments.config, once=arguments.once)
    except (OSError, KeyError, ValueError, RuntimeError) as error:
        LOGGER.error("Dashboard sync could not complete (%s)", type(error).__name__)
        return 1
    except KeyboardInterrupt:
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
