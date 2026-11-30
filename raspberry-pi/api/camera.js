const { createHash } = require("node:crypto");
const { authenticateDashboard, SESSION_HEADERS } = require("../hosted/dashboard-auth");
const { authenticatePublisher, matchesBearer, requestSource, send } = require("../hosted/http");
const {
  cameraViewerKey, requestCameraFrame, publishCameraFrame, readUploadedFrame, InvalidCameraFrame, MAX_CAMERA_BODY_BYTES,
} = require("../hosted/camera");

async function viewCamera(req, res) {
  if (!authenticateDashboard(req, res)) return;
  const key = cameraViewerKey();
  if (!key) {
    send(res, 503, { error: "Hosted camera is not configured" }, undefined, SESSION_HEADERS);
    return;
  }
  const authorizationRequired = { error: "Camera viewer authorization required" };
  if (!req.headers.authorization) {
    send(res, 401, authorizationRequired, undefined, SESSION_HEADERS);
    return;
  }
  const authorized = matchesBearer(req, key);

  try {
    const { frame, retryAfter } = await requestCameraFrame(requestSource(req), authorized);
    if (retryAfter) {
      send(res, 429, { error: "Too many camera access attempts" }, undefined, { ...SESSION_HEADERS, "Retry-After": retryAfter });
      return;
    }
    if (!authorized) {
      send(res, 401, authorizationRequired, undefined, SESSION_HEADERS);
      return;
    }
    if (frame === null) {
      send(res, 503, { error: "Waiting for a camera frame" }, undefined, SESSION_HEADERS);
      return;
    }
    const etag = `"${createHash("sha256").update(frame).digest("base64url")}"`;
    const headers = { ...SESSION_HEADERS, "Cross-Origin-Resource-Policy": "same-origin", ETag: etag };
    if (req.headers["if-none-match"] === etag) {
      send(res, 304, undefined, "image/jpeg", headers);
      return;
    }
    send(res, 200, frame, "image/jpeg", headers);
  } catch {
    send(res, 503, { error: "Camera storage is unavailable" }, undefined, SESSION_HEADERS);
  }
}

async function uploadCamera(req, res) {
  if (!authenticatePublisher(req, res)) return;
  if (!cameraViewerKey()) {
    send(res, 200, { requested: false });
    return;
  }
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    send(res, 415, { error: "Send a JSON camera frame" });
    return;
  }
  if (Number(req.headers["content-length"]) > MAX_CAMERA_BODY_BYTES) {
    send(res, 413, { error: "Camera frame is too large" });
    return;
  }

  let frame;
  try {
    frame = readUploadedFrame(req.body);
  } catch (error) {
    if (!(error instanceof InvalidCameraFrame || error instanceof SyntaxError)) throw error;
    send(res, 400, { error: "Expected a small base64-encoded 16:9 JPEG" });
    return;
  }
  try {
    send(res, 200, { requested: await publishCameraFrame(frame) });
  } catch {
    send(res, 503, { error: "Camera storage is unavailable" });
  }
}

module.exports = async function camera(req, res) {
  if (req.method === "GET") return viewCamera(req, res);
  if (req.method === "POST") return uploadCamera(req, res);
  send(res, 405, { error: "Method not allowed" }, undefined, { Allow: "GET, POST" });
};
