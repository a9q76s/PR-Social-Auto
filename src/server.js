const express = require("express");
const helmet = require("helmet");
const path = require("path");

const app = express();
app.use(helmet({ contentSecurityPolicy: {
  directives: {
    defaultSrc: ["'self'"],
    styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
    fontSrc: ["'self'", "https://fonts.gstatic.com"],
    scriptSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", "data:"],
    connectSrc: ["'self'"]
  }
}}));
app.use(express.json({ limit: "100kb" }));

const PORT = process.env.PORT || 3000;
const API_BASE = "https://api.pr.social/api/v1";
const DAILY_TASK_CAP = 1000;

function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_SECRET;
  const supplied = req.get("x-admin-secret");
  if (!expected || !supplied || supplied !== expected) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

async function prSocialRequest(endpoint, { method = "GET", query = {}, body } = {}) {
  const token = process.env.PR_SOCIAL_API_TOKEN;
  if (!token) {
    const err = new Error("PR_SOCIAL_API_TOKEN is not configured");
    err.status = 503;
    throw err;
  }
  const url = new URL(API_BASE + endpoint);
  url.searchParams.set("api_token", token);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { data = { message: raw.slice(0, 500) }; }

  // PR.SOCIAL business errors may be returned with HTTP 200.
  if (!response.ok || (data && typeof data === "object" && data.error)) {
    const err = new Error(data.error || data.message || `PR.SOCIAL API returned ${response.status}`);
    err.status = response.status === 200 ? 400 : response.status;
    err.details = data;
    throw err;
  }
  return data;
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "pr-social-auto" }));
app.use("/api", requireAdmin);

app.get("/api/status", (_req, res) => res.json({
  ok: true,
  tokenConfigured: Boolean(process.env.PR_SOCIAL_API_TOKEN),
  executionEngine: "disabled-until-platform-adapter-is-configured",
  dailyTaskCap: DAILY_TASK_CAP,
  note: "Dashboard and account management are enabled. Task execution is not enabled."
}));

app.get("/api/services", async (_req, res, next) => {
  try { res.json(await prSocialRequest("/services")); } catch (err) { next(err); }
});

app.get("/api/accounts", async (req, res, next) => {
  try {
    const query = {};
    for (const key of ["platform", "status", "page", "limit"]) if (req.query[key] !== undefined) query[key] = req.query[key];
    res.json(await prSocialRequest("/accounts", { query }));
  } catch (err) { next(err); }
});

app.get("/api/accounts/limits", async (req, res, next) => {
  try {
    const query = {};
    if (req.query.usernames) query.usernames = req.query.usernames;
    if (req.query.page) query.page = req.query.page;
    res.json(await prSocialRequest("/accounts/limits", { query }));
  } catch (err) { next(err); }
});

app.post("/api/accounts/add", async (req, res, next) => {
  try {
    const { platform, usernames } = req.body || {};
    if (typeof platform !== "string" || !/^[a-z0-9_-]{2,30}$/i.test(platform)) return res.status(400).json({ error: "يرجى اختيار منصة صحيحة." });
    if (!Array.isArray(usernames) || usernames.length < 1 || usernames.length > 1000 || usernames.some(name => typeof name !== "string" || !name.trim() || name.length > 300)) {
      return res.status(400).json({ error: "أدخل من 1 إلى 1000 اسم مستخدم صالح." });
    }
    res.json(await prSocialRequest("/accounts/add", { method: "POST", body: { platform, usernames: usernames.map(name => name.trim()) } }));
  } catch (err) { next(err); }
});

app.post("/api/accounts/unlink", async (req, res, next) => {
  try {
    const { platform, usernames } = req.body || {};
    if (typeof platform !== "string" || !/^[a-z0-9_-]{2,30}$/i.test(platform) || !Array.isArray(usernames) || usernames.length < 1 || usernames.length > 1000 || usernames.some(name => typeof name !== "string" || !name.trim() || name.length > 300)) {
      return res.status(400).json({ error: "تحقق من المنصة وأسماء الحسابات." });
    }
    res.json(await prSocialRequest("/accounts/unlink", { method: "POST", body: { platform, usernames: usernames.map(name => name.trim()) } }));
  } catch (err) { next(err); }
});

app.use("/api", (err, _req, res, _next) => {
  console.error("API error:", err.message);
  res.status(err.status || 500).json({ error: err.message || "حدث خطأ غير متوقع", details: err.details || undefined });
});

app.use(express.static(path.join(__dirname, "..", "public")));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "index.html")));
app.listen(PORT, () => console.log(`PR-Social-Auto listening on ${PORT}`));
