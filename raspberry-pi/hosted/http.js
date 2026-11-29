const { createHash, timingSafeEqual } = require("node:crypto");
const { isIP } = require("node:net");

function sameSecret(received, expected) {
  const digest = value => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(received), digest(expected));
}

function send(res, status, body, contentType = "application/json; charset=utf-8", headers = {}) {
  res.writeHead(status, {
    "Cache-Control": "private, no-store, max-age=0",
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
    "Vary": "Authorization",
    ...headers,
  });
  res.end(contentType.startsWith("application/json") ? JSON.stringify(body) : body);
}

function allowMethod(req, res, method) {
  if (req.method === method || (method === "GET" && req.method === "HEAD")) return true;
  send(res, 405, { error: "Method not allowed" }, undefined, { Allow: method === "GET" ? "GET, HEAD" : method });
  return false;
}

function matchesBearer(req, secret) {
  const authorization = req.headers.authorization;
  const token = typeof authorization === "string" && authorization.match(/^Bearer (\S{1,2048})$/i);
  return !!token && sameSecret(token[1], secret);
}

function authenticateBearer(req, res, secret, unavailable, required) {
  if (!secret) {
    send(res, 503, { error: unavailable });
    return false;
  }
  if (matchesBearer(req, secret)) return true;
  send(res, 401, { error: required });
  return false;
}

function authenticatePublisher(req, res) {
  return authenticateBearer(req, res, process.env.DESK_INGEST_TOKEN,
    "Dashboard publishing is not configured", "Publishing authorization required");
}

function requestSource(req) {
  const onVercel = process.env.VERCEL === "1" && process.env.VERCEL_ENV !== "development";
  const address = onVercel ? req.headers["x-vercel-forwarded-for"] : req.socket?.remoteAddress;
  return typeof address === "string" && isIP(address) ? address : "unknown";
}

module.exports = { allowMethod, authenticateBearer, authenticatePublisher, matchesBearer, requestSource, sameSecret, send };
