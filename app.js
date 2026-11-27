"use strict";

const reportDate = document.getElementById("reportDate");
const previousDay = document.getElementById("previousDay");
const nextDay = document.getElementById("nextDay");
const exportCsv = document.getElementById("exportCsv");
const dateDescription = document.getElementById("dateDescription");
const sourceLabel = document.getElementById("sourceLabel");
const lastReading = document.getElementById("lastReading");
const demoBadge = document.getElementById("demoBadge");
const simulatorButton = document.getElementById("simulatorButton");
const simulatorNotice = document.getElementById("simulatorNotice");
const notice = document.getElementById("notice");
const availableCount = document.getElementById("availableCount");
const totalCount = document.getElementById("totalCount");
const occupiedCount = document.getElementById("occupiedCount");
const unknownCount = document.getElementById("unknownCount");
const liveDesks = document.getElementById("liveDesks");
const liveEmpty = document.getElementById("liveEmpty");
const occupiedTime = document.getElementById("occupiedTime");
const monitoredTime = document.getElementById("monitoredTime");
const occupancyRate = document.getElementById("occupancyRate");
const chart = document.getElementById("chart");
const chartEmpty = document.getElementById("chartEmpty");
const chartColumns = document.getElementById("chartColumns");
const chartFooter = document.getElementById("chartFooter");
const chartReadout = document.getElementById("chartReadout");
const deskList = document.getElementById("deskList");
const deskEmpty = document.getElementById("deskEmpty");

const hiddenChartText = "Select an hour for details";
const weekdayFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeZone: "UTC" });
const percentFormatter = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const deskStatuses = { occupied: "Occupied", vacant: "Available", unknown: "Unknown" };
const refreshMilliseconds = 3000;
const browserDemo = document.documentElement.dataset.source === "demo"
  ? (await import("./demo.js")).createDemo()
  : null;

let request;
let report;
let liveReport;
let simulatorPending = false;
let followsToday = true;
let requestedDate = "";
let selectedHour = null;

function duration(seconds) {
  if (seconds > 0 && seconds < 1) return "<1s";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

function rate(occupied, observed) {
  return Math.max(0, Math.min(1, occupied / observed));
}

function showNotice(element, message) {
  if (element.textContent !== message) element.textContent = message;
  element.hidden = !message;
}

function setSource(state, label) {
  sourceLabel.dataset.state = state;
  if (sourceLabel.textContent !== label) sourceLabel.textContent = label;
}

function clearReport(message) {
  occupiedTime.textContent = "—";
  monitoredTime.textContent = "—";
  occupancyRate.textContent = "—";
  chart.hidden = true;
  chartFooter.hidden = true;
  chartEmpty.hidden = false;
  chartEmpty.textContent = message;
  deskList.replaceChildren();
  deskEmpty.hidden = false;
  deskEmpty.textContent = message;
  exportCsv.removeAttribute("href");
  exportCsv.setAttribute("aria-disabled", "true");
}

function createElement(tag, className, content) {
  const element = document.createElement(tag);
  element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}

function renderLive(data, connected) {
  if (!data) {
    setSource("offline", "Dashboard disconnected");
    liveEmpty.textContent = "Live status unavailable.";
    return;
  }

  const demo = data.mode === "demo";
  demoBadge.hidden = !demo;
  simulatorButton.hidden = !demo;
  simulatorButton.disabled = simulatorPending || !connected;
  simulatorButton.dataset.paused = String(data.demo_paused);
  simulatorButton.textContent = data.demo_paused ? "Resume simulation" : "Pause simulation";
  const source = demo ? "Simulator" : "Camera";
  if (!connected) {
    setSource("offline", "Dashboard disconnected");
  } else if (data.demo_paused) {
    setSource("paused", "Simulation paused");
  } else {
    setSource(data.source_status, `${source} ${data.source_status}`);
  }

  lastReading.hidden = !data.last_reading_at;
  if (data.last_reading_at) {
    const time = createElement("time", "", data.last_reading_at.slice(11, 19));
    time.dateTime = data.last_reading_at;
    time.title = data.timezone;
    lastReading.replaceChildren("Last reading ", time);
  }

  const counts = { occupied: 0, vacant: 0, unknown: 0 };
  const online = connected && data.source_status === "online";
  const cards = data.desks.map(desk => {
    const state = online && Object.hasOwn(deskStatuses, desk.status) ? desk.status : "unknown";
    counts[state] += 1;
    const card = createElement("li", "live-desk");
    const icon = createElement("span", "desk-icon");
    icon.setAttribute("aria-hidden", "true");
    const status = createElement("span", "desk-state", deskStatuses[state]);
    status.dataset.state = state;
    card.append(icon, createElement("strong", "live-desk-name", desk.label), status);
    return card;
  });
  liveDesks.replaceChildren(...cards);
  liveEmpty.hidden = cards.length > 0;
  liveEmpty.textContent = "No desks configured.";
  availableCount.textContent = counts.vacant;
  totalCount.textContent = ` of ${cards.length}`;
  occupiedCount.textContent = counts.occupied;
  unknownCount.textContent = counts.unknown;
}

function describeHour(hour) {
  if (!hour.observed_seconds) return `${hour.label} · No data`;
  const percentage = percentFormatter.format(rate(hour.occupied_seconds, hour.observed_seconds));
  return `${hour.label} · ${percentage} · ${duration(hour.occupied_seconds)} occupied / ${duration(hour.observed_seconds)} monitored`;
}

function selectHour(index, focus = false) {
  const buttons = Array.from(chartColumns.children);
  const selected = buttons[index];
  if (!selected) return;

  selectedHour = index;
  buttons.forEach((button, position) => {
    button.setAttribute("aria-pressed", String(position === index));
    button.tabIndex = position === index ? 0 : -1;
  });
  if (chartReadout.textContent !== selected.title) chartReadout.textContent = selected.title;
  if (focus) selected.focus();
}

function renderChart(hours, sameDate) {
  const hasData = hours.some(hour => hour.observed_seconds > 0);
  chart.hidden = !hasData;
  chartEmpty.hidden = hasData;
  chartFooter.hidden = !hasData;
  if (!hasData) {
    chartEmpty.textContent = "No hourly observations for this date.";
    chartColumns.replaceChildren();
    selectedHour = null;
    return;
  }

  if (!sameDate || chartColumns.childElementCount !== hours.length) {
    chartColumns.replaceChildren();
    selectedHour = null;
    chartReadout.textContent = hiddenChartText;
  }
  chartColumns.style.setProperty("--hour-count", hours.length);

  hours.forEach((hour, index) => {
    let button = chartColumns.children[index];
    if (!button) {
      button = createElement("button", "hour");
      button.type = "button";
      button.tabIndex = index === 0 ? 0 : -1;
      button.setAttribute("aria-pressed", "false");
      const label = createElement("span", "hour-label", hour.label.slice(0, 5));
      if (index % 4 !== 0) label.classList.add("compact-label");
      if (index % 8 !== 0) label.classList.add("extra-label");
      label.setAttribute("aria-hidden", "true");
      const bar = createElement("span", "bar");
      bar.setAttribute("aria-hidden", "true");
      button.append(bar, label);
      button.addEventListener("click", () => selectHour(index));
      chartColumns.append(button);
    }

    const hasObservations = hour.observed_seconds > 0;
    const height = hasObservations ? rate(hour.occupied_seconds, hour.observed_seconds) * 100 : 0;
    button.firstElementChild.classList.toggle("no-data", !hasObservations);
    button.firstElementChild.style.setProperty("--bar-height", `${height}%`);
    button.title = describeHour(hour);
    button.setAttribute("aria-label", button.title);
  });

  if (selectedHour !== null) selectHour(selectedHour);
}

function renderDesks(data) {
  const hasDesks = data.desks.length > 0;
  deskEmpty.hidden = hasDesks;
  deskEmpty.textContent = "No desks configured.";

  const rows = data.desks.map(desk => {
    const row = createElement("li", "desk");
    const tracked = desk.observed_seconds > 0;
    const timeLabel = tracked ? `${duration(desk.occupied_seconds)} occupied` : "No data";
    row.append(createElement("span", "desk-name", desk.label), createElement("span", "desk-time", timeLabel));
    if (tracked) row.append(createElement("span", "desk-observed", `${duration(desk.observed_seconds)} monitored`));
    return row;
  });
  deskList.replaceChildren(...rows);
}

function render(data) {
  const sameDate = report?.date === data.date;
  report = data;
  liveReport = data;
  requestedDate = data.date;
  renderLive(data, true);
  dateDescription.textContent = `${weekdayFormatter.format(new Date(`${data.date}T12:00:00Z`))} · ${data.timezone}`;
  reportDate.max = data.today;
  reportDate.value = data.date;
  reportDate.disabled = false;
  previousDay.disabled = false;
  nextDay.disabled = data.date >= data.today;
  if (browserDemo) {
    exportCsv.download = `desk-occupancy-${data.date}.csv`;
    exportCsv.href = `data:text/csv;charset=utf-8,${encodeURIComponent(browserDemo.toCsv(data))}`;
  } else {
    exportCsv.href = `/api/day.csv?date=${encodeURIComponent(data.date)}`;
  }
  exportCsv.removeAttribute("aria-disabled");

  const totals = data.desks.reduce((result, desk) => {
    result.occupied += desk.occupied_seconds;
    result.observed += desk.observed_seconds;
    return result;
  }, { occupied: 0, observed: 0 });

  occupiedTime.textContent = totals.observed ? duration(totals.occupied) : "—";
  monitoredTime.textContent = totals.observed ? duration(totals.observed) : "—";
  occupancyRate.textContent = totals.observed ? percentFormatter.format(rate(totals.occupied, totals.observed)) : "—";
  renderChart(data.hours, sameDate);
  renderDesks(data);
}

async function loadDay(date, refresh = false) {
  request?.abort();
  const controller = new AbortController();
  request = controller;
  const suffix = date ? `?date=${encodeURIComponent(date)}` : "";

  if (!refresh && date !== report?.date) {
    report = undefined;
    dateDescription.textContent = "Seat time across monitored desks";
    clearReport("Loading report…");
    showNotice(notice, "");
  }

  try {
    let data;
    if (browserDemo) {
      data = browserDemo.dailyReport(date);
    } else {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      const response = await fetch(`/api/day${suffix}`, { signal, cache: "no-store" });
      if (!response.ok) throw new Error(`Report request failed with ${response.status}`);
      data = await response.json();
    }
    if (controller.signal.aborted) return;
    render(data);
    showNotice(notice, "");
  } catch {
    if (controller.signal.aborted) return;
    renderLive(liveReport, false);
    if (!report) clearReport("Report unavailable.");
    showNotice(notice, report ? "Live updates interrupted. Daily totals are from the last report." : "Couldn’t load the report. Reconnecting automatically…");
  } finally {
    if (request === controller) request = undefined;
  }
}

async function toggleSimulation() {
  if (simulatorPending || !liveReport) return;
  simulatorPending = true;
  simulatorButton.disabled = true;
  showNotice(simulatorNotice, "");

  try {
    const paused = !liveReport.demo_paused;
    if (browserDemo) {
      browserDemo.setPaused(paused);
    } else {
      const response = await fetch("/api/demo", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`Simulator request failed with ${response.status}`);
    }
  } catch {
    showNotice(simulatorNotice, "Couldn’t change the simulation. Check its status and try again.");
  } finally {
    simulatorPending = false;
    await loadDay(followsToday ? "" : requestedDate, true);
  }
}

function changeDay(value) {
  if (!value) {
    reportDate.value = requestedDate;
    return;
  }

  requestedDate = value > reportDate.max ? reportDate.max : value;
  reportDate.value = requestedDate;
  followsToday = requestedDate === reportDate.max;
  nextDay.disabled = followsToday;
  loadDay(followsToday ? "" : requestedDate);
}

function stepDay(days) {
  const day = new Date(`${requestedDate}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  changeDay(day.toISOString().slice(0, 10));
}

previousDay.addEventListener("click", () => stepDay(-1));
nextDay.addEventListener("click", () => stepDay(1));
reportDate.addEventListener("change", () => changeDay(reportDate.value));
simulatorButton.addEventListener("click", toggleSimulation);
chartColumns.addEventListener("keydown", event => {
  const buttons = Array.from(chartColumns.children);
  const current = buttons.indexOf(event.target);
  if (current < 0) return;

  const destinations = {
    ArrowLeft: Math.max(0, current - 1),
    ArrowRight: Math.min(buttons.length - 1, current + 1),
    Home: 0,
    End: buttons.length - 1,
  };
  if (!Object.hasOwn(destinations, event.key)) return;
  event.preventDefault();
  selectHour(destinations[event.key], true);
});

loadDay("");
setInterval(() => {
  if (!request && !simulatorPending) {
    loadDay(followsToday ? "" : requestedDate, true);
  }
}, refreshMilliseconds);
