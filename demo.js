const timezone = "Asia/Bangkok";
const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;
const offsetMs = 7 * hourMs;
const sampleMs = 10 * 60 * 1000;
const occupiedByPhase = [
  [0, 2, 4], [0, 1, 2, 4], [1, 2, 4, 5], [1, 4, 5], [5], [], [3, 5], [0, 3, 5], [0, 2, 3, 4],
];

function localTimestamp(ms) {
  return `${new Date(ms + offsetMs).toISOString().slice(0, 19)}+07:00`;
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
  const started = Date.now();
  const liveIntervals = [{ start: started, end: started }];
  let lastReading = started;
  let paused = false;

  function dailyReport(requestedDate) {
    const now = Date.now();
    if (!paused) {
      lastReading = now;
      liveIntervals.at(-1).end = now;
    }

    const todayStart = Math.floor((now + offsetMs) / dayMs) * dayMs - offsetMs;
    const today = localTimestamp(todayStart).slice(0, 10);
    const date = requestedDate || today;
    const dayStart = Date.parse(`${date}T00:00:00+07:00`);
    const daysAgo = (todayStart - dayStart) / dayMs;
    const stale = now - lastReading >= 6000;
    const phase = Math.floor(Math.max(0, lastReading - started) / 12000);
    const occupied = occupiedByPhase[phase % occupiedByPhase.length];
    const desks = Array.from({ length: 6 }, (_, index) => {
      const number = String(index + 1).padStart(2, "0");
      const status = stale ? "unknown" : occupied.includes(index) ? "occupied" : "vacant";
      return { id: `desk-${number}`, label: `Desk ${number}`, status, ...emptyTotals() };
    });
    const hours = Array.from({ length: 24 }, (_, hour) => ({
      label: `${String(hour).padStart(2, "0")}:00`, ...emptyTotals(),
    }));

    function addInterval(start, end, isOccupied) {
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

    if (daysAgo >= 0 && daysAgo <= 6) {
      const sessionDay = dayStart <= started && started < dayStart + dayMs;
      const seedStart = sessionDay ? Math.max(dayStart, started - 6 * hourMs) : dayStart + 8 * hourMs;
      const seedEnd = sessionDay ? started : Math.min(dayStart + 17 * hourMs, started);
      for (let start = seedStart, slot = 0; start < seedEnd; start += sampleMs, slot += 1) {
        addInterval(start, Math.min(start + sampleMs, seedEnd), index => (slot * 7 + index * 3 + daysAgo * 2) % 11 < 8 - index);
      }

      for (const interval of liveIntervals) {
        const end = Math.min(interval.end, dayStart + dayMs);
        for (let start = Math.max(interval.start, dayStart); start < end;) {
          const slot = Math.floor((start - started) / 12000);
          const next = Math.min(end, started + (slot + 1) * 12000);
          const occupied = occupiedByPhase[slot % occupiedByPhase.length];
          addInterval(start, next, index => occupied.includes(index));
          start = next;
        }
      }
    }

    return {
      date, today, timezone, desks, hours, mode: "demo", demo_paused: paused,
      source_status: stale ? "offline" : "online", last_reading_at: localTimestamp(lastReading),
    };
  }

  function setPaused(nextPaused) {
    if (paused && !nextPaused) {
      const now = Date.now();
      liveIntervals.push({ start: now, end: now });
    }
    paused = nextPaused;
  }

  return { dailyReport, setPaused, toCsv };
}
