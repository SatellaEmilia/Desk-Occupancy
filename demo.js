const timezone = "Asia/Bangkok";
const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;
const bangkokOffsetMs = 7 * hourMs;
const historyStepMs = 10 * 60 * 1000;
const livePhaseMs = 12 * 1000;
const staleAfterMs = 6 * 1000;
const historyDays = 7;
const deskCount = 6;
const occupiedByPhase = [
  [0, 2, 4],
  [0, 1, 2, 4],
  [1, 2, 4, 5],
  [1, 4, 5],
  [5],
  [],
  [3, 5],
  [0, 3, 5],
  [0, 2, 3, 4],
];

function localTimestamp(ms) {
  return `${new Date(ms + bangkokOffsetMs).toISOString().slice(0, 19)}+07:00`;
}

function desksOccupiedInPhase(phase) {
  return occupiedByPhase[phase % occupiedByPhase.length];
}

function emptyTotals() {
  return { occupied_seconds: 0, observed_seconds: 0 };
}

function toCsv(report) {
  const rows = [["date", "timezone", "desk_id", "desk_label", "occupied_seconds", "observed_seconds"]];
  for (const desk of report.desks) {
    rows.push([report.date, report.timezone, desk.id, desk.label, desk.occupied_seconds, desk.observed_seconds]);
  }
  return `\uFEFF${rows.map(row => row.join(",")).join("\r\n")}\r\n`;
}

export function createDemo() {
  const sessionStartedAt = Date.now();
  const liveIntervals = [{ start: sessionStartedAt, end: sessionStartedAt }];
  let lastReadingAt = sessionStartedAt;
  let paused = false;

  function phaseAt(timestamp) {
    return Math.floor(Math.max(0, timestamp - sessionStartedAt) / livePhaseMs);
  }

  function dailyReport(requestedDate) {
    const now = Date.now();
    if (!paused) {
      lastReadingAt = now;
      liveIntervals.at(-1).end = now;
    }

    const todayStart = Math.floor((now + bangkokOffsetMs) / dayMs) * dayMs - bangkokOffsetMs;
    const today = localTimestamp(todayStart).slice(0, 10);
    const date = requestedDate || today;
    const dayStart = Date.parse(`${date}T00:00:00+07:00`);
    const daysAgo = (todayStart - dayStart) / dayMs;
    const stale = now - lastReadingAt >= staleAfterMs;
    const occupied = desksOccupiedInPhase(phaseAt(lastReadingAt));
    const desks = Array.from({ length: deskCount }, (_, index) => {
      const number = String(index + 1).padStart(2, "0");
      const status = stale ? "unknown" : occupied.includes(index) ? "occupied" : "vacant";
      return { id: `desk-${number}`, label: `Desk ${number}`, status, ...emptyTotals() };
    });
    const hours = Array.from({ length: 24 }, (_, hour) => ({
      label: `${String(hour).padStart(2, "0")}:00`, ...emptyTotals(),
    }));

    function addInterval(start, end, isOccupied) {
      // Attribute each part of a reading to the hour when it occurred.
      while (start < end) {
        const hourIndex = Math.floor((start - dayStart) / hourMs);
        const next = Math.min(end, dayStart + (hourIndex + 1) * hourMs);
        const seconds = (next - start) / 1000;
        const hour = hours[hourIndex];
        desks.forEach((desk, index) => {
          desk.observed_seconds += seconds;
          hour.observed_seconds += seconds;
          if (isOccupied(index)) {
            desk.occupied_seconds += seconds;
            hour.occupied_seconds += seconds;
          }
        });
        start = next;
      }
    }

    if (daysAgo >= 0 && daysAgo < historyDays) {
      const dayEnd = dayStart + dayMs;
      const sessionDay = dayStart <= sessionStartedAt && sessionStartedAt < dayEnd;
      const seedStart = sessionDay ? Math.max(dayStart, sessionStartedAt - 6 * hourMs) : dayStart + 8 * hourMs;
      const seedEnd = sessionDay ? sessionStartedAt : Math.min(dayStart + 17 * hourMs, sessionStartedAt);
      for (let start = seedStart, slot = 0; start < seedEnd; start += historyStepMs, slot += 1) {
        const end = Math.min(start + historyStepMs, seedEnd);
        addInterval(start, end, index => (slot * 7 + index * 3 + daysAgo * 2) % 11 < 8 - index);
      }

      for (const interval of liveIntervals) {
        const end = Math.min(interval.end, dayEnd);
        let start = Math.max(interval.start, dayStart);
        while (start < end) {
          const phase = phaseAt(start);
          const next = Math.min(end, sessionStartedAt + (phase + 1) * livePhaseMs);
          const occupiedInPhase = desksOccupiedInPhase(phase);
          addInterval(start, next, index => occupiedInPhase.includes(index));
          start = next;
        }
      }
    }

    return {
      date, today, timezone, desks, hours, mode: "demo", demo_paused: paused,
      source_status: stale ? "offline" : "online", last_reading_at: localTimestamp(lastReadingAt),
    };
  }

  function setPaused(nextPaused) {
    if (paused && !nextPaused) {
      // Start a new interval so the report excludes time spent paused.
      const now = Date.now();
      liveIntervals.push({ start: now, end: now });
    }
    paused = nextPaused;
  }

  return { dailyReport, setPaused, toCsv };
}
