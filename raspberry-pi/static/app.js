import { createReportSource } from "./report-source.js";
import { enhanceReportDate } from "./calendar.js";

const reportDate = document.getElementById("reportDate");
const syncCalendar = enhanceReportDate(reportDate);
const previousDay = document.getElementById("previousDay");
const nextDay = document.getElementById("nextDay");
const exportExcel = document.getElementById("exportExcel");
const exportCsv = document.getElementById("exportCsv");
const exportNotice = document.getElementById("exportNotice");
const dateDescription = document.getElementById("dateDescription");
const notice = document.getElementById("notice");

const sourceLabel = document.getElementById("sourceLabel");
const lastReading = document.getElementById("lastReading");
const simulatorButton = document.getElementById("simulatorButton");
const simulatorNotice = document.getElementById("simulatorNotice");
const availableCount = document.getElementById("availableCount");
const totalCount = document.getElementById("totalCount");
const occupiedCount = document.getElementById("occupiedCount");
const unknownCount = document.getElementById("unknownCount");
const liveDesks = document.getElementById("liveDesks");
const liveEmpty = document.getElementById("liveEmpty");

const cameraPanel = document.getElementById("cameraPanel");
const cameraToggle = document.getElementById("cameraToggle");
const cameraPreview = document.getElementById("cameraPreview");
const cameraAccessForm = document.getElementById("cameraAccessForm");
const cameraAccessInput = document.getElementById("cameraAccessKey");
const cameraAccessNotice = document.getElementById("cameraAccessNotice");
const cameraFeed = document.getElementById("cameraFeed");
const cameraImage = document.getElementById("cameraImage");
const cameraStatus = document.getElementById("cameraStatus");

const occupiedTime = document.getElementById("occupiedTime");
const monitoredTime = document.getElementById("monitoredTime");
const occupancyRate = document.getElementById("occupancyRate");
const chart = document.getElementById("chart");
const chartDescription = document.getElementById("chartDescription");
const chartEmpty = document.getElementById("chartEmpty");
const chartModeControl = document.getElementById("chartMode");
const chartPeak = document.getElementById("chartPeak");
const chartAxis = document.getElementById("chartAxis");
const chartScroll = document.getElementById("chartScroll");
const chartColumns = document.getElementById("chartColumns");
const chartFooter = document.getElementById("chartFooter");
const chartAvailableKey = document.getElementById("chartAvailableKey");
const chartReadout = document.getElementById("chartReadout");
const chartHourDetails = document.getElementById("chartHourDetails");
const hourOccupied = document.getElementById("hourOccupied");
const hourAvailable = document.getElementById("hourAvailable");
const hourMonitored = document.getElementById("hourMonitored");
const hourRate = document.getElementById("hourRate");
const deskTable = document.getElementById("deskTable");
const deskRows = document.getElementById("deskRows");
const deskEmpty = document.getElementById("deskEmpty");

const weekdayFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeZone: "UTC" });
const percentFormatter = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const minuteFormatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const deskStatuses = { occupied: "Occupied", vacant: "Available", unknown: "Unknown" };
const cameraStatuses = {
  starting: "Waiting for camera…",
  calibrating: "Set desk zones in the camera preview",
  online: "Camera connected",
  offline: "Camera offline",
};
const demoStatuses = { starting: "Starting simulation…", online: "Simulated readings", offline: "Simulation reconnecting…" };
const sourceMode = document.documentElement.dataset.source;
const hosted = sourceMode === "hosted";
const refreshMilliseconds = hosted ? 15000 : 3000;
const cameraFrameMilliseconds = 250;
const cameraRetryMilliseconds = 1000;
const cameraTimeoutMilliseconds = 4000;
const cameraKeyFormat = /^[A-Za-z0-9_-]{8,128}$/;
const cameraKeyHelp = "Use 8–128 letters, numbers, hyphens, or underscores.";
const cameraKeyStorage = "desk-occupancy-camera-key";
const cameraRetryMessage = "Too many camera requests. Retrying later…";
const source = await createReportSource(sourceMode === "demo");

let request;
let report;
let liveReport;
let exportingExcel = false;
let simulatorPending = false;
let followsToday = true;
let requestedDate = "";
let selectedHour = null;
let peakHour = null;
let chartMode = chartModeControl.querySelector(":checked")?.value ?? "time";
let weekComparison;
let cameraRequest;
let cameraTimer;
let cameraImageUrl;
let cameraFrameTag;
let cameraAccessKey = "";
let cameraRetryAt = 0;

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
  chartModeControl.disabled = true;
  chartPeak.hidden = true;
  chartEmpty.hidden = false;
  chartEmpty.textContent = message;
  deskTable.hidden = true;
  deskRows.replaceChildren();
  deskEmpty.hidden = false;
  deskEmpty.textContent = message;
  exportExcel.disabled = true;
  exportCsv.removeAttribute("href");
  exportCsv.setAttribute("aria-disabled", "true");
  showNotice(exportNotice, "");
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
  simulatorButton.hidden = !demo;
  simulatorButton.disabled = simulatorPending || !connected;
  simulatorButton.dataset.paused = String(data.demo_paused);
  simulatorButton.textContent = data.demo_paused ? "Resume simulation" : "Pause simulation";
  if (!connected) {
    setSource("offline", "Dashboard disconnected");
  } else if (data.demo_paused) {
    setSource("paused", "Simulation paused");
  } else {
    const sourceStatus = demo ? demoStatuses : cameraStatuses;
    setSource(data.source_status, sourceStatus[data.source_status]);
  }

  lastReading.hidden = !data.last_reading_at;
  if (data.last_reading_at) {
    const time = createElement("time", "", data.last_reading_at.slice(11, 19));
    time.dateTime = data.last_reading_at;
    time.title = data.timezone;
    lastReading.replaceChildren("Updated ", time);
  }

  const counts = { occupied: 0, vacant: 0, unknown: 0 };
  const online = connected && data.source_status === "online";
  const cards = (data.live_desks ?? data.desks).map(desk => {
    const state = online && Object.hasOwn(deskStatuses, desk.status) ? desk.status : "unknown";
    counts[state] += 1;
    const card = createElement("li", "live-desk");
    const status = createElement("span", "desk-state", deskStatuses[state]);
    status.dataset.state = state;
    card.append(createElement("strong", "live-desk-name", desk.label), status);
    return card;
  });
  liveDesks.replaceChildren(...cards);
  liveEmpty.hidden = cards.length > 0;
  liveEmpty.textContent = "No desks configured.";
  availableCount.textContent = counts.vacant;
  totalCount.textContent = `of ${cards.length} ${cards.length === 1 ? "desk" : "desks"}`;
  occupiedCount.textContent = counts.occupied;
  unknownCount.textContent = counts.unknown;
}

function cameraPreviewIsVisible() {
  return !cameraPanel.hidden && !cameraPreview.hidden && !cameraFeed.hidden && !document.hidden;
}

function rememberCameraKey(key) {
  cameraAccessKey = key;
  try {
    if (key) sessionStorage.setItem(cameraKeyStorage, key);
    else sessionStorage.removeItem(cameraKeyStorage);
  } catch {
    // The current view can still use the key when session storage is unavailable.
  }
}

function acceptCameraLink() {
  const fragment = new URLSearchParams(location.hash.slice(1));
  if (!fragment.has("camera")) return;

  const key = fragment.get("camera");
  fragment.delete("camera");
  const remaining = fragment.toString();
  history.replaceState(history.state, "", location.pathname + location.search + (remaining ? "#" + remaining : ""));
  stopCameraPreview();
  if (cameraKeyFormat.test(key)) {
    rememberCameraKey(key);
    showNotice(cameraAccessNotice, "");
  } else {
    rememberCameraKey("");
    showNotice(cameraAccessNotice, `This camera link is invalid. ${cameraKeyHelp}`);
  }
  setCameraExpanded(true);
}

function setCameraStatus(state, message) {
  cameraStatus.dataset.state = state;
  if (cameraStatus.textContent !== message) cameraStatus.textContent = message;
}

function clearCameraImage() {
  cameraFrameTag = undefined;
  if (!cameraImageUrl) return;
  cameraImage.hidden = true;
  cameraImage.removeAttribute("src");
  URL.revokeObjectURL(cameraImageUrl);
  cameraImageUrl = undefined;
}

function stopCameraPreview() {
  clearTimeout(cameraTimer);
  cameraTimer = undefined;
  cameraRequest?.abort();
  cameraRequest = undefined;
  clearCameraImage();
}

function scheduleCameraFrame(delay) {
  cameraTimer = setTimeout(() => {
    cameraTimer = undefined;
    loadCameraFrame();
  }, Math.min(delay, 2_147_483_647));
}

function cameraRetryDelay(header) {
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.max(cameraRetryMilliseconds, delay) : 60_000;
}

async function loadCameraFrame() {
  const retryDelay = cameraRetryAt - Date.now();
  if (retryDelay > 0) {
    setCameraStatus("rate-limited", cameraRetryMessage);
    scheduleCameraFrame(retryDelay);
    return;
  }

  const controller = new AbortController();
  cameraRequest = controller;
  const started = performance.now();
  const headers = hosted ? { Authorization: "Bearer " + cameraAccessKey } : { "X-Desk-Preview": "1" };
  if (cameraFrameTag) headers["If-None-Match"] = cameraFrameTag;
  let live = false;
  let nextUrl;
  try {
    const response = await fetch(hosted ? "/api/camera" : "/api/camera.jpg", {
      headers,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(cameraTimeoutMilliseconds)]),
      cache: "no-store",
      mode: "same-origin",
      redirect: "error",
    });
    if (controller.signal.aborted) return;
    if (response.headers.get("X-Desk-Login-Required") === "1") {
      window.location.replace("/");
      return;
    }
    if (response.status === 304 && cameraFrameTag) {
      live = true;
      return;
    }
    if (hosted && response.status === 401) {
      rememberCameraKey("");
      showNotice(cameraAccessNotice, "Camera access key rejected. Check the key and letter case.");
      syncCameraPreview();
      cameraAccessInput.focus();
      return;
    }
    if (hosted && response.status === 429) {
      cameraRetryAt = Date.now() + cameraRetryDelay(response.headers.get("Retry-After"));
      clearCameraImage();
      setCameraStatus("rate-limited", cameraRetryMessage);
      return;
    }
    if (response.status === 503) {
      clearCameraImage();
      setCameraStatus("waiting", hosted ? "Waiting for the Pi to send a frame…" : "Waiting for a camera frame…");
      return;
    }
    if (!response.ok) throw new Error(`Camera request failed with ${response.status}`);
    const frame = await response.blob();
    if (controller.signal.aborted) return;
    if (frame.type !== "image/jpeg" || !frame.size) throw new Error("Missing camera frame");

    nextUrl = URL.createObjectURL(frame);
    const nextFrame = new Image();
    nextFrame.src = nextUrl;
    await nextFrame.decode();
    if (controller.signal.aborted) return;

    if (cameraImageUrl) URL.revokeObjectURL(cameraImageUrl);
    cameraImageUrl = nextUrl;
    cameraFrameTag = hosted ? response.headers.get("ETag") : undefined;
    nextUrl = undefined;
    cameraImage.src = cameraImageUrl;
    cameraImage.hidden = false;
    setCameraStatus("live", "Live camera");
    live = true;
  } catch {
    if (!controller.signal.aborted) {
      clearCameraImage();
      setCameraStatus("unavailable", "Camera preview unavailable. Retrying…");
    }
  } finally {
    if (nextUrl) URL.revokeObjectURL(nextUrl);
    if (cameraRequest === controller) {
      cameraRequest = undefined;
      if (cameraPreviewIsVisible()) {
        const delay = hosted && live ? cameraFrameMilliseconds - (performance.now() - started) : cameraRetryMilliseconds;
        scheduleCameraFrame(Math.max(0, delay, cameraRetryAt - Date.now()));
      }
    }
  }
}

function syncCameraPreview() {
  const requiresKey = hosted && !cameraAccessKey;
  cameraAccessForm.hidden = !requiresKey;
  cameraFeed.hidden = requiresKey;
  if (!cameraPreviewIsVisible()) {
    stopCameraPreview();
  } else if (!cameraRequest && cameraTimer === undefined) {
    setCameraStatus("waiting", "Waiting for a camera frame…");
    loadCameraFrame();
  }
}

function setCameraExpanded(expanded) {
  cameraPreview.hidden = !expanded;
  cameraToggle.setAttribute("aria-expanded", String(expanded));
  cameraToggle.textContent = expanded ? "Hide camera" : "Show camera";
  if (!expanded) cameraAccessInput.value = "";
  syncCameraPreview();
}

function describeHour(hour) {
  if (!hour.observed_seconds) return `${hour.label} · No observations`;
  const { occupied_seconds: occupied, observed_seconds: observed } = hour;
  const percentage = percentFormatter.format(rate(occupied, observed));
  return `${hour.label} · ${duration(occupied)} occupied, ${duration(observed - occupied)} available, ${duration(observed)} monitored · ${percentage} occupied`;
}

function setChartText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function selectHour(index, { focus = false, reveal = false } = {}) {
  const buttons = Array.from(chartColumns.children);
  const selected = buttons[index];
  const hour = report?.hours[index];
  if (!selected || !hour) return;

  selectedHour = index;
  buttons.forEach((button, position) => {
    button.setAttribute("aria-pressed", String(position === index));
    button.tabIndex = position === index ? 0 : -1;
  });
  const { occupied_seconds: occupied, observed_seconds: observed } = hour;
  setChartText(chartReadout, observed ? `Hour starting ${hour.label}` : `${hour.label} · No observations`);
  chartHourDetails.hidden = !observed;
  if (observed) {
    setChartText(hourOccupied, duration(occupied));
    setChartText(hourAvailable, duration(observed - occupied));
    setChartText(hourMonitored, duration(observed));
    setChartText(hourRate, percentFormatter.format(rate(occupied, observed)));
  }
  if (focus) selected.focus({ preventScroll: true });
  if (reveal || focus) {
    const viewport = chartScroll.getBoundingClientRect();
    const bar = selected.getBoundingClientRect();
    if (bar.left < viewport.left || bar.right > viewport.right) {
      chartScroll.scrollLeft += (bar.left + bar.right - viewport.left - viewport.right) / 2;
    }
  }
}

function createHourButton(labelText, index) {
  const button = createElement("button", "hour");
  button.type = "button";
  button.tabIndex = index === 0 ? 0 : -1;
  button.setAttribute("aria-pressed", "false");
  button.addEventListener("click", () => selectHour(index));

  const bar = createElement("span", "bar-track");
  bar.setAttribute("aria-hidden", "true");
  bar.append(createElement("span", "bar-occupied"), createElement("span", "bar-available"));
  const label = createElement("span", "hour-label", labelText.slice(0, 5));
  label.classList.toggle("compact-label", index % 4 !== 0);
  label.classList.toggle("extra-label", index % 8 !== 0);
  label.setAttribute("aria-hidden", "true");
  button.append(bar, label);
  return button;
}

function axisMinuteStep(hours) {
  const goal = Math.max(1, ...hours.map(hour => hour.observed_seconds / 240));
  const magnitude = 10 ** Math.floor(Math.log10(goal));
  return [1, 2, 2.5, 5, 10].find(step => step * magnitude >= goal) * magnitude;
}

function renderChart(hours, sameDate) {
  let mostMonitored = null;
  peakHour = null;
  hours.forEach((hour, index) => {
    if (hour.observed_seconds > (hours[mostMonitored]?.observed_seconds ?? 0)) mostMonitored = index;
    if (hour.occupied_seconds > (hours[peakHour]?.occupied_seconds ?? 0)) peakHour = index;
  });
  const hasData = mostMonitored !== null;
  chart.hidden = !hasData;
  chartEmpty.hidden = hasData;
  chartFooter.hidden = !hasData;
  chartModeControl.disabled = !hasData;
  chartPeak.hidden = peakHour === null;
  if (!hasData) {
    chartEmpty.textContent = "No hourly observations for this date.";
    chartColumns.replaceChildren();
    selectedHour = null;
    return;
  }

  const unselected = !sameDate || chartColumns.childElementCount !== hours.length;
  if (unselected) {
    chartColumns.replaceChildren(...hours.map((hour, index) => createHourButton(hour.label, index)));
    selectedHour = null;
  }
  chart.style.setProperty("--hour-count", hours.length);

  const timeMode = chartMode === "time";
  const ticks = timeMode ? axisMinuteStep(hours) : 25;
  setChartText(chartDescription, timeMode
    ? "Occupied and available time in desk-minutes, summed across desks."
    : "Percentage of monitored desk time that was occupied.");
  chartAvailableKey.hidden = !timeMode;
  Array.from(chartAxis.children).forEach((tick, index) => {
    const value = (4 - index) * ticks;
    setChartText(tick, timeMode ? minuteFormatter.format(value) : `${value}%`);
  });
  if (peakHour !== null) {
    const peak = hours[peakHour];
    setChartText(chartPeak, `Busiest · ${peak.label}`);
    chartPeak.title = `Most occupied desk time · ${duration(peak.occupied_seconds)}`;
  }

  hours.forEach((hour, index) => {
    const button = chartColumns.children[index];
    const { occupied_seconds: occupied, observed_seconds: observed } = hour;
    const scale = timeMode ? 4 * ticks * 60 : observed;
    const occupiedHeight = scale ? rate(occupied, scale) * 100 : 0;
    const availableHeight = timeMode ? rate(observed - occupied, scale) * 100 : 0;
    button.style.setProperty("--occupied-height", `${occupiedHeight}%`);
    button.style.setProperty("--available-height", `${availableHeight}%`);
    button.dataset.value = !observed ? "empty" : !timeMode && !occupied ? "zero" : "observed";
    button.dataset.peak = String(index === peakHour);
    const description = describeHour(hour);
    if (button.title !== description) {
      button.title = description;
      button.setAttribute("aria-label", description);
    }
  });

  selectHour(selectedHour ?? peakHour ?? mostMonitored, { reveal: unselected });
}

function renderDesks(data) {
  const hasDesks = data.desks.length > 0;
  deskTable.hidden = !hasDesks;
  deskEmpty.hidden = hasDesks;
  deskEmpty.textContent = "No desk records for this date.";

  const rows = data.desks.map(desk => {
    const row = document.createElement("tr");
    const tracked = desk.observed_seconds > 0;
    const name = createElement("th", "desk-name", desk.label);
    name.scope = "row";
    const occupied = tracked ? duration(desk.occupied_seconds) : "No data";
    const monitored = tracked ? duration(desk.observed_seconds) : "—";
    row.append(name, createElement("td", "desk-time", occupied), createElement("td", "desk-time", monitored));
    return row;
  });
  deskRows.replaceChildren(...rows);
}

function render(data) {
  const sameDate = report?.date === data.date;
  report = data;
  liveReport = data;
  requestedDate = data.date;
  renderLive(data, true);
  if (!hosted) cameraPanel.hidden = sourceMode === "demo" || data.mode !== "camera";
  dateDescription.textContent = `${weekdayFormatter.format(new Date(`${data.date}T12:00:00Z`))} · ${data.timezone}`;
  reportDate.max = data.today;
  reportDate.value = data.date;
  reportDate.disabled = false;
  syncCalendar();
  previousDay.disabled = false;
  nextDay.disabled = data.date >= data.today;
  exportExcel.disabled = exportingExcel;
  if (!sameDate) showNotice(exportNotice, "");
  const csv = source.csvLink(data);
  exportCsv.href = csv.href;
  if (csv.filename) exportCsv.download = csv.filename;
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
  weekComparison?.update(data);
}

async function downloadExcel() {
  const data = report;
  if (!data || exportingExcel) return;
  exportingExcel = true;
  exportExcel.disabled = true;
  showNotice(exportNotice, "");

  try {
    const { createExcelReport } = await import("./excel-report.js");
    const workbook = new Blob([createExcelReport(data)], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const url = URL.createObjectURL(workbook);
    const link = document.createElement("a");
    link.href = url;
    link.download = `desk-occupancy-${data.date}.xlsx`;
    document.body.append(link);
    try {
      link.click();
    } finally {
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  } catch {
    if (report?.date === data.date) {
      showNotice(exportNotice, "Couldn’t download Excel. Try again or download the raw CSV.");
    }
  } finally {
    exportingExcel = false;
    exportExcel.disabled = !report;
  }
}

async function loadDay(date, refresh = false) {
  request?.abort();
  const controller = new AbortController();
  request = controller;

  if (!refresh && date !== report?.date) {
    report = undefined;
    dateDescription.textContent = "";
    clearReport("Loading report…");
    showNotice(notice, "");
  }

  try {
    const data = await source.loadDay(date, controller.signal);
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
    await source.setPaused(!liveReport.demo_paused);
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
  syncCalendar();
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
exportExcel.addEventListener("click", downloadExcel);
simulatorButton.addEventListener("click", toggleSimulation);
cameraToggle.addEventListener("click", () => {
  const opening = cameraPreview.hidden;
  setCameraExpanded(opening);
  if (opening && !cameraAccessForm.hidden) cameraAccessInput.focus();
});
if (hosted) {
  const logout = document.getElementById("dashboardLogout");
  logout.hidden = false;
  logout.addEventListener("submit", () => rememberCameraKey(""));
  cameraPanel.hidden = false;
  try {
    const savedKey = sessionStorage.getItem(cameraKeyStorage);
    if (cameraKeyFormat.test(savedKey)) cameraAccessKey = savedKey;
  } catch {
    // A private link or a manually entered key can still unlock this view.
  }
  cameraAccessForm.addEventListener("submit", event => {
    event.preventDefault();
    const key = cameraAccessInput.value;
    if (!cameraKeyFormat.test(key)) {
      showNotice(cameraAccessNotice, cameraKeyHelp);
      cameraAccessInput.focus();
      return;
    }
    cameraAccessInput.value = "";
    rememberCameraKey(key);
    showNotice(cameraAccessNotice, "");
    syncCameraPreview();
  });
  acceptCameraLink();
  window.addEventListener("hashchange", acceptCameraLink);
}
document.addEventListener("visibilitychange", syncCameraPreview);
window.addEventListener("pagehide", stopCameraPreview);
window.addEventListener("pageshow", syncCameraPreview);
chartModeControl.addEventListener("change", event => {
  chartMode = event.target.value;
  if (report) renderChart(report.hours, true);
});
chartPeak.addEventListener("click", () => selectHour(peakHour, { focus: true }));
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
  selectHour(destinations[event.key], { focus: true });
});

if (hosted && document.getElementById("weekPanel")) {
  import("./week.js").then(({ createWeekComparison }) => {
    weekComparison = createWeekComparison({
      loadWeek: source.loadWeek,
      duration,
      formatRate: (occupied, monitored) => percentFormatter.format(rate(occupied, monitored)),
    });
    if (report) weekComparison.update(report);
  }).catch(() => {
    document.getElementById("weekPanel").hidden = false;
    document.getElementById("weekStatus").textContent = "Couldn’t load the weekly comparison. Reload the dashboard to try again.";
  });
}
loadDay("");
setInterval(() => {
  if (!request && !simulatorPending && (!hosted || !document.hidden)) {
    loadDay(followsToday ? "" : requestedDate, true);
  }
}, refreshMilliseconds);
