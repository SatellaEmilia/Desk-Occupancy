"""Send aggregate reports and optional camera previews to the hosted dashboard."""

import argparse
import base64
import json
import logging
import os
import time
from datetime import date
from hashlib import sha256
from http.client import HTTPException
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Condition, Thread
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


LOGGER = logging.getLogger(__name__)
REPORT_BODY_LIMIT = 1536 * 1024
REPORT_BATCH_LIMIT = 8
CAMERA_FRAME_LIMIT = 320 * 1024
CAMERA_UPLOAD_INTERVAL = 0.25
CAMERA_RETRY_INTERVAL = 1
CAMERA_FRAME_REFRESH_INTERVAL = 3
CAMERA_REQUEST_SECONDS = 15


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, *args):
        # An authenticated request stays on the configured endpoint.
        return None


LOCAL = build_opener(ProxyHandler({}), _NoRedirect())
HOSTED = build_opener(_NoRedirect())


class SyncError(RuntimeError):
    """A sync failure with a message safe to log."""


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


def _parse_day(value):
    if not isinstance(value, str):
        raise ValueError("Expected an ISO report date")
    day = date.fromisoformat(value)
    if day.isoformat() != value:
        raise ValueError("Expected an ISO report date")
    return day


def local_report_dates(port):
    with LOCAL.open(f"http://127.0.0.1:{port}/api/report-dates", timeout=5) as response:
        index = json.load(response)
    if not isinstance(index, dict):
        raise SyncError("The Pi returned an invalid retained report list")
    today = _parse_day(index.get("today"))
    dates = index.get("dates")
    if not isinstance(dates, list) or len(dates) > 365:
        raise SyncError("The Pi returned an invalid retained report list")
    retained = sorted({_parse_day(value) for value in dates})
    if any(day >= today for day in retained):
        raise SyncError("The Pi returned an invalid retained report date")
    return today, retained


def _json_body(payload):
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _report_batches(reports):
    reports = iter(reports)
    current = next(reports)
    batch = [current]
    current_size = len(_json_body({"reports": batch}))
    if current_size > REPORT_BODY_LIMIT:
        raise SyncError("The current report exceeds the hosted upload size limit")
    size = current_size
    for historical in reports:
        entry_size = 1 + len(_json_body(historical))
        if len(batch) >= REPORT_BATCH_LIMIT or size + entry_size > REPORT_BODY_LIMIT:
            yield batch
            batch = [current]
            size = current_size
        if size + entry_size > REPORT_BODY_LIMIT:
            raise SyncError(f"Report {historical['date']} exceeds the hosted upload size limit with the current report")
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
        if response.status != 200:
            raise SyncError(f"The hosted dashboard returned HTTP {response.status}")
        try:
            result = json.loads(response.read(4096))
        except ValueError as error:
            raise SyncError("The hosted dashboard returned an invalid report acknowledgment") from error
        if not isinstance(result, dict) or type(result.get("accepted")) is not int or result["accepted"] != len(reports):
            raise SyncError("The hosted dashboard did not acknowledge the whole report batch")
    return camera_preview and result.get("camera_requested") is True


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
        last_jpeg = None
        last_upload = 0.0
        while True:
            with self._condition:
                self._condition.wait_for(lambda: self._closed or self._request_is_active())
                if self._closed:
                    return
                original_request = self._requested_until
            started = time.monotonic()
            interval = CAMERA_UPLOAD_INTERVAL
            try:
                jpeg = _local_camera_frame(self._port)
                with self._condition:
                    should_send = not self._closed and self._request_is_active()
                if jpeg is None:
                    interval = CAMERA_RETRY_INTERVAL
                elif should_send and (jpeg != last_jpeg or started - last_upload >= CAMERA_FRAME_REFRESH_INTERVAL):
                    requested = _send_camera_frame(self._endpoint, self._token, jpeg)
                    last_jpeg = jpeg if requested else None
                    last_upload = time.monotonic()
                    with self._condition:
                        # A newer report response takes precedence over this upload's response.
                        if self._requested_until == original_request:
                            self._requested_until = time.monotonic() + CAMERA_REQUEST_SECONDS if requested else 0
                    last_failed = False
            except (OSError, HTTPException, ValueError) as error:
                if not last_failed:
                    LOGGER.warning("Hosted camera preview could not sync (%s).", type(error).__name__)
                last_failed = True
                interval = CAMERA_RETRY_INTERVAL
            with self._condition:
                delay = max(0, interval - (time.monotonic() - started))
                self._condition.wait_for(lambda: self._closed, timeout=delay)


def run(config_path, *, once=False):
    config_path = Path(config_path).resolve()
    config = json.loads(config_path.read_text(encoding="utf-8"))
    state_path = config_path.with_suffix(".state.json")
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
        _sync_reports(endpoint, token, port, interval, once, camera, state_path)
    finally:
        if camera is not None:
            camera.close()


def _read_checkpoint(path, scope):
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(payload, dict) or not isinstance(payload.get("dates"), list):
            raise ValueError("Invalid sync checkpoint")
        if payload.get("scope") == scope:
            return {_parse_day(value) for value in payload["dates"]}
    except FileNotFoundError:
        pass
    except ValueError:
        LOGGER.warning("Sync checkpoint is unreadable. Replaying retained reports.")
    return set()


def _write_checkpoint(path, scope, acknowledged):
    payload = {"scope": scope, "dates": [day.isoformat() for day in sorted(acknowledged)]}
    temporary = None
    try:
        with NamedTemporaryFile(dir=path.parent, delete=False) as output:
            temporary = Path(output.name)
            output.write(_json_body(payload) + b"\n")
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _reports_to_send(port, current, dates):
    yield current
    for day in dates:
        historical = local_report(port, day)
        if historical["today"] != current["today"] or historical["timezone"] != current["timezone"]:
            raise SyncError("The Pi reporting date or time zone changed during sync")
        if historical["date"] != day.isoformat() or not historical["desks"]:
            raise SyncError(f"The Pi report for {day} is no longer available")
        yield historical


def _sync_failure(error):
    if isinstance(error, SyncError):
        return str(error)
    if isinstance(error, HTTPError):
        return f"HTTP {error.code}"
    return type(error).__name__


def _sync_reports(endpoint, token, port, interval, once, camera, state_path):
    active = False
    failures = 0
    while True:
        try:
            current = local_report(port)
            today, retained = local_report_dates(port)
            if current["date"] != current["today"] or current["date"] != today.isoformat():
                raise SyncError("The Pi reporting date changed during sync")
            scope = sha256(_json_body([endpoint, port, current["timezone"]])).hexdigest()
            acknowledged = _read_checkpoint(state_path, scope)
            confirmed = acknowledged.intersection(retained)
            pending = [day for day in retained if day not in confirmed]
            # The next observation may still add the last seconds before midnight.
            last_reading = current["last_reading_at"]
            open_day = last_reading[:10] if last_reading and current["source_status"] == "online" else None
            uploaded = 0
            for batch in _report_batches(_reports_to_send(port, current, pending)):
                requested = send_reports(endpoint, token, batch, camera_preview=camera is not None)
                confirmed.update(_parse_day(report["date"]) for report in batch[1:] if report["date"] != open_day)
                if confirmed != acknowledged:
                    _write_checkpoint(state_path, scope, confirmed)
                    acknowledged = confirmed.copy()
                uploaded += len(batch) - 1
                if camera is not None:
                    camera.set_requested(requested)
            if not active or failures:
                LOGGER.info("Hosted dashboard sync active")
            if uploaded:
                LOGGER.info("Uploaded %d retained desk report(s)", uploaded)
            active = True
            failures = 0
            if once:
                return
        except (OSError, HTTPException, KeyError, ValueError, RuntimeError) as error:
            if once:
                raise
            failures = min(4, failures + 1)
            LOGGER.warning("Dashboard sync failed (%s). Retrying.", _sync_failure(error))
        time.sleep(min(240, interval * 2 ** max(0, failures - 1)))


def main():
    parser = argparse.ArgumentParser(description="Sync the Pi's desk reports and optional camera preview to Vercel")
    parser.add_argument("--config", required=True, help="path to the private sync configuration")
    parser.add_argument("--once", action="store_true", help="send the current report and retained backlog, then exit")
    arguments = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        run(arguments.config, once=arguments.once)
    except (OSError, HTTPException, KeyError, ValueError, RuntimeError) as error:
        LOGGER.error("Dashboard sync could not complete (%s)", _sync_failure(error))
        return 1
    except KeyboardInterrupt:
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
