require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const path = require("path");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const API_BASE = (process.env.PR_SOCIAL_BASE_URL || "https://api.pr.social/api/v1").replace(/\/+$/, "");
const API_TOKEN = process.env.PR_SOCIAL_API_TOKEN || "";
const ADMIN_SECRET = process.env.ADMIN_SECRET || "";
const POLL_SECONDS = Math.max(120, Number(process.env.POLL_INTERVAL_SECONDS || 180));
const DAILY_LIMIT = Math.max(1, Math.min(1000, Number(process.env.DAILY_TASK_DISPLAY_LIMIT || 1000)));
const API_GAP_MS = 1050;

app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "32kb" }));
app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false }));

const state = {
  lastSync: null, services: [], accounts: [], limits: null, confirmation: null,
  orders: [], reports: [], errors: [], syncRunning: false
};

let apiQueue = Promise.resolve();
let lastApiCallAt = 0;

function requireAdmin(req, res, next) {
  const supplied = req.get("x-admin-secret") || req.query.secret || "";
  if (!ADMIN_SECRET) return res.status(503).json({ error: "ADMIN_SECRET غير مضبوط في إعدادات الخادم." });
  if (supplied !== ADMIN_SECRET) return res.status(401).json({ error: "رمز الإدارة غير صحيح." });
  next();
}

function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function pacedFetch(url, init) {
  const run = async () => {
    const delay = Math.max(0, API_GAP_MS - (Date.now() - lastApiCallAt));
    if (delay) await wait(delay);
    lastApiCallAt = Date.now();
    return fetch(url, init);
  };
  const result = apiQueue.then(run, run);
  apiQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function prRequest(endpoint, options = {}) {
  if (!API_TOKEN) throw new Error("PR_SOCIAL_API_TOKEN غير مضبوط في إعدادات الخادم.");
  const url = new URL(`${API_BASE}${endpoint}`);
  url.searchParams.set("api_token", API_TOKEN);
  for (const [key, value] of Object.entries(options.query || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const response = await pacedFetch(url, {
    method: options.method || "GET",
    headers: { "content-type": "application/json", ...(options.headers || {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(25_000)
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw }; }
  // PR.SOCIAL can return business errors with HTTP 200; inspect the JSON error field.
  if (!response.ok || (data && typeof data === "object" && data.error)) {
    const message = data?.error || data?.message || `PR.SOCIAL أعاد HTTP ${response.status}`;
    const retry = data?.retry_after ? ` (أعد المحاولة بعد ${data.retry_after} ثانية)` : "";
    throw new Error(String(message) + retry);
  }
  return data;
}

function rememberError(message) {
  state.errors.unshift({ at: new Date().toISOString(), message: String(message).slice(0, 300) });
  state.errors = state.errors.slice(0, 10);
}

function asArray(result, key) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.[key])) return result[key];
  if (Array.isArray(result?.data)) return result.data;
  return [];
}

async function syncData() {
  if (state.syncRunning) return;
  state.syncRunning = true;
  try {
    // Sequential requests with pacing to avoid bursting the provider's rate limit.
    const servicesResult = await prRequest("/services");
    const accountsResult = await prRequest("/accounts?platform=instagram");
    const limitsResult = await prRequest("/accounts/limits");
    let confirmationResult = null;
    try { confirmationResult = await prRequest("/accounts/confirm"); }
    catch (err) { rememberError("تعذر تحديث تأكيد الحسابات: " + err.message); }
    state.services = asArray(servicesResult, "services");
    state.accounts = asArray(accountsResult, "accounts");
    state.limits = limitsResult;
    state.confirmation = confirmationResult;
    state.lastSync = new Date().toISOString();
  } catch (err) {
    rememberError(err.message);
  } finally {
    state.syncRunning = false;
  }
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "instagram-only-manager" }));
app.use(express.static(path.join(__dirname, "..", "public")));

app.get("/api/session", requireAdmin, (_req, res) => {
  res.json({ ok: true, lastSync: state.lastSync, syncRunning: state.syncRunning,
    pollSeconds: POLL_SECONDS, dailyDisplayLimit: DAILY_LIMIT, hasApiToken: Boolean(API_TOKEN) });
});

app.post("/api/sync", requireAdmin, async (_req, res) => {
  await syncData();
  res.json({ ok: true, lastSync: state.lastSync, errors: state.errors });
});

app.get("/api/dashboard", requireAdmin, (_req, res) => {
  res.json({ lastSync: state.lastSync, syncRunning: state.syncRunning, services: state.services,
    accounts: state.accounts, limits: state.limits, confirmation: state.confirmation,
    errors: state.errors, orders: state.orders, reports: state.reports });
});

app.post("/api/accounts/add", requireAdmin, async (req, res) => {
  const usernames = Array.isArray(req.body.usernames) ? req.body.usernames : [];
  const clean = [...new Set(usernames.map(x => String(x).trim().replace(/^@/, "")).filter(Boolean))];
  if (!clean.length || clean.length > 100) return res.status(400).json({ error: "أدخل من 1 إلى 100 اسم مستخدم." });
  try {
    const result = await prRequest("/accounts/add", { method: "POST", body: { platform: "instagram", usernames: clean } });
    await syncData();
    res.json({ ok: true, result });
  } catch (err) { rememberError(err.message); res.status(502).json({ error: err.message }); }
});

// Re-adding the same names re-queues none/pending profile checks when check_mode is enabled.
app.post("/api/accounts/requeue-checks", requireAdmin, async (req, res) => {
  const usernames = Array.isArray(req.body.usernames) ? req.body.usernames : [];
  const clean = [...new Set(usernames.map(x => String(x).trim().replace(/^@/, "")).filter(Boolean))];
  if (!clean.length || clean.length > 100) return res.status(400).json({ error: "أدخل من 1 إلى 100 اسم مستخدم." });
  try {
    const result = await prRequest("/accounts/add", { method: "POST", body: { platform: "instagram", usernames: clean } });
    await syncData();
    res.json({ ok: true, result });
  } catch (err) { rememberError(err.message); res.status(502).json({ error: err.message }); }
});

app.get("/api/accounts/confirm", requireAdmin, async (req, res) => {
  try {
    const result = await prRequest("/accounts/confirm", { query: { post: req.query.post === "1" ? "1" : undefined } });
    state.confirmation = result;
    res.json({ ok: true, result });
  } catch (err) { rememberError(err.message); res.status(502).json({ error: err.message }); }
});

app.post("/api/accounts/unlink", requireAdmin, async (req, res) => {
  const usernames = Array.isArray(req.body.usernames) ? req.body.usernames : [];
  const clean = [...new Set(usernames.map(x => String(x).trim().replace(/^@/, "")).filter(Boolean))];
  if (!clean.length) return res.status(400).json({ error: "حدد حسابًا واحدًا على الأقل." });
  try {
    const result = await prRequest("/accounts/unlink", { method: "POST", body: { platform: "instagram", usernames: clean } });
    await syncData();
    res.json({ ok: true, result });
  } catch (err) { rememberError(err.message); res.status(502).json({ error: err.message }); }
});

app.post("/api/tasks/fetch", requireAdmin, async (req, res) => {
  const serviceId = req.body.service_id;
  const count = Math.max(1, Math.min(200, Number(req.body.count || 10)));
  if (serviceId === undefined || serviceId === null || serviceId === "") {
    return res.status(400).json({ error: "اختر خدمة Instagram من قائمة الخدمات أولًا." });
  }
  try {
    const result = await prRequest("/getOrders", { method: "POST", body: { service_id: serviceId, count } });
    const items = asArray(result, "orders");
    state.orders = items.slice(0, DAILY_LIMIT).map(item => ({ ...item, local_status: "fetched", fetched_at: new Date().toISOString() }));
    res.json({ ok: true, count: state.orders.length, orders: state.orders, meta: result?.meta || null });
  } catch (err) { rememberError(err.message); res.status(502).json({ error: err.message }); }
});

app.post("/api/tasks/report", requireAdmin, async (req, res) => {
  const reports = Array.isArray(req.body.reports) ? req.body.reports : [];
  if (!reports.length || reports.length > 500) return res.status(400).json({ error: "أرسل من 1 إلى 500 تقرير." });
  const valid = reports.every(x => x && x.order_id !== undefined && typeof x.account === "string" && x.account.trim());
  if (!valid) return res.status(400).json({ error: "كل تقرير يجب أن يحتوي على order_id واسم الحساب." });
  try {
    const result = await prRequest("/report", { method: "POST", body: { reports } });
    state.reports.unshift({ at: new Date().toISOString(), reports, result, status: result?.status || "submitted" });
    state.reports = state.reports.slice(0, 100);
    for (const order of state.orders) {
      if (reports.some(report => String(report.order_id) === String(order.order_id))) {
        order.local_status = result?.status === "on_check" ? "on_check" : "reported";
      }
    }
    res.json({ ok: true, result });
  } catch (err) { rememberError(err.message); res.status(502).json({ error: err.message }); }
});

app.post("/api/tasks/check", requireAdmin, async (req, res) => {
  const orderId = req.body.order_id;
  if (orderId === undefined || orderId === null || orderId === "") return res.status(400).json({ error: "أدخل رقم المهمة." });
  try {
    const result = await prRequest("/check", { query: { order_id: orderId } });
    res.json({ ok: true, result });
  } catch (err) { rememberError(err.message); res.status(502).json({ error: err.message }); }
});

app.use((err, _req, res, _next) => {
  rememberError(err.message || "خطأ داخلي");
  res.status(500).json({ error: "حدث خطأ داخلي." });
});

app.listen(PORT, async () => {
  console.log(`Instagram manager listening on ${PORT}`);
  if (API_TOKEN) await syncData();
  setInterval(() => { if (API_TOKEN) syncData(); }, POLL_SECONDS * 1000).unref();
});
