const { allowMethod, send } = require("./http");
const { SESSION_HEADERS, authenticateDashboard } = require("./dashboard-auth");
const { getReport, InvalidReport, toCsv } = require("./reports");

function dayHandler(csv) {
  return async function readDay(req, res) {
    if (!allowMethod(req, res, "GET") || !authenticateDashboard(req, res)) return;
    try {
      const days = new URL(req.url, "http://localhost").searchParams.getAll("date");
      if (days.length > 1) throw new InvalidReport("Choose one date in YYYY-MM-DD format");
      const report = await getReport(days[0] ?? null);
      if (csv) {
        send(res, 200, toCsv(report), "text/csv; charset=utf-8", {
          ...SESSION_HEADERS,
          "Content-Disposition": `attachment; filename="desk-occupancy-${report.date}.csv"`,
        });
      } else {
        send(res, 200, report, undefined, SESSION_HEADERS);
      }
    } catch (error) {
      if (error instanceof InvalidReport) {
        send(res, 400, { error: error.message }, undefined, SESSION_HEADERS);
      } else {
        send(res, 503, { error: "Dashboard storage is unavailable" }, undefined, SESSION_HEADERS);
      }
    }
  };
}

module.exports = { dayHandler };
