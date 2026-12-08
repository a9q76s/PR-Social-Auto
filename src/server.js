const express = require("express");
const helmet = require("helmet");

const app = express();
app.use(helmet());
app.use(express.json({ limit: "100kb" }));

const PORT = process.env.PORT || 3000;
const API_BASE = "https://api.pr.social/api/v1";

function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_SECRET;
  const supplied = req.get("x-admin-secret");
  if (!expected || !supplied || supplied !== expected) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

async function prSocialRequest(path, options = {}) {
  const token = process.env.PR_SOCIAL_API_TOKEN;
  if (!token) {
    const err = new Error("PR_SOCIAL_API_TOKEN is not configured");
    err.status = 503;
    throw err;
  }

  const url = new URL(`${API_BASE}${path}`);
  url.searchParams.set("api_token", token);

  const response = await fetch(url, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {})
    }
  });

  const body = await response.text();
  let data;
  try { data = body ? JSON.parse(body) : {}; }
  catch { data = { raw: body }; }

  if (!response.ok) {
    const err = new Error(`PR.SOCIAL API returned ${response.status}`);
    err.status = response.status;
    err.details = data;
    throw err;
  }
  return data;
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "pr-social-auto" });
});

app.get("/api/status", requireAdmin, (_req, res) => {
  res.json({
    ok: true,
    tokenConfigured: Boolean(process.env.PR_SOCIAL_API_TOKEN),
    executionEngine: "not-configured",
    note: "This starter does not execute social tasks."
  });
});

app.get("/api/services", requireAdmin, async (_req, res, next) => {
  try {
    res.json(await prSocialRequest("/services"));
  } catch (err) { next(err); }
});

app.get("/api/accounts", requireAdmin, async (_req, res, next) => {
  try {
    res.json(await prSocialRequest("/accounts"));
  } catch (err) { next(err); }
});

app.post("/api/accounts/add", requireAdmin, async (req, res, next) => {
  try {
    res.json(await prSocialRequest("/accounts/add", {
      method: "POST",
      body: JSON.stringify(req.body || {})
    }));
  } catch (err) { next(err); }
});

app.use((err, _req, res, _next) => {
  console.error(err.message);
  res.status(err.status || 500).json({
    error: err.message,
    details: err.details || undefined
  });
});

app.listen(PORT, () => {
  console.log(`PR-Social-Auto listening on ${PORT}`);
});
