const dayMs = 86400000;
const calendar = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" });
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeZone: "UTC" });
const calendarRange = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });
const clockHours = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}:00`);
const minimumMonitoredSeconds = 15 * 60;

function dateOf(value) {
  return new Date(`${value}T12:00:00Z`);
}

function addDays(value, days) {
  return new Date(dateOf(value).getTime() + days * dayMs).toISOString().slice(0, 10);
}

function monday(value) {
  return addDays(value, -((dateOf(value).getUTCDay() + 6) % 7));
}

function observedTime(hours) {
  return hours.reduce((sum, hour) => sum + hour.observed_seconds, 0);
}

function deskObservedTime(detail) {
  return Object.values(detail ?? {}).reduce((sum, hours) => sum + observedTime(hours), 0);
}

function deskRoster(days) {
  const desks = new Map();
  for (const day of days) {
    for (const { id, label } of day.desks ?? []) desks.set(id, label);
  }
  return desks;
}

function mergeDaily(day, daily) {
  if (day.date !== daily.date) return day;
  const observed = observedTime(daily.hours);
  const previousObserved = observedTime(day.hours);
  if (observed < previousObserved) return day;
  const detailIsFresher = daily.desk_hours !== undefined
    && deskObservedTime(daily.desk_hours) >= deskObservedTime(day.desk_hours);

  // An aggregate-only upload can advance the total past the last complete desk breakdown.
  const deskHours = detailIsFresher ? daily.desk_hours
    : observed > previousObserved + 0.0000001 ? undefined : day.desk_hours;
  return {
    ...day,
    timezone: daily.timezone,
    hours: daily.hours,
    desks: Array.from(deskRoster([day, daily]), ([id, label]) => ({ id, label })),
    desk_hours: deskHours,
  };
}

function byClockHour(hours) {
  const result = new Map();
  for (const hour of hours) {
    // A clock hour can happen twice when the clocks turn back.
    const label = hour.label.slice(0, 5);
    const totals = result.get(label) ?? { occupied: 0, observed: 0 };
    totals.occupied += hour.occupied_seconds;
    totals.observed += hour.observed_seconds;
    result.set(label, totals);
  }
  return result;
}

function level(occupied, observed) {
  if (!observed) return "none";
  if (!occupied) return "zero";
  const share = occupied / observed;
  if (share < 1 / 3) return "low";
  return share < 2 / 3 ? "medium" : "high";
}

function visibleHours(labels, dayTotals, mode) {
  const hours = Array.from(labels).sort();
  if (mode === "all") return hours;

  const observed = hours.filter(hour => dayTotals.some(totals => totals.get(hour)?.observed > 0));
  return observed.length ? hours.slice(hours.indexOf(observed[0]), hours.indexOf(observed.at(-1)) + 1) : hours;
}

function rankHours(summaries) {
  const recorded = summaries.filter(hour => hour.observed > 0);
  if (!recorded.length) return null;

  const requiredDays = Math.min(2, Math.max(...recorded.map(hour => hour.coveredDays)));
  const eligible = recorded.filter(hour => hour.coveredDays >= requiredDays);
  const byCoverage = (first, second) => second.coveredDays - first.coveredDays
    || second.observedDays - first.observedDays || second.observed - first.observed;
  const busiest = eligible.filter(hour => hour.occupied > 0)
    .sort((first, second) => second.rate - first.rate || second.occupied - first.occupied || byCoverage(first, second))[0];
  const quietest = [...eligible].sort((first, second) => first.rate - second.rate || byCoverage(first, second))[0];
  const tied = eligible.length > 1 && eligible.every(hour => Math.abs(hour.rate - quietest.rate) < 0.0000001);
  return {
    busiest,
    quietest: eligible.length > 1 && quietest.rate < 1 ? quietest : undefined,
    eligible: eligible.length,
    requiredDays,
    tied,
  };
}

export function createWeekComparison({ loadWeek, duration, formatRate }) {
  const panel = document.getElementById("weekPanel");
  const range = document.getElementById("weekRange");
  const previous = document.getElementById("weekPrevious");
  const next = document.getElementById("weekNext");
  const deskFilter = document.getElementById("weekDesk");
  const hoursFilter = document.getElementById("weekHours");
  const deskCoverage = document.getElementById("weekDeskCoverage");
  const status = document.getElementById("weekStatus");
  const view = document.getElementById("weekView");
  const columns = document.getElementById("weekColumns");
  const rows = document.getElementById("weekRows");
  const insights = document.getElementById("weekInsights");
  const insightNote = document.getElementById("weekInsightNote");
  const busy = {
    button: document.getElementById("weekBusy"),
    label: document.getElementById("weekBusyLabel"),
    hour: document.getElementById("weekBusyHour"),
    detail: document.getElementById("weekBusyDetail"),
  };
  const quiet = {
    button: document.getElementById("weekQuiet"),
    label: document.getElementById("weekQuietLabel"),
    hour: document.getElementById("weekQuietHour"),
    detail: document.getElementById("weekQuietDetail"),
  };
  const upcomingKey = document.getElementById("weekUpcomingKey");
  const unavailableKey = document.getElementById("weekUnavailableKey");
  const readout = document.getElementById("weekReadout");
  const scroll = panel.querySelector(".week-scroll");

  let daily;
  let start;
  let snapshot;
  let pending;
  let selected;
  let selectedDesk = "";
  let renderedDesks = "";
  let nearView = false;
  let renderedHours = "";

  function showStatus(message, keepView = false) {
    if (!keepView) {
      view.hidden = true;
      deskCoverage.hidden = true;
      insights.hidden = true;
      hoursFilter.disabled = true;
    }
    status.hidden = false;
    if (status.textContent !== message) status.textContent = message;
  }

  function updateDeskFilter(roster) {
    const desks = [...roster].sort(([firstId, first], [secondId, second]) =>
      first.localeCompare(second, undefined, { numeric: true }) || firstId.localeCompare(secondId));
    const key = JSON.stringify(desks);
    if (key !== renderedDesks) {
      const labelCounts = new Map();
      for (const [, label] of desks) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
      const options = desks.map(([id, label]) => new Option(labelCounts.get(label) > 1 ? `${label} (${id})` : label, id));
      // Clear only the options so the selected-content button stays in place.
      deskFilter.length = 0;
      deskFilter.append(new Option("All desks", ""), ...options);
      renderedDesks = key;
    }
    if (!roster.has(selectedDesk)) selectedDesk = "";
    if (deskFilter.value !== selectedDesk) deskFilter.value = selectedDesk;
    deskFilter.disabled = !desks.length;
  }

  function updateControls() {
    const today = daily.today;
    previous.disabled = start <= "0001-01-01";
    next.disabled = start >= monday(today);
    const label = calendarRange.formatRange(dateOf(start), dateOf(addDays(start, 6)));
    if (range.textContent !== label) range.textContent = label;
  }

  function reveal(button, center = false) {
    const viewport = scroll.getBoundingClientRect();
    const bounds = button.getBoundingClientRect();
    const left = viewport.left + columns.firstElementChild.getBoundingClientRect().width;
    const right = viewport.right - columns.lastElementChild.getBoundingClientRect().width;
    const top = viewport.top + columns.getBoundingClientRect().height;
    if (!button.dataset.average) {
      if (bounds.left < left) scroll.scrollLeft += bounds.left - left - 4;
      if (bounds.right > right) scroll.scrollLeft += bounds.right - right + 4;
    }
    if (center) {
      scroll.scrollTop += (bounds.top + bounds.bottom - top - viewport.bottom) / 2;
    } else {
      if (bounds.top < top) scroll.scrollTop += bounds.top - top - 4;
      if (bounds.bottom > viewport.bottom) scroll.scrollTop += bounds.bottom - viewport.bottom + 4;
    }
  }

  function select(button) {
    if (selected !== button) {
      if (selected) {
        selected.tabIndex = -1;
        selected.setAttribute("aria-pressed", "false");
      }
      selected = button;
      selected.tabIndex = 0;
      selected.setAttribute("aria-pressed", "true");
    }
    if (readout.textContent !== button.title) readout.textContent = button.title;
  }

  function updateCell(button, share, description, occupied, observed) {
    if (button.textContent !== share) button.textContent = share;
    if (button.title !== description) {
      button.title = description;
      button.setAttribute("aria-label", description);
    }
    button.dataset.level = level(occupied, observed);
  }

  function updateInsight(card, hour, label, noData) {
    const hourLabel = hour?.hour ?? "—";
    const detail = hour
      ? `${formatRate(hour.occupied, hour.observed)} occupied · ${hour.observedDays} ${hour.observedDays === 1 ? "day" : "days"} · ${duration(hour.observed)} monitored`
      : noData;
    if (card.label.textContent !== label) card.label.textContent = label;
    if (card.hour.textContent !== hourLabel) card.hour.textContent = hourLabel;
    if (card.detail.textContent !== detail) card.detail.textContent = detail;
    card.button.disabled = !hour;
    card.target = hour?.button;
  }

  function updateInsights(summaries) {
    const ranking = rankHours(summaries);
    insights.hidden = !ranking;
    if (!ranking) return null;

    const { busiest, quietest, eligible, requiredDays, tied } = ranking;
    updateInsight(busy, busiest, requiredDays >= 2 ? "Busiest hour" : "Busiest recorded hour", "No occupied time in the compared hours");
    updateInsight(quiet, quietest, requiredDays >= 2 ? "Quietest hour" : "Quietest recorded hour",
      eligible < 2 ? "More hours are needed for a comparison" : "No available time in the compared hours");
    const units = selectedDesk ? "minutes" : "desk-minutes";
    const coverage = requiredDays >= 2 ? `Compares hours with at least 15 monitored ${units} on each of two days.`
      : requiredDays === 1 ? `Compares hours with at least 15 monitored ${units} on one day. More days will help show a pattern.`
        : "Only short observations are available. The results describe the time recorded so far.";
    const message = tied ? `${coverage} The compared hours have the same occupancy rate.` : coverage;
    if (insightNote.textContent !== message) insightNote.textContent = message;
    insightNote.hidden = false;
    return busiest?.button ?? quietest?.button;
  }

  function buildTable(days, hours) {
    const hourHeading = columns.firstElementChild;
    const headings = days.map(({ date }) => {
      const heading = document.createElement("th");
      heading.scope = "col";
      heading.setAttribute("aria-label", longDate.format(dateOf(date)));
      const name = document.createElement("span");
      name.textContent = weekday.format(dateOf(date));
      const time = document.createElement("time");
      time.dateTime = date;
      time.textContent = calendar.format(dateOf(date));
      heading.append(name, time);
      return heading;
    });
    const averageHeading = document.createElement("th");
    averageHeading.className = "week-average";
    averageHeading.scope = "col";
    averageHeading.textContent = "Week avg";
    averageHeading.title = "Occupancy across the week, weighted by monitored time";
    columns.replaceChildren(hourHeading, ...headings, averageHeading);

    rows.replaceChildren(...hours.map(hour => {
      const row = document.createElement("tr");
      const heading = document.createElement("th");
      heading.scope = "row";
      heading.textContent = hour;
      row.append(heading);
      for (const { date } of [...days, { date: "average" }]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "week-cell";
        button.dataset.date = date;
        button.dataset.hour = hour;
        button.tabIndex = -1;
        button.setAttribute("aria-pressed", "false");
        const cell = row.insertCell();
        if (date === "average") {
          button.dataset.average = "true";
          cell.className = "week-average";
        }
        cell.append(button);
      }
      return row;
    }));
  }

  function render(resetSelection = false) {
    const today = daily.today > snapshot.today ? daily.today : snapshot.today;
    const days = snapshot.days.map(day => mergeDaily(day, daily));
    snapshot = { ...snapshot, days };
    const roster = deskRoster(days);
    updateDeskFilter(roster);
    const selectedDeskName = deskFilter.selectedOptions[0]?.textContent;
    const readings = days.map(day => {
      const upcoming = day.date > today;
      const recorded = day.desks?.length > 0 || observedTime(day.hours) > 0;
      const detail = day.desk_hours;
      const hasDeskHours = detail !== undefined && Object.hasOwn(detail, selectedDesk);
      const listed = hasDeskHours || (day.desks ?? []).some(desk => desk.id === selectedDesk);
      const unavailable = !!selectedDesk && !upcoming && detail === undefined
        && (listed || (!day.desks?.length && recorded));
      return { upcoming, recorded, listed, unavailable, hasBreakdown: detail !== undefined,
        hours: selectedDesk ? (hasDeskHours ? detail[selectedDesk] : []) : day.hours };
    });
    const unavailableDays = readings.filter(day => day.unavailable).length;
    const hasObservations = readings.some(day => observedTime(day.hours) > 0);
    const hasDeskBreakdown = readings.some(day => day.listed && day.hasBreakdown);
    if (!hasObservations && (!unavailableDays || !hasDeskBreakdown)) {
      const message = !selectedDesk ? "No desk observations for this week."
        : unavailableDays ? "Hourly detail is unavailable for this desk this week. Choose All desks to view weekly totals."
          : "No observations for this desk this week.";
      showStatus(message);
      return;
    }

    const dayTotals = readings.map(day => byClockHour(day.hours));
    const clockLabels = new Set(clockHours);
    days.forEach(day => day.hours.forEach(hour => clockLabels.add(hour.label.slice(0, 5))));
    dayTotals.forEach(totals => totals.forEach((_, hour) => clockLabels.add(hour)));
    const hours = visibleHours(clockLabels, dayTotals, hoursFilter.value);
    const tableKey = hours.join(",");
    const selection = resetSelection ? undefined : selected?.dataset;
    const restoreFocus = selected === document.activeElement;
    const rebuild = renderedHours !== tableKey;
    if (rebuild) {
      buildTable(days, hours);
      renderedHours = tableKey;
      selected = undefined;
    }
    status.hidden = true;
    view.hidden = false;
    hoursFilter.disabled = false;
    upcomingKey.hidden = !readings.some(day => day.upcoming);
    unavailableKey.hidden = !unavailableDays;
    deskCoverage.hidden = !unavailableDays;
    if (unavailableDays) {
      const message = `Hourly detail for this desk is unavailable on ${unavailableDays} ${unavailableDays === 1 ? "day" : "days"} this week.`;
      if (deskCoverage.textContent !== message) deskCoverage.textContent = message;
    }

    const dates = days.map(({ date }) => longDate.format(dateOf(date)));
    let preserved;
    const summaries = hours.map((hour, rowIndex) => {
      const summary = { hour, observedDays: 0, coveredDays: 0, occupied: 0, observed: 0 };
      const row = rows.rows[rowIndex];

      days.forEach((day, column) => {
        const { upcoming, unavailable, recorded, listed } = readings[column];
        const { occupied, observed } = dayTotals[column].get(hour) ?? { occupied: 0, observed: 0 };
        const button = row.cells[column + 1].firstElementChild;
        const share = observed ? formatRate(occupied, observed) : "—";
        const timezone = day.timezone && day.timezone !== snapshot.timezone ? ` (${day.timezone})` : "";
        const prefix = `${dates[column]} · ${hour}${timezone}${selectedDesk ? ` · ${selectedDeskName}` : ""}`;
        const emptyLabel = upcoming ? "Upcoming" : unavailable ? "No per-desk hourly detail for this date"
          : selectedDesk && recorded && !listed ? "Desk not listed for this date" : "No observations";
        const description = observed
          ? `${prefix} · ${share} occupied · ${duration(occupied)} occupied / ${duration(observed)} monitored`
          : `${prefix} · ${emptyLabel}`;
        updateCell(button, share, description, occupied, observed);
        button.dataset.upcoming = String(upcoming);
        button.dataset.unavailable = String(unavailable);
        summary.observed += observed;
        summary.occupied += occupied;
        if (observed) summary.observedDays += 1;
        if (observed >= minimumMonitoredSeconds) summary.coveredDays += 1;
        if (selection?.date === day.date && selection.hour === hour) preserved = button;
      });

      const { occupied, observed, observedDays } = summary;
      const average = row.lastElementChild.firstElementChild;
      const share = observed ? formatRate(occupied, observed) : "—";
      const prefix = `Week average · ${hour}${selectedDesk ? ` · ${selectedDeskName}` : ""}`;
      const description = observed
        ? `${prefix} · ${share} occupied · ${observedDays} ${observedDays === 1 ? "day" : "days"} · ${duration(occupied)} occupied / ${duration(observed)} monitored`
        : `${prefix} · No observations`;
      updateCell(average, share, description, occupied, observed);
      if (selection?.average && selection.hour === hour) preserved = average;
      return { ...summary, rate: observed ? occupied / observed : 0, button: average };
    });

    const highlight = updateInsights(summaries);
    const firstColumn = Math.max(0, readings.findIndex(day => day.listed && day.hasBreakdown));
    const firstCell = rows.rows[0].cells[firstColumn + 1].firstElementChild;
    const active = preserved ?? highlight ?? summaries.find(summary => summary.observed)?.button ?? firstCell;
    select(active);
    if (rebuild && restoreFocus) active.focus({ preventScroll: true });
    if (rebuild || resetSelection) {
      reveal(active, true);
    }
  }

  async function refresh() {
    if (!nearView || !start || pending || snapshot) return;
    const request = new AbortController();
    const requestedStart = start;
    const keepView = !view.hidden;
    pending = request;
    showStatus("Loading weekly data…", keepView);
    try {
      const data = await loadWeek(requestedStart, request.signal);
      if (request.signal.aborted) return;
      snapshot = data;
      render();
    } catch {
      if (!request.signal.aborted) {
        snapshot = undefined;
        showStatus("Couldn’t load the weekly comparison. Retrying automatically…", keepView);
      }
    } finally {
      if (pending === request) pending = undefined;
    }
  }

  function openWeek(value) {
    if (start !== value) {
      pending?.abort();
      pending = undefined;
      snapshot = undefined;
      selected = undefined;
      renderedHours = "";
      start = value;
      deskFilter.disabled = true;
      showStatus("Loading weekly data…");
    }
    updateControls();
    refresh();
  }

  previous.addEventListener("click", () => openWeek(addDays(start, -7)));
  next.addEventListener("click", () => openWeek(addDays(start, 7)));
  deskFilter.addEventListener("change", () => {
    selectedDesk = deskFilter.value;
    if (snapshot) render(true);
  });
  hoursFilter.addEventListener("change", () => {
    if (snapshot) render();
  });
  for (const card of [busy, quiet]) {
    card.button.addEventListener("click", () => {
      if (!card.target) return;
      select(card.target);
      card.target.focus({ preventScroll: true });
      reveal(card.target, true);
    });
  }
  rows.addEventListener("click", event => {
    const button = event.target.closest(".week-cell");
    if (button) select(button);
  });
  rows.addEventListener("keydown", event => {
    const button = event.target.closest(".week-cell");
    if (!button) return;
    const cell = button.parentElement;
    const column = cell.cellIndex;
    const row = cell.parentElement.sectionRowIndex;
    const offsets = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] };
    if (!Object.hasOwn(offsets, event.key)) return;
    event.preventDefault();
    const [vertical, horizontal] = offsets[event.key];
    const destination = rows.rows[row + vertical]?.cells[column + horizontal]?.firstElementChild;
    if (!destination) return;
    select(destination);
    destination.focus({ preventScroll: true });
    reveal(destination);
  });

  panel.hidden = false;
  const observer = new IntersectionObserver(entries => {
    nearView = entries.some(entry => entry.isIntersecting);
    refresh();
  }, { rootMargin: "260px" });
  observer.observe(panel);

  return {
    update(report) {
      const prior = daily;
      daily = report;
      if (prior?.today && prior.today !== report.today && start <= report.today && addDays(start, 6) >= prior.today) {
        // The previous day can have new archive totals since the last live report.
        pending?.abort();
        pending = undefined;
        snapshot = undefined;
      }
      if (prior?.date !== report.date) openWeek(monday(report.date));
      else updateControls();
      if (snapshot) render();
      else refresh();
    },
  };
}
