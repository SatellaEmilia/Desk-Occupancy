"""Local dashboard server and camera sampling loop."""

import csv
import io
import json
import logging
import threading
import time
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .occupancy import DeskState, HOUR_MS, OccupancyStore, day_bounds, local_date


STATIC_DIR = Path(__file__).resolve().parent.parent / "static"
STATIC_ROUTES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/favicon.png": ("favicon.png", "image/png"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/calendar.css": ("calendar.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/calendar.js": ("calendar.js", "text/javascript; charset=utf-8"),
    "/report-source.js": ("report-source.js", "text/javascript; charset=utf-8"),
    "/excel-report.js": ("excel-report.js", "text/javascript; charset=utf-8"),
    "/zip.js": ("zip.js", "text/javascript; charset=utf-8"),
    "/static/style.css": ("style.css", "text/css; charset=utf-8"),
    "/static/calendar.css": ("calendar.css", "text/css; charset=utf-8"),
    "/static/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/static/calendar.js": ("calendar.js", "text/javascript; charset=utf-8"),
    "/static/report-source.js": ("report-source.js", "text/javascript; charset=utf-8"),
    "/static/excel-report.js": ("excel-report.js", "text/javascript; charset=utf-8"),
    "/static/zip.js": ("zip.js", "text/javascript; charset=utf-8"),
}
LOGGER = logging.getLogger(__name__)
PREVIEW_REQUEST_SECONDS = 4
PREVIEW_FRAME_SECONDS = 0.25
DEMO_PHASE_SECONDS = 12
DEMO_OCCUPANCY = (
    (0, 2, 4),
    (0, 1, 2, 4),
    (1, 2, 4, 5),
    (1, 4, 5),
    (5,),
    (),
    (3, 5),
    (0, 3, 5),
    (0, 2, 3, 4),
)


def clock_ms():
    return time.time_ns() // 1_000_000


class Monitor:
    def __init__(self, settings, demo, *, external=False):
        self.settings = settings
        self.demo = demo
        self.demo_paused = False
        self.stop_requested = threading.Event()
        self.camera_wakeup = threading.Event()
        self.lock = threading.Lock()
        self.desks = settings.desks
        self.states = {desk["id"]: DeskState() for desk in self.desks}
        self.last_ms = None
        self.last_tick = None
        self.max_gap = max(6, 2.5 * settings.sample_seconds)
        self.source_status = "starting"
        self.last_error = None
        self.preview_requested_until = 0.0
        self.preview_frame = None
        self.store = OccupancyStore(settings.database, settings.timezone, self.desks)
        self.pruned_on = None
        self.roster_day = None
        now_ms = clock_ms()
        today = local_date(now_ms, settings.timezone)
        self.prune(today)
        self.record_desk_roster(today)
        if demo:
            self.seed_demo(now_ms)
        self.worker = None if external else threading.Thread(
            target=self.run_worker, name="desk-observer", daemon=True
        )

    def seed_demo(self, now_ms):
        today = local_date(now_ms, self.settings.timezone)
        for days_ago in range(6, -1, -1):
            day = today - timedelta(days=days_ago)
            self.store.record_desk_roster(day, self.desks)
            day_start, day_end = day_bounds(day, self.settings.timezone)
            if days_ago:
                start_ms = day_start + 8 * HOUR_MS
                end_ms = min(day_end, start_ms + 9 * HOUR_MS)
            else:
                start_ms = max(day_start, now_ms - 6 * HOUR_MS)
                end_ms = now_ms
            step_ms = 10 * 60 * 1000
            for offset, start in enumerate(range(start_ms, end_ms, step_ms)):
                states = {desk_id: (offset * 7 + index * 3 + days_ago * 2) % 11 < 8 - index
                          for index, desk_id in enumerate(self.states)}
                self.store.add_interval(start, min(start + step_ms, end_ms), states)

    def start(self):
        if self.worker is not None:
            self.worker.start()

    def close(self):
        self.stop_requested.set()
        self.camera_wakeup.set()
        if self.worker is not None:
            self.worker.join(timeout=3)
        with self.lock:
            self.preview_frame = None
            self.store.close()

    def _first_retained_day(self, today):
        return today - timedelta(days=self.settings.retention_days - 1)

    def prune(self, today):
        if today != self.pruned_on:
            self.store.discard_before(self._first_retained_day(today))
            self.pruned_on = today

    def record_desk_roster(self, today):
        if today != self.roster_day:
            self.store.record_desk_roster(today, self.desks)
            self.roster_day = today

    def observe(self, occupied_desks, now_ms, tick):
        with self.lock:
            if self.stop_requested.is_set() or self.demo_paused or self.source_status == "calibrating":
                return
            today = local_date(now_ms, self.settings.timezone)
            self.record_desk_roster(today)
            if self.last_ms is not None:
                elapsed = tick - self.last_tick
                wall_elapsed = (now_ms - self.last_ms) / 1000
                if 0 < elapsed <= self.max_gap and wall_elapsed > 0 and abs(wall_elapsed - elapsed) < 1:
                    self.store.add_interval(self.last_ms, now_ms, {key: state.occupied for key, state in self.states.items()})
                else:
                    self.reset_states()
            self.prune(today)
            for desk_id, state in self.states.items():
                occupied = desk_id in occupied_desks
                seconds = (self.settings.occupied_seconds_to_confirm if occupied
                           else self.settings.vacant_seconds_to_confirm)
                state.observe(occupied, tick, seconds)
            self.last_ms = now_ms
            self.last_tick = tick
            self.source_status = "online"
            if self.last_error is not None:
                LOGGER.info("Camera connection restored")
                self.last_error = None

    def reset_states(self):
        self.states = {desk["id"]: DeskState() for desk in self.desks}
        self.last_ms = self.last_tick = None

    def configure_desks(self, desks, *, calibrating):
        with self.lock:
            today = local_date(clock_ms(), self.settings.timezone)
            self.store.record_desk_roster(today, desks)
            self.roster_day = today
            self.desks = desks
            self.reset_states()
            self.preview_frame = None
            self.source_status = "calibrating" if calibrating else "starting"

    def mark_offline(self, error):
        with self.lock:
            self.reset_states()
            self.preview_frame = None
            self.source_status = "offline"
            if str(error) != self.last_error:
                LOGGER.warning("Camera unavailable. Retrying in 5 seconds. %s", error)
                self.last_error = str(error)

    def request_camera_preview(self):
        with self.lock:
            now = time.monotonic()
            if now >= self.preview_requested_until:
                self.preview_frame = None
                self.camera_wakeup.set()
            self.preview_requested_until = now + PREVIEW_REQUEST_SECONDS
            if self.preview_frame is not None:
                captured_at, jpeg = self.preview_frame
                if now - captured_at <= self.max_gap:
                    return jpeg
                self.preview_frame = None
            return None

    def wants_camera_preview(self):
        now = time.monotonic()
        return self._next_camera_preview(now) <= now

    def _next_camera_preview(self, now):
        with self.lock:
            if self.stop_requested.is_set() or now >= self.preview_requested_until:
                self.preview_frame = None
                return float("inf")
            return now if self.preview_frame is None else self.preview_frame[0] + PREVIEW_FRAME_SECONDS

    def publish_camera_preview(self, jpeg):
        with self.lock:
            now = time.monotonic()
            if not self.stop_requested.is_set() and now < self.preview_requested_until:
                self.preview_frame = (now, jpeg)

    def sample(self, read):
        while not self.stop_requested.is_set():
            started = time.monotonic()
            occupied = read()
            self.observe(occupied, clock_ms(), time.monotonic())
            wait_seconds = max(0, self.settings.sample_seconds - (time.monotonic() - started))
            self.stop_requested.wait(wait_seconds)

    def sample_camera(self, camera):
        next_sample = 0.0
        next_preview_attempt = 0.0
        while True:
            self.camera_wakeup.clear()
            if self.stop_requested.is_set():
                return
            now = time.monotonic()
            if now >= next_sample:
                occupied = camera.read(preview=self)
                self.observe(occupied, clock_ms(), time.monotonic())
                next_sample = now + self.settings.sample_seconds
                continue

            next_preview = max(self._next_camera_preview(now), next_preview_attempt)
            if now >= next_preview:
                camera.preview(self)
                next_preview_attempt = now + PREVIEW_FRAME_SECONDS
                continue

            self.camera_wakeup.wait(max(0, min(next_sample, next_preview) - time.monotonic()))

    def run_worker(self):
        if self.demo:
            started = time.monotonic()

            def demo_read():
                phase = int((time.monotonic() - started) // DEMO_PHASE_SECONDS)
                occupied = DEMO_OCCUPANCY[phase % len(DEMO_OCCUPANCY)]
                return {desk["id"] for index, desk in enumerate(self.settings.desks) if index in occupied}

            self.sample(demo_read)
            return

        from .camera import CameraSource

        while not self.stop_requested.is_set():
            try:
                with CameraSource(self.settings.camera, self.settings.desks) as camera:
                    self.sample_camera(camera)
            except (OSError, RuntimeError) as error:
                self.mark_offline(error)
                self.stop_requested.wait(5)

    def set_demo_paused(self, paused):
        with self.lock:
            self.demo_paused = paused

    def report_dates(self):
        with self.lock:
            today = local_date(clock_ms(), self.settings.timezone)
            dates = self.store.archived_dates(self._first_retained_day(today), today)
        return {"today": today.isoformat(), "dates": dates}

    def daily_report(self, requested_day):
        with self.lock:
            today = local_date(clock_ms(), self.settings.timezone)
            day = today if requested_day is None else date.fromisoformat(requested_day)
            if requested_day is not None and day.isoformat() != requested_day:
                raise ValueError("Use a date in YYYY-MM-DD format")
            if day > today:
                raise ValueError("Choose today or an earlier date")
            self.record_desk_roster(today)
            source_status = self.source_status
            if self.last_tick is not None and time.monotonic() - self.last_tick > self.max_gap:
                source_status = "offline"
            statuses = {desk_id: state.label if source_status == "online" else "unknown"
                        for desk_id, state in self.states.items()}
            live_desks = [{"id": desk["id"], "label": desk["label"], "status": statuses[desk["id"]]}
                          for desk in self.desks]
            report = self.store.report(day, statuses)
            demo_paused = self.demo_paused
            last_ms = self.last_ms

        last_reading = (datetime.fromtimestamp(last_ms / 1000, self.settings.timezone).isoformat(timespec="seconds")
                        if last_ms is not None else None)
        return {"date": day.isoformat(), "today": today.isoformat(), "timezone": self.settings.timezone_name,
                "mode": "demo" if self.demo else "camera", "source_status": source_status,
                "demo_paused": demo_paused, "last_reading_at": last_reading, "live_desks": live_desks, **report}


def to_csv(report):
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(["date", "timezone", "desk_id", "desk_label", "occupied_seconds", "observed_seconds"])
    for desk in report["desks"]:
        label = desk["label"]
        if label[0] in "=+-@":
            label = "'" + label
        writer.writerow([report["date"], report["timezone"], desk["id"], label,
                         desk["occupied_seconds"], desk["observed_seconds"]])
    return output.getvalue().encode("utf-8-sig")


class DashboardHandler(BaseHTTPRequestHandler):
    def check_local_host(self):
        hostname = self.headers.get("Host", "").split(":", 1)[0].lower()
        if hostname in ("127.0.0.1", "localhost"):
            return True
        self.respond_json(403, {"error": "Open the dashboard through localhost"})
        return False

    def do_GET(self):
        if not self.check_local_host():
            return
        try:
            request = urlsplit(self.path)
        except ValueError:
            self.respond_json(400, {"error": "Invalid request"})
            return
        if request.path in STATIC_ROUTES:
            filename, content_type = STATIC_ROUTES[request.path]
            self.respond(200, (STATIC_DIR / filename).read_bytes(), content_type)
        elif request.path == "/api/camera.jpg":
            self.respond_camera_preview()
        elif request.path == "/api/report-dates":
            self.respond_json(200, self.server.monitor.report_dates())
        elif request.path in ("/api/day", "/api/day.csv"):
            requested_day = parse_qs(request.query, keep_blank_values=True).get("date", [None])[-1]
            try:
                report = self.server.monitor.daily_report(requested_day)
            except (ValueError, OverflowError, OSError):
                self.respond_json(400, {"error": "Choose today or an earlier date in YYYY-MM-DD format"})
                return
            if request.path == "/api/day.csv":
                filename = f'desk-occupancy-{report["date"]}.csv'
                self.respond(200, to_csv(report), "text/csv; charset=utf-8", filename)
            else:
                self.respond_json(200, report)
        else:
            self.respond_json(404, {"error": "Page unavailable"})

    def respond_camera_preview(self):
        monitor = self.server.monitor
        if monitor.demo:
            self.respond_json(404, {"error": "Camera view is unavailable in demo mode"})
            return
        if self.headers.get("X-Desk-Preview") != "1":
            self.respond_json(403, {"error": "Open Camera view in the local dashboard"})
            return
        jpeg = monitor.request_camera_preview()
        if jpeg is None:
            self.respond_json(503, {"error": "No recent camera frame"})
        else:
            self.respond(200, jpeg, "image/jpeg")

    def do_PUT(self):
        if not self.check_local_host():
            return
        if self.path != "/api/demo" or not self.server.monitor.demo:
            self.respond_json(404, {"error": "Simulator controls are unavailable"})
            return
        origin = self.headers.get("Origin")
        if origin and origin != f'http://{self.headers["Host"]}':
            self.respond_json(403, {"error": "Use the local dashboard to control the simulator"})
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 256 or self.headers.get_content_type() != "application/json":
                raise ValueError
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict) or type(body.get("paused")) is not bool:
                raise ValueError
        except ValueError:
            self.respond_json(400, {"error": "Supply a JSON boolean named paused"})
            return
        self.server.monitor.set_demo_paused(body["paused"])
        self.respond_json(200, {"paused": body["paused"]})

    def respond_json(self, status, value):
        self.respond(status, json.dumps(value).encode("utf-8"), "application/json; charset=utf-8")

    def respond(self, status, body, content_type, filename=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; img-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'")
        if content_type == "image/jpeg":
            self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        LOGGER.debug(format, *args)


@contextmanager
def _dashboard_server(settings, demo, port, *, external=False):
    with ThreadingHTTPServer(("127.0.0.1", port), DashboardHandler) as server:
        monitor = Monitor(settings, demo, external=external)
        server.monitor = monitor
        monitor.start()
        print(f"Desk Occupancy {'demo' if demo else 'dashboard'} at http://127.0.0.1:{server.server_port}", flush=True)
        try:
            yield server
        finally:
            monitor.close()


def serve(settings, demo, port):
    with _dashboard_server(settings, demo, port) as server:
        server.serve_forever()


@contextmanager
def live_dashboard(settings, port):
    with _dashboard_server(settings, False, port, external=True) as server:
        thread = threading.Thread(target=server.serve_forever, name="desk-dashboard", daemon=True)
        thread.start()
        try:
            yield server.monitor
        finally:
            server.shutdown()
            thread.join()
