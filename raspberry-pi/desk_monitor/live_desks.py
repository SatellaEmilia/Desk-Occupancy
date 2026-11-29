"""Edit desk zones in the YOLO preview and publish anonymous observations."""

from time import monotonic

from .config import save_desk_zones
from .preview import publish_preview
from .server import clock_ms
from .zone_editor import ZoneEditor


def occupied_desk_ids(desks, anchors):
    """Count a desk only when a person's normalized center has one owner."""
    occupied = set()
    for x, y in anchors:
        matches = []
        for desk in desks:
            left, top, right, bottom = desk["zone"]
            if left <= x <= right and top <= y <= bottom:
                matches.append(desk["id"])
        if len(matches) == 1:
            occupied.add(matches[0])
    return occupied


class LiveDesks:
    def __init__(self, monitor, config_path):
        self._monitor = monitor
        self._config_path = config_path
        camera = monitor.settings.camera
        self._saved_size = camera.get("width", 640), camera.get("height", 480)
        self._saved_desks = [dict(desk) for desk in monitor.settings.desks]
        self._size = None
        self._editor = None
        self._editing = False
        self._status = ""
        self._last_sample = None

    @property
    def _has_valid_saved_zones(self):
        return bool(self._saved_desks) and self._size == self._saved_size

    def _enter_editor(self):
        if not self._editing:
            self._editing = True
            self._last_sample = None
            self._monitor.configure_desks(self._saved_desks, calibrating=True)

    def _leave_editor(self):
        self._monitor.configure_desks(self._saved_desks, calibrating=False)
        self._editing = False
        self._status = ""
        self._last_sample = None

    def _set_frame_geometry(self, cv2, window, size):
        self._size = size
        self._editor = ZoneEditor(self._saved_desks, *size)
        self._status = ""
        if not self._has_valid_saved_zones:
            self._enter_editor()
            if self._saved_desks:
                self._status = "Camera framing changed. Check all seat zones, then press S."

        def mouse(event, x, y, flags, _):
            if not self._editing:
                return
            if event == cv2.EVENT_LBUTTONDOWN:
                self._editor.press(x, y)
                self._status = ""
            elif event == cv2.EVENT_MOUSEMOVE and flags & cv2.EVENT_FLAG_LBUTTON:
                self._editor.drag(x, y)
            elif event == cv2.EVENT_LBUTTONUP:
                self._editor.release(x, y)

        cv2.setMouseCallback(window, mouse)

    def update(self, cv2, window, image, result, *, frame):
        height, width = image.shape[:2]
        if (width, height) != self._size:
            self._set_frame_geometry(cv2, window, (width, height))
        max_x, max_y = max(1, width - 1), max(1, height - 1)

        boxes = result.boxes
        bounds = boxes.xyxy.cpu().tolist() if boxes is not None and boxes.id is not None else []
        anchors = [
            ((left + right) / (2 * max_x), (top + bottom) / (2 * max_y))
            for left, top, right, bottom in bounds
        ]
        desks = self._editor.desks
        occupied = occupied_desk_ids(desks, anchors)
        if not self._editing:
            now = monotonic()
            if self._last_sample is None or now - self._last_sample >= self._monitor.settings.sample_seconds:
                self._monitor.observe(occupied, clock_ms(), now)
                self._last_sample = now

        person_boxes = (
            (left / max_x, top / max_y, right / max_x, bottom / max_y)
            for left, top, right, bottom in bounds
        )
        publish_preview(self._monitor, cv2, frame, desks, occupied, person_boxes)

        for desk in desks:
            left, top, right, bottom = desk["zone"]
            start = round(left * max_x), round(top * max_y)
            end = round(right * max_x), round(bottom * max_y)
            selected = self._editing and desk["id"] == self._editor.selected_id
            color = (100, 235, 100) if desk["id"] in occupied else (255, 180, 75)
            cv2.rectangle(image, start, end, color, 2 if selected else 1)
            cv2.putText(image, desk["label"], (start[0] + 4, max(14, start[1] - 5)),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.48, color, 1, cv2.LINE_AA)
        for x, y in anchors:
            if 0 <= x <= 1 and 0 <= y <= 1:
                point = round(x * max_x), round(y * max_y)
                cv2.circle(image, point, 5, (25, 25, 25), -1, cv2.LINE_AA)
                cv2.circle(image, point, 3, (255, 255, 255), -1, cv2.LINE_AA)
        if self._editing:
            for x, y in self._editor.corners:
                cv2.rectangle(image, (x - 3, y - 3), (x + 3, y + 3), (255, 255, 255), -1)
            if self._editor.redraw_anchor is not None:
                cv2.circle(image, self._editor.redraw_anchor, 5, (255, 255, 255), -1)
        self._draw_hint(cv2, image)

    def _draw_hint(self, cv2, image):
        if not self._editing:
            lines = ["E Edit desks   Q Quit"]
        else:
            hint = self._status
            if self._editor.redrawing:
                corner = "first" if self._editor.redraw_anchor is None else "opposite"
                hint = f"Click the {corner} corner of the seat zone. Esc cancels this action."
            elif not hint:
                hint = "Draw a zone around the seated person's center dot. Keep zones apart."
            lines = [hint, "A Add   R Redraw   D Delete   Tab Select   S Save   Esc Cancel   Q Quit"]

        height, width = image.shape[:2]
        panel_top = max(0, height - 19 * len(lines) - 4)
        cv2.rectangle(image, (0, panel_top), (width - 1, height - 1), (25, 25, 25), -1)
        for index, line in enumerate(lines):
            cv2.putText(image, line, (7, panel_top + 15 + index * 19),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.44, (245, 245, 245), 1, cv2.LINE_AA)

    def _save(self):
        desks = self._editor.desks
        if not desks:
            self._status = "Add at least one desk before saving."
            return
        try:
            save_desk_zones(self._config_path, self._editor.changes(), camera_size=self._size)
        except (OSError, ValueError) as error:
            self._status = "Could not save desk zones. See the terminal."
            print(f"Could not save desk zones: {error}", flush=True)
            return
        self._saved_desks = desks
        self._saved_size = self._size
        self._editor.cancel_redraw()
        self._editor.mark_saved()
        self._leave_editor()

    def key(self, key: int) -> bool:
        """Handle local editor controls and leave window controls to the caller."""
        if self._editor is None:
            return False
        if key in (ord("e"), ord("E")):
            self._enter_editor()
            return True
        if not self._editing:
            return False

        commands = {
            ord("a"): self._editor.begin_add,
            ord("r"): self._editor.begin_redraw,
            ord("d"): self._editor.delete_selected,
            ord("s"): self._save,
            9: self._editor.select_next,
        }
        if ord("A") <= key <= ord("Z"):
            key += ord("a") - ord("A")
        if action := commands.get(key):
            self._status = ""
            action()
            return True
        if key == 27:
            if self._editor.cancel_redraw():
                self._status = "Drawing canceled."
            elif self._has_valid_saved_zones:
                self._editor = ZoneEditor(self._saved_desks, *self._size)
                self._leave_editor()
            else:
                self._status = "Save at least one desk to start live readings."
            return True
        return False
