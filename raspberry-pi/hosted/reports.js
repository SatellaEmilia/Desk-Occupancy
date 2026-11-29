const DAY_MS = 86400000;
const FRESH_MS = 90000;
const HISTORY_TTL_SECONDS = 31 * 24 * 60 * 60;
const MAX_REPORTS = 8;
const MAX_BODY_BYTES = 1536 * 1024;
const MAX_DESKS = 128;
const MAX_DAILY_DESKS = 256;
const MAX_DAILY_HOURS = 26;
const DURATION_TOLERANCE = 0.001;
const DURATION_FIELDS = ["occupied_seconds", "observed_seconds"];
const SOURCE_STATES = new Set(["starting", "calibrating", "online", "offline"]);
const DESK_STATES = new Set(["occupied", "vacant", "unknown"]);
const DAY_KEY_PREFIX = "desk-occupancy:v1:day:";
const LATEST_KEY = "desk-occupancy:v1:latest";
const SAVE_REPORTS = `
  local count = #KEYS
  for i = 1, count do
    local stored = redis.call('GET', KEYS[i]) or ''
    if stored ~= ARGV[i] then return 0 end
  end
  for i = 1, count do
    local value = ARGV[count + i]
    if value ~= '' then
      if i == 1 then
        redis.call('SET', KEYS[i], value)
      else
        redis.call('SET', KEYS[i], value, 'EX', ARGV[2 * count + 1])
      end
    end
  end
  return 1
`;

class InvalidReport extends Error {}

function requireReport(condition, message) {
  if (!condition) throw new InvalidReport(message);
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function dayInZone(timezone, now = Date.now()) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    year: "numeric", month: "2-digit", day: "2-digit", timeZone: timezone,
  });
  const dateParts = Object.fromEntries(formatter.formatToParts(now).map(({ type, value }) => [type, value]));
  return `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
}

function durations(item, limit) {
  const { occupied_seconds, observed_seconds } = item;
  requireReport(Number.isFinite(occupied_seconds) && Number.isFinite(observed_seconds)
    && 0 <= occupied_seconds && occupied_seconds <= observed_seconds && observed_seconds <= limit,
  "Invalid occupancy durations");
  return { occupied_seconds, observed_seconds };
}

function emptyDurations() {
  return { occupied_seconds: 0, observed_seconds: 0 };
}

function durationsMatch(first, second, tolerance = DURATION_TOLERANCE) {
  return DURATION_FIELDS.every(field => Math.abs(first[field] - second[field]) < tolerance);
}

function addDurations(total, part) {
  for (const field of DURATION_FIELDS) total[field] += part[field];
}

function readDesks(items, includeDurations) {
  const limit = includeDurations ? MAX_DAILY_DESKS : MAX_DESKS;
  requireReport(Array.isArray(items) && items.length <= limit, "Invalid desk list");
  const deskIds = new Set();
  return items.map(desk => {
    requireReport(record(desk), "Invalid desk entry");
    const { id, label, status } = desk;
    requireReport(typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id) && !deskIds.has(id),
      "Invalid or duplicate desk ID");
    requireReport(typeof label === "string" && !!label.trim() && label.length <= 120 && !/[\x00-\x1f\x7f]/.test(label),
      "Invalid desk label");
    requireReport(DESK_STATES.has(status), "Invalid desk status");
    deskIds.add(id);
    const identity = { id, label, status };
    return includeDurations ? { ...identity, ...durations(desk, 26 * 3600) } : identity;
  });
}

function readDeskHours(detail, desks, hours) {
  requireReport(record(detail), "Invalid hourly desk details");
  const deskById = new Map(desks.map(desk => [desk.id, desk]));
  const totalsByHour = new Map(hours.map(hour => [hour.label, emptyDurations()]));
  const entries = Object.entries(detail);
  requireReport(entries.length <= desks.length, "Too many hourly desk entries");

  const deskHours = new Map();
  for (const [id, items] of entries) {
    requireReport(deskById.has(id) && Array.isArray(items) && items.length <= hours.length,
      "Invalid hourly desk entries");
    const deskTotal = emptyDurations();
    const labels = new Set();
    const observed = items.map(item => {
      requireReport(record(item) && totalsByHour.has(item.label) && !labels.has(item.label),
        "Invalid or duplicate hour in desk details");
      const duration = durations(item, 3600);
      requireReport(duration.observed_seconds > 0, "Unobserved hours must be omitted from desk details");
      labels.add(item.label);
      addDurations(deskTotal, duration);
      addDurations(totalsByHour.get(item.label), duration);
      return { label: item.label, ...duration };
    });
    requireReport(durationsMatch(deskTotal, deskById.get(id)), "Desk details and daily desk totals do not agree");
    if (observed.length) deskHours.set(id, observed);
  }

  requireReport(desks.every(desk => desk.observed_seconds === 0 || deskHours.has(desk.id)),
    "Missing hourly details for an observed desk");
  requireReport(hours.every(hour => durationsMatch(totalsByHour.get(hour.label), hour)),
    "Desk details and hourly totals do not agree");
  return Object.fromEntries(deskHours);
}

function readReport(report, serverNow) {
  requireReport(record(report) && report.mode === "camera" && report.demo_paused === false, "Expected a camera report");
  const { date, today, timezone, source_status, last_reading_at } = report;
  requireReport(isDay(date) && isDay(today) && date <= today && Date.parse(today) - Date.parse(date) <= 366 * DAY_MS,
    "Invalid report date");
  requireReport(typeof timezone === "string" && /^[A-Za-z0-9_+./-]{1,80}$/.test(timezone), "Invalid report time zone");
  let firstDay;
  let lastDay;
  try {
    firstDay = dayInZone(timezone, serverNow - 120000);
    lastDay = dayInZone(timezone, serverNow + 120000);
  } catch (error) {
    if (error instanceof RangeError) throw new InvalidReport("Invalid report time zone");
    throw error;
  }
  requireReport(firstDay <= today && today <= lastDay, "Report date does not match the camera clock");
  requireReport(SOURCE_STATES.has(source_status), "Invalid camera status");
  const timestamp = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  if (last_reading_at === null) {
    requireReport(source_status !== "online", "Online camera reports must include a reading time");
  } else {
    requireReport(typeof last_reading_at === "string" && timestamp.test(last_reading_at)
      && isDay(last_reading_at.slice(0, 10)) && Number.isFinite(Date.parse(last_reading_at))
      && Date.parse(last_reading_at) <= serverNow + 120000,
    "Invalid camera reading time");
  }

  const desks = readDesks(report.desks, true);
  const live_desks = Object.hasOwn(report, "live_desks") ? readDesks(report.live_desks, false) : undefined;
  requireReport(live_desks !== undefined || desks.length <= MAX_DESKS, "Invalid desk list");

  requireReport(Array.isArray(report.hours) && report.hours.length >= 22 && report.hours.length <= MAX_DAILY_HOURS,
    "Invalid hourly report length");
  const hourLabels = new Set();
  const hours = report.hours.map(hour => {
    requireReport(record(hour), "Invalid hourly entry");
    const { label } = hour;
    requireReport(typeof label === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d(?: [A-Za-z0-9_+-]{1,20})?$/.test(label)
      && !hourLabels.has(label), "Invalid or duplicate hour label");
    hourLabels.add(label);
    return { label, ...durations(hour, desks.length * 3600) };
  });
  for (const field of DURATION_FIELDS) {
    const deskTotal = desks.reduce((sum, desk) => sum + desk[field], 0);
    const hourTotal = hours.reduce((sum, hour) => sum + hour[field], 0);
    requireReport(Math.abs(deskTotal - hourTotal) < DURATION_TOLERANCE, "Desk and hourly totals do not agree");
  }

  const desk_hours = Object.hasOwn(report, "desk_hours") ? readDeskHours(report.desk_hours, desks, hours) : undefined;

  return { date, today, timezone, source_status, last_reading_at, mode: "camera", demo_paused: false, desks, hours,
    ...(live_desks !== undefined && { live_desks }), ...(desk_hours !== undefined && { desk_hours }) };
}

function parseReports(body, now = Date.now()) {
  let data = body;
  if (typeof body === "string" || Buffer.isBuffer(body)) {
    requireReport(Buffer.byteLength(body) <= MAX_BODY_BYTES, "Report batch is too large");
    try {
      data = JSON.parse(body);
    } catch {
      throw new InvalidReport("Expected a JSON report batch");
    }
  } else {
    requireReport(record(body) && Buffer.byteLength(JSON.stringify(body)) <= MAX_BODY_BYTES, "Invalid or oversized report batch");
  }
  requireReport(record(data) && Array.isArray(data.reports) && data.reports.length > 0 && data.reports.length <= MAX_REPORTS,
    "Expected one current camera report and at most seven historical reports");
  const reports = data.reports.map(report => readReport(report, now));
  const primary = reports[0];
  requireReport(primary.date === primary.today, "The first report must be for the camera's current date");
  requireReport(reports.every(report => report.today === primary.today && report.timezone === primary.timezone)
    && new Set(reports.map(report => report.date)).size === reports.length, "Report dates and time zones do not agree");
  return reports;
}

async function redisRequest(command, path = "") {
  const configuredUrl = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  if (!configuredUrl || !token) throw new Error("Storage is not configured");
  const url = new URL(configuredUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Storage is not configured");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + path;

  const response = await fetch(url.href, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(4000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("Storage is unavailable");
  return response.json();
}

async function redis(command) {
  const data = await redisRequest(command);
  if (!record(data) || !Object.hasOwn(data, "result") || Object.hasOwn(data, "error")) {
    throw new Error("Storage operation failed");
  }
  const values = command[0] === "MGET" ? data.result : [data.result];
  if (!Array.isArray(values) || values.length !== command.length - 1
    || values.some(value => value !== null && typeof value !== "string")) {
    throw new Error("Storage returned an invalid result");
  }
  return data.result;
}

function preservesDurations(previous, incoming) {
  const previousVacant = previous.observed_seconds - previous.occupied_seconds;
  const incomingVacant = incoming.observed_seconds - incoming.occupied_seconds;
  return incoming.occupied_seconds >= previous.occupied_seconds && incomingVacant + 0.0000001 >= previousVacant;
}

function preservesDeskHours(previous, incoming) {
  return Object.entries(previous).every(([id, hours]) => {
    if (!Object.hasOwn(incoming, id)) return false;
    const incomingHours = new Map(incoming[id].map(hour => [hour.label, hour]));
    return hours.every(hour => {
      const update = incomingHours.get(hour.label);
      return update && preservesDurations(hour, update);
    });
  });
}

function matchingObservedTotals(previous, incoming, key) {
  const observed = previous.filter(item => item.observed_seconds > 0);
  const incomingByKey = new Map(incoming.filter(item => item.observed_seconds > 0).map(item => [item[key], item]));
  return observed.length === incomingByKey.size && observed.every(item => {
    const update = incomingByKey.get(item[key]);
    return update && durationsMatch(item, update, 0.0000001);
  });
}

function archiveReport(stored, report, current) {
  const { live_desks, ...incoming } = report;
  if (stored === null) return incoming;
  if (stored.timezone !== incoming.timezone) return stored;

  const incomingDesks = new Map(incoming.desks.map(desk => [desk.id, desk]));
  for (const desk of stored.desks) {
    const update = incomingDesks.get(desk.id);
    if (update ? !preservesDurations(desk, update) : desk.observed_seconds > 0) return stored;
  }

  const incomingHours = new Map(incoming.hours.map(hour => [hour.label, hour]));
  if (stored.hours.some(hour => {
    const update = incomingHours.get(hour.label);
    return !update || !preservesDurations(hour, update);
  })) return stored;

  const storedDetails = stored.desk_hours;
  const incomingDetails = incoming.desk_hours;
  if (storedDetails !== undefined && incomingDetails !== undefined
    && !preservesDeskHours(storedDetails, incomingDetails)) return stored;

  const detailsChanged = (storedDetails === undefined) !== (incomingDetails === undefined);
  const sameTotals = detailsChanged && matchingObservedTotals(stored.desks, incoming.desks, "id")
    && matchingObservedTotals(stored.hours, incoming.hours, "label");
  const addsDetails = sameTotals && incomingDetails !== undefined;
  const observedSeconds = hours => hours.reduce((total, hour) => total + hour.observed_seconds, 0);
  const hasMoreObservations = observedSeconds(incoming.hours) > observedSeconds(stored.hours) + 0.0000001;
  if (!current && !hasMoreObservations && live_desks === undefined && !addsDetails) return stored;

  // Preserve names already observed in historical snapshots, including during legacy publisher backfill.
  const desks = stored.desks.map(desk => {
    const update = incomingDesks.get(desk.id);
    incomingDesks.delete(desk.id);
    if (!update) return desk;
    return current && live_desks !== undefined ? update : { ...update, label: desk.label };
  });
  const additions = [...incomingDesks.values()].filter(desk => current || live_desks !== undefined || desk.observed_seconds > 0);
  if (desks.length + additions.length > MAX_DAILY_DESKS) return stored;
  if (!current && !hasMoreObservations) {
    const unobserved = additions.filter(desk => desk.observed_seconds === 0);
    if (!unobserved.length && !addsDetails) return stored;
    return { ...stored, desks: [...stored.desks, ...unobserved], ...(addsDetails && { desk_hours: incomingDetails }) };
  }

  const desk_hours = incomingDetails ?? (sameTotals ? storedDetails : undefined);
  return { ...incoming, desks: [...desks, ...additions], ...(desk_hours !== undefined && { desk_hours }) };
}

function toLiveDesks(report) {
  return (report?.live_desks ?? report?.desks ?? []).map(({ id, label, status }) => ({ id, label, status }));
}

async function saveReports(reports, now = Date.now()) {
  const primary = reports[0];
  const keys = [LATEST_KEY, ...reports.map(report => DAY_KEY_PREFIX + report.date)];
  const currentDay = dayInZone(primary.timezone, now);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const [latestValue, ...dayValues] = await redis(["MGET", ...keys]);
    const latest = latestValue === null ? null : JSON.parse(latestValue);
    const advancesLatest = !latest || primary.date > latest.report.date
      || (primary.date === latest.report.date && now > latest.receivedAt);
    const snapshot = advancesLatest ? { receivedAt: now, report: primary } : latest;
    const nextDays = reports.map((report, index) => {
      const stored = dayValues[index] === null ? null : JSON.parse(dayValues[index]);
      const current = index === 0 && advancesLatest && primary.date >= currentDay;
      const archived = archiveReport(stored, report, current);
      return { archived, changed: archived !== stored };
    });
    const snapshotDay = reports.findIndex(report => report.date === snapshot.report.date);
    const archive = nextDays[snapshotDay];
    let snapshotValue = "";
    if (advancesLatest || archive?.changed) {
      const { desks, hours, desk_hours } = archive.archived;
      const live_desks = toLiveDesks(snapshot.report);
      snapshotValue = JSON.stringify({ ...snapshot, report: { ...snapshot.report, desks, hours, desk_hours, live_desks } });
    }
    const previousValues = [latestValue, ...dayValues].map(value => value ?? "");
    const nextValues = [snapshotValue, ...nextDays.map(({ archived, changed }) => changed ? JSON.stringify(archived) : "")];
    // Compare and write the entire batch atomically so a competing upload cannot erase an archive update.
    const result = await redisRequest(["EVAL", SAVE_REPORTS, keys.length, ...keys,
      ...previousValues, ...nextValues, HISTORY_TTL_SECONDS]);
    if (!record(result) || Object.hasOwn(result, "error") || (result.result !== 0 && result.result !== 1)) break;
    if (result.result === 1) return;
  }
  throw new Error("Storage transaction failed");
}

async function getReport(requestedDay, now = Date.now()) {
  if (requestedDay !== null && !isDay(requestedDay)) throw new InvalidReport("Use a date in YYYY-MM-DD format");
  const [latestValue, storedHistory] = requestedDay === null
    ? [await redis(["GET", LATEST_KEY]), null]
    : await redis(["MGET", LATEST_KEY, DAY_KEY_PREFIX + requestedDay]);
  const latest = latestValue === null ? null : JSON.parse(latestValue);
  const live = latest?.report;
  const timezone = live?.timezone ?? (process.env.DESK_TIMEZONE || "Asia/Bangkok");
  const today = dayInZone(timezone, now);
  const date = requestedDay ?? today;
  requireReport(date <= today, "Choose today or an earlier date");
  const historyValue = requestedDay === null && live?.date > date
    ? await redis(["GET", DAY_KEY_PREFIX + date])
    : storedHistory;
  const history = historyValue !== null ? JSON.parse(historyValue) : live?.date === date ? live : null;
  const freshSync = latest !== null && now - latest.receivedAt <= FRESH_MS;
  const freshReading = live?.last_reading_at && now - Date.parse(live.last_reading_at) <= FRESH_MS;
  const source_status = live && freshSync && (live.source_status !== "online" || freshReading) ? live.source_status : "offline";
  const live_desks = toLiveDesks(live).map(desk => ({
    ...desk, status: source_status === "online" ? desk.status : "unknown",
  }));
  const statusByDesk = new Map(live_desks.map(desk => [desk.id, desk.status]));
  const desks = (history?.desks ?? []).map(desk => ({ ...desk, status: statusByDesk.get(desk.id) ?? "unknown" }));

  return { date, today, timezone: history?.timezone ?? timezone, mode: "camera", source_status, demo_paused: false,
    last_reading_at: live?.last_reading_at ?? null, desks, live_desks, hours: history?.hours ?? [],
    ...(history?.desk_hours !== undefined && { desk_hours: history.desk_hours }) };
}

async function getWeekReport(start, now = Date.now()) {
  requireReport(isDay(start), "Use a Monday in YYYY-MM-DD format");
  const startTime = Date.parse(`${start}T00:00:00Z`);
  requireReport(new Date(startTime).getUTCDay() === 1, "Choose a Monday as the start of the week");
  const dates = Array.from({ length: 7 }, (_, index) => new Date(startTime + index * DAY_MS).toISOString().slice(0, 10));
  const [latestValue, ...historyValues] = await redis(["MGET", LATEST_KEY, ...dates.map(date => DAY_KEY_PREFIX + date)]);
  const live = latestValue === null ? null : JSON.parse(latestValue).report;
  const timezone = live?.timezone ?? (process.env.DESK_TIMEZONE || "Asia/Bangkok");
  const today = dayInZone(timezone, now);
  requireReport(start <= today, "Choose the current week or an earlier week");
  const days = dates.map((date, index) => {
    if (date > today) return { date, timezone, hours: [], desks: [] };
    const stored = historyValues[index];
    const history = stored === null ? (live?.date === date ? live : null) : JSON.parse(stored);
    const desks = (history?.desks ?? []).map(({ id, label }) => ({ id, label }));
    return { date, timezone: history?.timezone ?? timezone, hours: history?.hours ?? [], desks,
      ...(history?.desk_hours !== undefined && { desk_hours: history.desk_hours }) };
  });
  return { start, today, timezone, days };
}

function toCsv(report) {
  const quoted = value => {
    let text = String(value);
    if (/^[\t\r\n]|^[\s]*[=+\-@]/u.test(text)) text = "'" + text;
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const rows = [["date", "timezone", "desk_id", "desk_label", "occupied_seconds", "observed_seconds"]];
  for (const desk of report.desks) {
    rows.push([report.date, report.timezone, desk.id, desk.label, desk.occupied_seconds, desk.observed_seconds]);
  }
  return "\uFEFF" + rows.map(row => row.map(quoted).join(",")).join("\r\n") + "\r\n";
}

module.exports = { getReport, getWeekReport, InvalidReport, MAX_BODY_BYTES, parseReports, redisRequest, saveReports, toCsv };
