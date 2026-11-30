const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { sameSecret, send } = require("../hosted/http");
const {
  SESSION_HEADERS, checkLoginAttempt, clearDashboardSessionCookie, dashboardCredentials, dashboardSessionCookie,
  hasDashboardSession,
} = require("../hosted/dashboard-auth");

const PAGE_HEADERS = {
  ...SESSION_HEADERS,
  "Content-Security-Policy": "default-src 'self'; img-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "Referrer-Policy": "no-referrer",
};
const HTML = "text/html; charset=utf-8";

function showLogin(res, status = 200, error = "", headers = {}) {
  send(res, status, `<!doctype html>
<html lang="th">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>เข้าสู่ระบบ · Desk Occupancy</title>
  <link rel="icon" href="/favicon.png" type="image/png" sizes="48x48">
  <link rel="stylesheet" href="/style.css">
</head>
<body class="login-page">
  <main class="panel login-panel">
    <h1>Desk Occupancy</h1>
    <form class="login-form" method="post">
      <label for="password">รหัสผ่านแดชบอร์ด</label>
      <input id="password" name="password" type="password" autocomplete="current-password" maxlength="128" required>
      ${error ? `<p class="login-error" role="alert">${error}</p>` : ""}
      <button class="camera-button" type="submit">เข้าสู่ระบบ</button>
    </form>
  </main>
</body>
</html>`, HTML, { ...PAGE_HEADERS, ...headers });
}

function redirectWithCookie(res, cookie) {
  send(res, 303, "", "text/plain; charset=utf-8", { ...PAGE_HEADERS, Location: "/", "Set-Cookie": cookie });
}

async function submitLogin(req, res, credentials) {
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site" || site === "same-site") {
    return send(res, 403, { error: "Open the sign-in page to continue" }, undefined, SESSION_HEADERS);
  }
  if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    return send(res, 415, { error: "Submit the sign-in form" }, undefined, SESSION_HEADERS);
  }
  // Vercel parses form-urlencoded bodies before invoking the handler.
  const body = typeof req.body === "string" ? Object.fromEntries(new URLSearchParams(req.body)) : req.body;
  if (body?.action === "logout") return redirectWithCookie(res, clearDashboardSessionCookie());
  const supplied = body?.password;
  const authorized = typeof supplied === "string" && supplied.length <= 128 && sameSecret(supplied, credentials.password);
  let retryAfter;
  try {
    retryAfter = await checkLoginAttempt(req, credentials, authorized);
  } catch {
    return showLogin(res, 503, "ระบบเข้าสู่ระบบขัดข้องชั่วคราว กรุณาลองอีกครั้ง");
  }
  if (retryAfter) {
    return showLogin(res, 429, "ลองหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่", { "Retry-After": String(retryAfter) });
  }
  if (!authorized) return showLogin(res, 401, "รหัสผ่านไม่ถูกต้อง");
  return redirectWithCookie(res, dashboardSessionCookie(credentials));
}

module.exports = async function view(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") {
    return send(res, 405, { error: "Method not allowed" }, undefined, { Allow: "GET, HEAD, POST" });
  }
  const credentials = dashboardCredentials();
  if (!credentials) return send(res, 503, { error: "Dashboard sign-in is not configured" }, undefined, SESSION_HEADERS);
  if (req.method === "POST") return submitLogin(req, res, credentials);
  if (!hasDashboardSession(req, credentials)) return showLogin(res);
  try {
    const page = await readFile(join(process.cwd(), "static", "index.html"), "utf8");
    const hosted = page.replace('<html lang="en">', '<html lang="en" data-source="hosted">')
      .replace(/(href|src)="\.\//g, '$1="/');
    send(res, 200, hosted, HTML, PAGE_HEADERS);
  } catch {
    send(res, 503, { error: "Dashboard page is unavailable" }, undefined, SESSION_HEADERS);
  }
};
