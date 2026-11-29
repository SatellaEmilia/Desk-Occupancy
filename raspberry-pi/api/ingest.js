const { allowMethod, authenticatePublisher, send } = require("../hosted/http");
const { InvalidReport, MAX_BODY_BYTES, parseReports, saveReports } = require("../hosted/reports");
const { cameraRequested } = require("../hosted/camera");

module.exports = async function ingest(req, res) {
  if (!allowMethod(req, res, "POST") || !authenticatePublisher(req, res)) return;
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    send(res, 415, { error: "Send a JSON report batch" });
    return;
  }
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) {
    send(res, 413, { error: "Report batch is too large" });
    return;
  }

  try {
    const now = Date.now();
    const reports = parseReports(req.body, now);
    const supportsCamera = req.headers["x-desk-camera-publisher"] === "1";
    const [, requested] = await Promise.all([
      saveReports(reports, now),
      supportsCamera && cameraRequested().catch(() => false),
    ]);
    send(res, 200, { accepted: reports.length, ...(supportsCamera && { camera_requested: requested }) });
  } catch (error) {
    if (error instanceof InvalidReport) {
      send(res, 400, { error: error.message });
    } else {
      send(res, 503, { error: "Dashboard storage is unavailable" });
    }
  }
};
