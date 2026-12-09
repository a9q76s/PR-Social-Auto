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
const POLL_SECONDS = Math.max(60, Number(process.env.POLL_INTERVAL_SECONDS || 120));
const DAILY_LIMIT = Math.max(1, Math.min(1000, Number(process.env.DAILY_TASK_DISPLAY_LIMIT || 1000)));

app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "32kb" }));
app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false }));

const state = {
  lastSync: null,
  services: [],
  accounts: [],
  limits: null,
  orders: [],
  errors: [],
  syncRunning: false
};

function requireAdmin(req, res, next) {
  const supplied = req.get("x-admin-secret") || req.query.secret || "";
  if (!ADMIN_SECRET) return res.status(503).json({ error: "ADMIN_SECRET غير مضبوط في إعدادات الخادم." });
  if (supplied !== ADMIN_SECRET) return res.status(401).json({ error: "رمز الإدارة غير صحيح." });
  next();
}

async function prRequest(endpoint, options = {}) {
  if (!API_TOKEN) throw new Error("PR_SOCIAL_API_TOKEN غير مضبوط في إعدادات الخادم.");
  const url = new URL(`${API_BASE}${endpoint}`);
  url.searchParams.set("api_token", API_TOKEN);
  const response = await fetch(url, {
    method: options.method || "GET",
    headers: { "content-type": "application/json", ...(options.headers || {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(25_000)
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw }; }
  if (!response.ok) {
    const message = data?.message || data?.error || `PR.SOCIAL أعاد HTTP ${response.status}`;
    throw new Error(message);
  }
  return data;
}

function rememberError(message) {
  state.errors.unshift({ at: new Date().toISOString(), message: String(message).slice(0, 300) });
  state.errors = state.errors.slice(0, 10);
}

async function syncData() {
  if (state.syncRunning) return;
  state.syncRunning = true;
  try {
    const [servicesResult, accountsResult, limitsResult] = await Promise.all([
      prRequest("/services"),
      prRequest("/accounts?platform=instagram"),
      prRequest("/accounts/limits")
    ]);
    state.services = Array.isArray(servicesResult) ? servicesResult :
      (servicesResult.services || servicesResult.data || []);
    state.accounts = Array.isArray(accountsResult) ? accountsResult :
      (accountsResult.accounts || accountsResult.data || []);
    state.limits = limitsResult;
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
  res.json({
    ok: true,
    lastSync: state.lastSync,
    syncRunning: state.syncRunning,
    pollSeconds: POLL_SECONDS,
    dailyDisplayLimit: DAILY_LIMIT,
    hasApiToken: Boolean(API_TOKEN)
  });
});

app.post("/api/sync", requireAdmin, async (_req, res) => {
  await syncData();
  res.json({ ok: true, lastSync: state.lastSync, errors: state.errors });
});

app.get("/api/dashboard", requireAdmin, (_req, res) => {
  res.json({
    lastSync: state.lastSync,
    syncRunning: state.syncRunning,
    services: state.services,
    accounts: state.accounts,
    limits: state.limits,
    errors: state.errors,
    orders: state.orders
  });
});

app.post("/api/accounts/add", requireAdmin, async (req, res) => {
  const usernames = Array.isArray(req.body.usernames) ? req.body.usernames : [];
  const clean = [...new Set(usernames.map(x => String(x).trim().replace(/^@/, "")).filter(Boolean))];
  if (!clean.length || clean.length > 100) return res.status(400).json({ error: "أدخل من 1 إلى 100 اسم مستخدم." });
  try {
    const result = await prRequest("/accounts/add", { method: "POST", body: { platform: "instagram", usernames: clean } });
    await syncData();
    res.json({ ok: true, result });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.post("/api/accounts/unlink", requireAdmin, async (req, res) => {
  const usernames = Array.isArray(req.body.usernames) ? req.body.usernames : [];
  const clean = [...new Set(usernames.map(x => String(x).trim().replace(/^@/, "")).filter(Boolean))];
  if (!clean.length) return res.status(400).json({ error: "حدد حسابًا واحدًا على الأقل." });
  try {
    const result = await prRequest("/accounts/unlink", { method: "POST", body: { platform: "instagram", usernames: clean } });
    await syncData();
    res.json({ ok: true, result });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

// Fetching task orders is intentionally separated from performing Instagram actions.
// The dashboard can request orders, but it never likes, follows, comments, or messages.
app.post("/api/tasks/fetch", requireAdmin, async (req, res) => {
  const serviceId = req.body.service_id;
  const count = Math.max(1, Math.min(200, Number(req.body.count || 10)));
  if (serviceId === undefined || serviceId === null || serviceId === "") {
    return res.status(400).json({ error: "اختر خدمة Instagram من قائمة الخدمات أولًا." });
  }
  try {
    const result = await prRequest("/getOrders", {
      method: "POST",
      body: { service_id: serviceId, count }
    });
    const items = Array.isArray(result) ? result : (result.orders || result.data || []);
    state.orders = items.slice(0, DAILY_LIMIT);
    res.json({ ok: true, count: state.orders.length, orders: state.orders });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.post("/api/tasks/report", requireAdmin, async (req, res) => {
  const reports = Array.isArray(req.body.reports) ? req.body.reports : [];
  if (!reports.length || reports.length > 500) return res.status(400).json({ error: "أرسل من 1 إلى 500 تقرير." });
  const valid = reports.every(x => x && x.order_id !== undefined && typeof x.account === "string" && x.account.trim());
  if (!valid) return res.status(400).json({ error: "كل تقرير يجب أن يحتوي على order_id واسم الحساب." });
  try {
    const result = await prRequest("/report", { method: "POST", body: { reports } });
    res.json({ ok: true, result });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.post("/api/tasks/check", requireAdmin, async (req, res) => {
  const orderId = req.body.order_id;
  if (orderId === undefined || orderId === null || orderId === "") return res.status(400).json({ error: "أدخل رقم المهمة." });
  try {
    const result = await prRequest("/check", { method: "POST", body: { order_id: orderId } });
    res.json({ ok: true, result });
  } catch (err) { res.status(502).json({ error: err.message }); }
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
