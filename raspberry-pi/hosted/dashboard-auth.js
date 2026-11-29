const { createHmac } = require("node:crypto");
const { requestSource, sameSecret, send } = require("./http");
const { redisRequest } = require("./reports");

const COOKIE_NAME = "__Host-desk-dashboard";
const SESSION_SECONDS = 12 * 60 * 60;
const COOKIE_ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Lax";
const SESSION_HEADERS = { Vary: "Cookie, Authorization" };
const MAX_FAILURES = 5;
const LOCK_SECONDS = 5 * 60;
const LOGIN_LIMIT = [
  "local failures = tonumber(redis.call('GET', KEYS[1]) or '0')",
  "local limit = tonumber(ARGV[2])",
  "local lockSeconds = tonumber(ARGV[3])",
  "if failures >= limit then return math.max(1, redis.call('TTL', KEYS[1])) end",
  "if ARGV[1] == '1' then redis.call('DEL', KEYS[1]); return 0 end",
  "failures = redis.call('INCR', KEYS[1])",
  "if failures == 1 or failures == limit then redis.call('EXPIRE', KEYS[1], lockSeconds) end",
  "if failures == limit then return lockSeconds end",
  "return 0",
].join("\n");

function dashboardCredentials() {
  const password = process.env.DESK_DASHBOARD_PASSWORD;
  const signingSecret = process.env.DESK_DASHBOARD_SESSION_SECRET;
  if (!password || password.length < 8 || password.length > 128 || !signingSecret || signingSecret.length < 32) return null;
  return { password, signingSecret };
}

function signature(expires, { password, signingSecret }) {
  return createHmac("sha256", signingSecret).update(`desk-dashboard:v2:${expires}:`).update(password).digest("base64url");
}

function hasDashboardSession(req, credentials) {
  const cookie = req.headers.cookie?.split(/;\s*/).find(part => part.startsWith(`${COOKIE_NAME}=`));
  const session = cookie?.slice(COOKIE_NAME.length + 1).match(/^(\d{10,12})\.([A-Za-z0-9_-]{43})$/);
  if (!session) return false;
  const [, expires, received] = session;
  return Number(expires) > Math.floor(Date.now() / 1000) && sameSecret(received, signature(expires, credentials));
}

function dashboardSessionCookie(credentials) {
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  return `${COOKIE_NAME}=${expires}.${signature(expires, credentials)}; ${COOKIE_ATTRIBUTES}; Max-Age=${SESSION_SECONDS}`;
}

function clearDashboardSessionCookie() {
  return `${COOKIE_NAME}=; ${COOKIE_ATTRIBUTES}; Max-Age=0`;
}

function authenticateDashboard(req, res) {
  const credentials = dashboardCredentials();
  if (!credentials) {
    send(res, 503, { error: "Dashboard sign-in is not configured" }, undefined, SESSION_HEADERS);
    return false;
  }
  if (hasDashboardSession(req, credentials)) return true;
  send(res, 401, { error: "Dashboard sign-in required" }, undefined, {
    ...SESSION_HEADERS,
    "X-Desk-Login-Required": "1",
  });
  return false;
}

async function checkLoginAttempt(req, { password, signingSecret }, authorized) {
  const source = createHmac("sha256", signingSecret)
    .update("desk-dashboard:login:").update(password).update("\0").update(requestSource(req)).digest("hex");
  const key = `desk-occupancy:v1:login-failures:${source}`;
  const response = await redisRequest(["EVAL", LOGIN_LIMIT, 1, key, authorized ? 1 : 0, MAX_FAILURES, LOCK_SECONDS]);
  const retryAfter = response?.result;
  if (Number.isInteger(retryAfter) && retryAfter >= 0 && retryAfter <= LOCK_SECONDS && !Object.hasOwn(response, "error")) {
    return retryAfter;
  }
  throw new Error("Login attempt storage is unavailable");
}

module.exports = {
  SESSION_HEADERS, authenticateDashboard, checkLoginAttempt, clearDashboardSessionCookie, dashboardCredentials,
  dashboardSessionCookie, hasDashboardSession,
};
