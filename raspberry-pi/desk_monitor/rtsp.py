"""Read the newest frame from a live RTSP camera."""

import os
from threading import Condition, Thread
from urllib.parse import urlsplit


DEFAULT_URL_ENV = "DESK_CAMERA_RTSP_URL"
TIMEOUT_SECONDS = 5


class RtspCapture:
    def __init__(self, cv2, camera):
        variable = camera.get("url_env", DEFAULT_URL_ENV)
        url = os.environ.get(variable, "").strip()
        if not url:
            raise RuntimeError(f"Set {variable} to the camera's RTSP URL.")
        try:
            address = urlsplit(url)
            valid_url = address.scheme == "rtsp" and address.hostname and not address.fragment
        except ValueError:
            valid_url = False
        if not valid_url or any(character.isspace() for character in url):
            raise RuntimeError(f"{variable} must contain a valid RTSP camera URL.")

        self._condition = Condition()
        self._closed = False
        self._frame = None
        self._stream = cv2.VideoCapture()
        try:
            timeout_ms = TIMEOUT_SECONDS * 1000
            # Older Python bindings omit the names for these OpenCV video I/O properties.
            open_timeout = getattr(cv2, "CAP_PROP_OPEN_TIMEOUT_MSEC", 53)
            read_timeout = getattr(cv2, "CAP_PROP_READ_TIMEOUT_MSEC", 54)
            try:
                opened = self._stream.open(url, cv2.CAP_FFMPEG, [
                    open_timeout, timeout_ms,
                    read_timeout, timeout_ms,
                ])
            except (AttributeError, TypeError):
                raise RuntimeError("RTSP requires an OpenCV build with FFmpeg and capture timeouts.") from None
            except cv2.error:
                opened = False
            if not opened:
                raise RuntimeError(f"Could not open the RTSP camera. Check the network and {variable}.")
            self._worker = Thread(target=self._read_frames, args=(cv2,), name="rtsp-camera", daemon=True)
            self._worker.start()
        except BaseException:
            self._stream.release()
            raise

    def _read_frames(self, cv2):
        try:
            while True:
                success, frame = self._stream.read()
                with self._condition:
                    if self._closed or not success or frame is None or frame.size == 0:
                        break
                    # Replace queued frames so slow detection still sees the live view.
                    self._frame = frame
                    self._condition.notify()
        except cv2.error:
            pass
        finally:
            with self._condition:
                self._closed = True
                self._frame = None
                self._condition.notify_all()
            self._stream.release()

    def read_frame(self):
        with self._condition:
            if not self._condition.wait_for(lambda: self._closed or self._frame is not None, TIMEOUT_SECONDS):
                raise RuntimeError("Timed out waiting for an RTSP camera frame.")
            if self._closed:
                raise RuntimeError("The RTSP camera stream stopped delivering frames.")
            frame, self._frame = self._frame, None
            return frame

    def release(self):
        with self._condition:
            self._closed = True
            self._frame = None
            self._condition.notify_all()
        self._worker.join(timeout=TIMEOUT_SECONDS + 1)
