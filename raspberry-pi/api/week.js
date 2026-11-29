const { allowMethod, send } = require("../hosted/http");
const { SESSION_HEADERS, authenticateDashboard } = require("../hosted/dashboard-auth");
const { getWeekReport, InvalidReport } = require("../hosted/reports");

module.exports = async function readWeek(req, res) {
  if (!allowMethod(req, res, "GET") || !authenticateDashboard(req, res)) return;
  try {
    const starts = new URL(req.url, "http://localhost").searchParams.getAll("start");
    if (starts.length !== 1) throw new InvalidReport("Choose one start date in YYYY-MM-DD format");
    send(res, 200, await getWeekReport(starts[0]), undefined, SESSION_HEADERS);
  } catch (error) {
    if (error instanceof InvalidReport) {
      send(res, 400, { error: error.message }, undefined, SESSION_HEADERS);
    } else {
      send(res, 503, { error: "Dashboard storage is unavailable" }, undefined, SESSION_HEADERS);
    }
  }
};
