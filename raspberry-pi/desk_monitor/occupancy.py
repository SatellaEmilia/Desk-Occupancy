"""Debounce observations and store daily desk rosters and hourly durations."""

import sqlite3
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, time as midnight, timedelta
from functools import lru_cache
from pathlib import Path


HOUR_MS = 3_600_000


@dataclass
class DeskState:
    occupied: bool | None = None
    candidate: bool | None = None
    candidate_since: float = 0

    def observe(self, occupied, now, confirmation_seconds):
        if self.candidate != occupied:
            self.candidate = occupied
            self.candidate_since = now
        if now - self.candidate_since >= confirmation_seconds:
            self.occupied = occupied

    @property
    def label(self):
        if self.occupied is None:
            return "unknown"
        return "occupied" if self.occupied else "vacant"


@lru_cache(maxsize=16)
def day_bounds(day, zone):
    day_start = datetime.combine(day, midnight.min, tzinfo=zone)
    day_end = datetime.combine(day + timedelta(days=1), midnight.min, tzinfo=zone)
    return int(day_start.timestamp()) * 1000, int(day_end.timestamp()) * 1000


def local_date(timestamp_ms, zone):
    return datetime.fromtimestamp(timestamp_ms / 1000, zone).date()


class OccupancyStore:
    def __init__(self, database, zone, desks=()):
        if database != ":memory:":
            Path(database).parent.mkdir(parents=True, exist_ok=True)
        self.zone = zone
        self.connection = sqlite3.connect(database, check_same_thread=False)
        with self.connection:
            self.connection.execute("""
                CREATE TABLE IF NOT EXISTS hourly_occupancy (
                    day TEXT NOT NULL,
                    hour_start_ms INTEGER NOT NULL,
                    desk_id TEXT NOT NULL,
                    occupied_ms INTEGER NOT NULL,
                    observed_ms INTEGER NOT NULL,
                    PRIMARY KEY (day, hour_start_ms, desk_id)
                )
            """)
            self.connection.execute("""
                CREATE TABLE IF NOT EXISTS daily_desks (
                    day TEXT NOT NULL,
                    desk_id TEXT NOT NULL,
                    label TEXT NOT NULL,
                    PRIMARY KEY (day, desk_id)
                )
            """)
            missing_desks = self.connection.execute("""
                SELECT DISTINCT hourly.day, hourly.desk_id
                FROM hourly_occupancy AS hourly
                WHERE NOT EXISTS (
                    SELECT 1 FROM daily_desks AS daily
                    WHERE daily.day = hourly.day AND daily.desk_id = hourly.desk_id
                )
            """).fetchall()
            if missing_desks:
                labels = {desk["id"]: desk["label"] for desk in desks}
                self.connection.executemany("""
                    INSERT INTO daily_desks (day, desk_id, label) VALUES (?, ?, ?)
                    ON CONFLICT (day, desk_id) DO NOTHING
                """, ((day, desk_id, labels.get(desk_id, desk_id)) for day, desk_id in missing_desks))

    def close(self):
        self.connection.close()

    def record_desk_roster(self, day, desks):
        """Update labels for the supplied day while retaining its retired desks."""
        stamp = day.isoformat()
        with self.connection:
            self.connection.executemany("""
                INSERT INTO daily_desks (day, desk_id, label) VALUES (?, ?, ?)
                ON CONFLICT (day, desk_id) DO UPDATE SET label = excluded.label
                WHERE daily_desks.label != excluded.label
            """, ((stamp, desk["id"], desk["label"]) for desk in desks))

    def add_interval(self, start_ms, end_ms, states):
        """Commit a measured interval across all known desks in one transaction."""
        readings = [(desk_id, occupied) for desk_id, occupied in states.items() if occupied is not None]
        if not readings or start_ms >= end_ms:
            return
        rows = []
        while start_ms < end_ms:
            day = local_date(start_ms, self.zone)
            day_start, day_end = day_bounds(day, self.zone)
            hour_start = day_start + (start_ms - day_start) // HOUR_MS * HOUR_MS
            interval_end = min(hour_start + HOUR_MS, day_end, end_ms)
            duration = interval_end - start_ms
            rows.extend((day.isoformat(), hour_start, desk_id, duration if occupied else 0, duration)
                        for desk_id, occupied in readings)
            start_ms = interval_end
        with self.connection:
            self.connection.executemany("""
                INSERT INTO hourly_occupancy VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (day, hour_start_ms, desk_id) DO UPDATE SET
                    occupied_ms = occupied_ms + excluded.occupied_ms,
                    observed_ms = observed_ms + excluded.observed_ms
            """, rows)

    def discard_before(self, day):
        stamp = day.isoformat()
        with self.connection:
            self.connection.execute("DELETE FROM hourly_occupancy WHERE day < ?", (stamp,))
            self.connection.execute("DELETE FROM daily_desks WHERE day < ?", (stamp,))

    def archived_dates(self, first_day, today):
        bounds = {"first": first_day.isoformat(), "today": today.isoformat()}
        rows = self.connection.execute("""
            SELECT day FROM daily_desks WHERE day >= :first AND day < :today
            UNION
            SELECT day FROM hourly_occupancy WHERE day >= :first AND day < :today
            ORDER BY day
        """, bounds)
        return [day for (day,) in rows]

    def report(self, day, desk_statuses):
        start_ms, end_ms = day_bounds(day, self.zone)
        hours = {stamp: [0, 0] for stamp in range(start_ms, end_ms, HOUR_MS)}
        local_hours = {stamp: datetime.fromtimestamp(stamp / 1000, self.zone) for stamp in hours}
        hour_labels = {stamp: hour.strftime("%H:%M") for stamp, hour in local_hours.items()}
        clock_counts = Counter(hour_labels.values())
        for stamp, label in hour_labels.items():
            if clock_counts[label] > 1:
                hour_labels[stamp] = f"{label} {local_hours[stamp]:%Z}"
        day_stamp = day.isoformat()
        labels = dict(self.connection.execute("""
            SELECT desk_id, label FROM daily_desks WHERE day = ? ORDER BY rowid
        """, (day_stamp,)))
        totals = {desk_id: [0, 0] for desk_id in labels}
        desk_hours = {}
        for desk_id, hour_stamp, occupied_ms, observed_ms in self.connection.execute("""
            SELECT desk_id, hour_start_ms, occupied_ms, observed_ms
            FROM hourly_occupancy WHERE day = ? ORDER BY hour_start_ms
        """, (day_stamp,)):
            desk_total = totals.setdefault(desk_id, [0, 0])
            desk_total[0] += occupied_ms
            desk_total[1] += observed_ms
            if hour_stamp in hours:
                hours[hour_stamp][0] += occupied_ms
                hours[hour_stamp][1] += observed_ms
                if observed_ms:
                    desk_hours.setdefault(desk_id, []).append({
                        "label": hour_labels[hour_stamp],
                        "occupied_seconds": occupied_ms / 1000,
                        "observed_seconds": observed_ms / 1000,
                    })

        timeline = [{"label": hour_labels[stamp], "occupied_seconds": occupied_ms / 1000,
                     "observed_seconds": observed_ms / 1000}
                    for stamp, (occupied_ms, observed_ms) in hours.items()]

        return {
            "desks": [{"id": desk_id, "label": labels.get(desk_id, desk_id),
                       "status": desk_statuses.get(desk_id, "unknown"),
                       "occupied_seconds": occupied_ms / 1000, "observed_seconds": observed_ms / 1000}
                      for desk_id, (occupied_ms, observed_ms) in totals.items()],
            "hours": timeline,
            "desk_hours": desk_hours,
        }
