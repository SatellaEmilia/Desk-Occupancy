"""Mouse editing for normalized desk zones in the calibration preview."""

from dataclasses import dataclass
from uuid import uuid4

from .config import nonempty_string


Pixel = tuple[int, int]
Point = tuple[float, float]
Zone = tuple[float, float, float, float]
CORNERS = ((-1, -1), (1, -1), (1, 1), (-1, 1))


@dataclass(frozen=True)
class _Drag:
    desk_id: str
    start: Point
    zone: Zone
    corner: tuple[int, int] | None = None


def _clamp(value, minimum, maximum):
    return min(maximum, max(minimum, value))


class ZoneEditor:
    """Select, move, resize, and redraw desk zones without opening the config file."""

    handle_radius = 8

    def __init__(self, desks, width, height):
        self._desks = {desk["id"]: {**desk, "zone": tuple(desk["zone"])} for desk in desks}
        self.mark_saved()
        self.selected_id = next(iter(self._desks), None)
        self._max_x, self._max_y = max(1, width - 1), max(1, height - 1)
        self._min_x, self._min_y = min(12, self._max_x), min(12, self._max_y)
        self._drag: _Drag | None = None
        self._draw_mode: str | None = None
        self.redraw_anchor: Pixel | None = None

    @property
    def desks(self) -> list[dict]:
        return [desk.copy() for desk in self._desks.values()]

    @property
    def zones(self) -> dict[str, Zone]:
        return {desk_id: desk["zone"] for desk_id, desk in self._desks.items()}

    @property
    def dirty(self) -> bool:
        return self._desks != self._saved

    def changes(self) -> dict[str, tuple[dict | None, dict | None]]:
        changes = {}
        for desk_id in dict.fromkeys((*self._saved, *self._desks)):
            previous = self._saved.get(desk_id)
            current = self._desks.get(desk_id)
            if previous != current:
                changes[desk_id] = (
                    previous.copy() if previous is not None else None,
                    current.copy() if current is not None else None,
                )
        return changes

    def mark_saved(self):
        self._saved = {desk_id: desk.copy() for desk_id, desk in self._desks.items()}

    @property
    def corners(self) -> tuple[Pixel, ...]:
        if self.selected_id is None:
            return ()
        left, top, right, bottom = self._desks[self.selected_id]["zone"]
        x0, x1 = round(left * self._max_x), round(right * self._max_x)
        y0, y1 = round(top * self._max_y), round(bottom * self._max_y)
        return (x0, y0), (x1, y0), (x1, y1), (x0, y1)

    def select_next(self):
        if self.selected_id is None:
            return
        desk_ids = tuple(self._desks)
        index = desk_ids.index(self.selected_id)
        self.selected_id = desk_ids[(index + 1) % len(desk_ids)]
        self.cancel_redraw()
        self._drag = None

    def rename_selected(self, label: str) -> None:
        if self.selected_id is not None:
            self._desks[self.selected_id]["label"] = nonempty_string(label, "Desk name")

    def delete_selected(self) -> dict | None:
        if self.selected_id is None:
            return None
        index = tuple(self._desks).index(self.selected_id)
        removed = self._desks.pop(self.selected_id)
        remaining_ids = tuple(self._desks)
        self.selected_id = remaining_ids[min(index, len(remaining_ids) - 1)] if remaining_ids else None
        self.cancel_redraw()
        self._drag = None
        return removed

    @property
    def adding(self) -> bool:
        return self._draw_mode in ("add", "add_multiple")

    @property
    def redrawing(self) -> bool:
        return self._draw_mode is not None

    def begin_add(self, *, repeat=False):
        self._drag = None
        self._draw_mode = "add_multiple" if repeat else "add"
        self.redraw_anchor = None

    def begin_redraw(self):
        self._drag = None
        self._draw_mode = "redraw" if self.selected_id is not None else None
        self.redraw_anchor = None

    def cancel_redraw(self) -> bool:
        was_redrawing = self.redrawing
        self._draw_mode = None
        self.redraw_anchor = None
        return was_redrawing

    def _position(self, x, y) -> Point:
        return _clamp(x / self._max_x, 0, 1), _clamp(y / self._max_y, 0, 1)

    def press(self, x, y):
        if self.redrawing:
            self._redraw_click(x, y)
            return

        self._drag = None
        start = self._position(x, y)
        distances = ((max(abs(x - px), abs(y - py)), index) for index, (px, py) in enumerate(self.corners))
        distance, index = min(distances, default=(float("inf"), 0))
        if distance <= self.handle_radius:
            self._drag = _Drag(self.selected_id, start, self._desks[self.selected_id]["zone"], CORNERS[index])
            return

        scores = []
        for desk_id, (left, top, right, bottom) in self.zones.items():
            if left <= start[0] <= right and top <= start[1] <= bottom:
                scores.append(((right - left) * (bottom - top), desk_id != self.selected_id, desk_id))
        if scores:
            self.selected_id = min(scores)[2]
            self._drag = _Drag(self.selected_id, start, self._desks[self.selected_id]["zone"])

    def drag(self, x, y):
        if self._drag is None:
            return
        drag = self._drag
        point = self._position(x, y)
        dx, dy = point[0] - drag.start[0], point[1] - drag.start[1]
        left, top, right, bottom = drag.zone

        if (dx, dy) == (0, 0):
            zone = drag.zone
        elif drag.corner is None:
            dx = _clamp(dx, -left, 1 - right)
            dy = _clamp(dy, -top, 1 - bottom)
            zone = left + dx, top + dy, right + dx, bottom + dy
        else:
            horizontal, vertical = drag.corner
            min_width = min(self._min_x / self._max_x, right - left)
            min_height = min(self._min_y / self._max_y, bottom - top)
            if horizontal < 0:
                left = _clamp(left + dx, 0, right - min_width)
            else:
                right = _clamp(right + dx, left + min_width, 1)
            if vertical < 0:
                top = _clamp(top + dy, 0, bottom - min_height)
            else:
                bottom = _clamp(bottom + dy, top + min_height, 1)
            zone = left, top, right, bottom
        self._desks[drag.desk_id]["zone"] = zone

    def release(self, x, y):
        self.drag(x, y)
        self._drag = None

    def _redraw_click(self, x, y):
        point = _clamp(x, 0, self._max_x), _clamp(y, 0, self._max_y)
        if self.redraw_anchor is None:
            self.redraw_anchor = point
            return
        delta_x = abs(self.redraw_anchor[0] - point[0])
        delta_y = abs(self.redraw_anchor[1] - point[1])
        if delta_x < self._min_x or delta_y < self._min_y:
            return
        start, end = self._position(*self.redraw_anchor), self._position(*point)
        left, right = sorted((start[0], end[0]))
        top, bottom = sorted((start[1], end[1]))
        zone = left, top, right, bottom
        if self.adding:
            desk_id = f"desk-{uuid4().hex}"
            labels = {desk["label"].casefold() for desk in self._desks.values()}
            number = next(index for index in range(1, len(labels) + 2) if f"desk {index:02}" not in labels)
            self._desks[desk_id] = {"id": desk_id, "label": f"Desk {number:02}", "zone": zone}
            self.selected_id = desk_id
            if self._draw_mode == "add_multiple":
                self.redraw_anchor = None
                return
        else:
            self._desks[self.selected_id]["zone"] = zone
        self.cancel_redraw()
