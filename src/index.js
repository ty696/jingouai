// 掘金AI实验室 Workers 入口：静态资产 + 邀请码 API + 积分闭环（D1 env.DB）
// 只存邀请码、剩余次数、X 用户名与积分；不存邮箱/密码/验证码。CORS 只允许 https://jingouai.com。
// 积分规则：关注 X 自觉申报领 10 分（每用户名一次）；供码 +5 分；领码有分扣 1 分（没分不设门槛）。
// 说明：无法自动验证是否真关注，靠自觉申报，如实标注，不装作已验证。
// 模型网关：POST /api/chat 扣 1 积分转发免费模型（OpenAI 兼容格式）。
//   密钥只放 Cloudflare 变量/密钥，绝不写进代码或仓库：
//   DOTS_API_KEY（小红书 Dots，请求头 api-key）、AMD_API_KEY（AMD Token Factory，Bearer）。
//   可选覆盖：DOTS_BASE_URL / DOTS_MODEL / AMD_BASE_URL / AMD_MODEL（AMD 模型名以官方控制台为准，未配则 AMD 通道视为未开通）。
//   未配置任何可用通道时返回友好提示且不扣积分；上游调用失败自动退回积分。

const ALLOWED_ORIGIN = "https://jingouai.com";
const CODE_RE = /^[A-Z0-9]{6}$/;
const RATE_LIMIT_PER_HOUR = 10;
const CLAIM_RATE_LIMIT_PER_HOUR = 5;
const X_USER_RE = /^[A-Za-z0-9_]{1,15}$/;
const POINTS_FOLLOW_CLAIM = 10;
const POINTS_SUPPLY = 5;
const POINTS_USE_COST = 1;
const POINTS_CHAT_COST = 1;
const CHAT_RATE_LIMIT_PER_HOUR = 60;
const CHAT_MAX_MESSAGES = 12;
const CHAT_MAX_CONTENT_CHARS = 4000;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders() },
  });
}
function checkOrigin(request) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== ALLOWED_ORIGIN) return json({ ok: false, error: "来源不允许" }, 403);
  return null;
}
async function hashIp(ip) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip || "unknown"));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function checkRateLimit(db, ip) {
  const ipHash = await hashIp(ip);
  const windowHour = new Date().toISOString().slice(0, 13);
  const row = await db.prepare("SELECT count FROM rate_limit WHERE ip_hash = ? AND window_hour = ?").bind(ipHash, windowHour).first();
  if (row && row.count >= RATE_LIMIT_PER_HOUR) return false;
  await db.prepare("INSERT INTO rate_limit (ip_hash, window_hour, count) VALUES (?, ?, 1) ON CONFLICT(ip_hash, window_hour) DO UPDATE SET count = count + 1").bind(ipHash, windowHour).run();
  return true;
}
async function parseBody(request) {
  try { return await request.json(); } catch { return null; }
}

// 积分表自动建表：每次 API 调用先确保存在，部署后无需手动执行 SQL。
async function ensurePointsTables(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS points (username TEXT PRIMARY KEY, display_name TEXT NOT NULL, points INTEGER NOT NULL DEFAULT 0, claimed_follow INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS point_events (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, delta INTEGER NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_point_events_user ON point_events(username, created_at DESC)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS rate_limit_points (ip_hash TEXT NOT NULL, window_hour TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip_hash, window_hour))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS code_events (id INTEGER PRIMARY KEY AUTOINCREMENT, display_name TEXT, code_tail TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_code_events_time ON code_events(created_at DESC)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS rate_limit_chat (ip_hash TEXT NOT NULL, window_hour TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip_hash, window_hour))"),
  ]);
}
function normalizeUser(raw) {
  const display = String(raw || "").trim().replace(/^@+/, "");
  if (!X_USER_RE.test(display)) return null;
  return { username: display.toLowerCase(), display };
}
async function checkClaimRateLimit(db, ip) {
  const ipHash = await hashIp(ip);
  const windowHour = new Date().toISOString().slice(0, 13);
  const row = await db.prepare("SELECT count FROM rate_limit_points WHERE ip_hash = ? AND window_hour = ?").bind(ipHash, windowHour).first();
  if (row && row.count >= CLAIM_RATE_LIMIT_PER_HOUR) return false;
  await db.prepare("INSERT INTO rate_limit_points (ip_hash, window_hour, count) VALUES (?, ?, 1) ON CONFLICT(ip_hash, window_hour) DO UPDATE SET count = count + 1").bind(ipHash, windowHour).run();
  return true;
}
// 给用户加分（供码 +5 等）；用户不存在则建行。返回最新积分。
async function addPoints(env, user, delta, reason) {
  await env.DB.prepare("INSERT INTO points (username, display_name, points) VALUES (?, ?, ?) ON CONFLICT(username) DO UPDATE SET points = points + ?, updated_at = datetime('now')")
    .bind(user.username, user.display, delta, delta).run();
  await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, ?)").bind(user.username, delta, reason).run();
  const row = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(user.username).first();
  return row ? row.points : delta;
}

async function listCodes(env) {
  await env.DB.batch([
    env.DB.prepare("UPDATE codes SET status = 'expired', updated_at = datetime('now') WHERE status = 'available' AND created_at < datetime('now', '-3 days')"),
    env.DB.prepare("UPDATE codes SET status = 'used', updated_at = datetime('now') WHERE status = 'available' AND remaining <= 0"),
  ]);
  const { results } = await env.DB.prepare("SELECT code, remaining, created_at FROM codes WHERE status = 'available' AND remaining > 0 AND created_at >= datetime('now', '-3 days') ORDER BY created_at DESC LIMIT 100").all();
  return json({ ok: true, codes: results });
}

async function submitCode(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const code = String(body.code || "").trim().toUpperCase();
  const remaining = Number(body.remaining);
  if (!CODE_RE.test(code)) return json({ ok: false, error: "邀请码须为6位字母或数字" }, 400);
  if (!Number.isInteger(remaining) || remaining < 1 || remaining > 3) return json({ ok: false, error: "剩余次数须为1到3" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkRateLimit(env.DB, ip))) return json({ ok: false, error: "提交太频繁，请稍后再试" }, 429);
  const existing = await env.DB.prepare("SELECT id FROM codes WHERE code = ?").bind(code).first();
  if (existing) return json({ ok: false, error: "这个邀请码已在清单里" }, 409);
  await env.DB.prepare("INSERT INTO codes (code, remaining, status) VALUES (?, ?, 'available')").bind(code, remaining).run();
  // 积分闭环：供方填了 X 用户名，供码成功 +5 分
  let points = null;
  const supplier = normalizeUser(body.user);
  if (supplier) points = await addPoints(env, supplier, POINTS_SUPPLY, "supply_code");
  return json({ ok: true, code, remaining, points_added: supplier ? POINTS_SUPPLY : 0, points });
}

async function useCode(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const code = String(body.code || "").trim().toUpperCase();
  if (!CODE_RE.test(code)) return json({ ok: false, error: "邀请码格式错误" }, 400);
  const row = await env.DB.prepare("SELECT remaining, status FROM codes WHERE code = ?").bind(code).first();
  if (!row || row.status !== "available" || row.remaining <= 0) return json({ ok: false, error: "邀请码不可用或已用完" }, 404);
  const remaining = row.remaining - 1;
  const status = remaining <= 0 ? "used" : "available";
  await env.DB.prepare("UPDATE codes SET remaining = ?, status = ?, updated_at = datetime('now') WHERE code = ?").bind(remaining, status, code).run();
  const takerEarly = normalizeUser(body.user);
  await env.DB.prepare("INSERT INTO code_events (display_name, code_tail) VALUES (?, ?)").bind(takerEarly ? takerEarly.display : null, code.slice(-2)).run();
  // 积分闭环：领码人填了 X 用户名且有积分，扣 1 分优先领码；没分也能领，不设门槛
  let points = null, points_deducted = 0;
  const taker = normalizeUser(body.user);
  if (taker) {
    const upd = await env.DB.prepare("UPDATE points SET points = points - ?, updated_at = datetime('now') WHERE username = ? AND points >= ?")
      .bind(POINTS_USE_COST, taker.username, POINTS_USE_COST).run();
    if (upd.meta && upd.meta.changes > 0) {
      points_deducted = POINTS_USE_COST;
      await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, 'use_code')").bind(taker.username, -POINTS_USE_COST).run();
    }
    const prow = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(taker.username).first();
    points = prow ? prow.points : 0;
  }
  return json({ ok: true, code, remaining, status, points_deducted, points });
}

// GET /api/codes/recent：最近领码动态，用户名脱敏、只露码尾号。
function maskName(name) {
  if (!name) return "一位朋友";
  const n = String(name);
  if (n.length <= 2) return n[0] + "***";
  return n[0] + "***" + n[n.length - 1];
}
async function recentCodes(env) {
  const { results } = await env.DB.prepare("SELECT display_name, code_tail, created_at FROM code_events ORDER BY id DESC LIMIT 20").all();
  return json({ ok: true, recent: results.map((r) => ({ user: maskName(r.display_name), code_tail: r.code_tail, created_at: r.created_at })) });
}

// POST /api/points/claim {user}：关注 X 后自觉申报领 10 分，每用户名一次，IP 限流。
async function claimPoints(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "X 用户名须为 1-15 位字母、数字或下划线" }, 400);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkClaimRateLimit(env.DB, ip))) return json({ ok: false, error: "领取太频繁，请稍后再试" }, 429);
  const existing = await env.DB.prepare("SELECT points, claimed_follow FROM points WHERE username = ?").bind(user.username).first();
  if (existing && existing.claimed_follow) {
    return json({ ok: false, error: "这个用户名已经领过关注积分了", points: existing.points }, 409);
  }
  if (existing) {
    await env.DB.prepare("UPDATE points SET points = points + ?, claimed_follow = 1, updated_at = datetime('now') WHERE username = ? AND claimed_follow = 0")
      .bind(POINTS_FOLLOW_CLAIM, user.username).run();
  } else {
    await env.DB.prepare("INSERT INTO points (username, display_name, points, claimed_follow) VALUES (?, ?, ?, 1)")
      .bind(user.username, user.display, POINTS_FOLLOW_CLAIM).run();
  }
  await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, 'follow_claim')").bind(user.username, POINTS_FOLLOW_CLAIM).run();
  const row = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(user.username).first();
  return json({ ok: true, user: user.display, points_added: POINTS_FOLLOW_CLAIM, points: row ? row.points : POINTS_FOLLOW_CLAIM, note: "关注为自觉申报，未自动验证" });
}

// GET /api/points?user=xxx：查积分。GET /api/points/board：积分榜前 20。
async function getPoints(url, env) {
  const user = normalizeUser(url.searchParams.get("user"));
  if (!user) return json({ ok: false, error: "请提供有效的 X 用户名" }, 400);
  const row = await env.DB.prepare("SELECT display_name, points, claimed_follow FROM points WHERE username = ?").bind(user.username).first();
  if (!row) return json({ ok: true, user: user.display, points: 0, claimed_follow: false, exists: false });
  return json({ ok: true, user: row.display_name, points: row.points, claimed_follow: !!row.claimed_follow, exists: true });
}
async function pointsBoard(env) {
  const { results } = await env.DB.prepare("SELECT display_name AS user, points FROM points ORDER BY points DESC, updated_at ASC LIMIT 20").all();
  return json({ ok: true, board: results });
}


// ---------- 模型网关：积分换模型调用 ----------
// 通道配置只读 env，密钥永不下发前端、永不写日志。
function chatProviders(env) {
  const dots = {
    id: "dots",
    label: "小红书 Dots",
    apiKey: env.DOTS_API_KEY || "",
    baseUrl: (env.DOTS_BASE_URL || "https://note3-prev-api.askdiandian.com/v1").replace(/\/+$/, ""),
    model: env.DOTS_MODEL || "dots3-note-prev",
    authHeaders: (key) => ({ "api-key": key }),
  };
  const amd = {
    id: "amd",
    label: "AMD Token Factory",
    apiKey: env.AMD_API_KEY || "",
    baseUrl: (env.AMD_BASE_URL || "https://developer.amd.com.cn/radeon/api/v1").replace(/\/+$/, ""),
    model: env.AMD_MODEL || "",
    authHeaders: (key) => ({ Authorization: "Bearer " + key }),
  };
  for (const p of [dots, amd]) p.configured = Boolean(p.apiKey && p.model && p.baseUrl);
  return { dots, amd };
}

// GET /api/chat/status：只报通道是否开通，不泄露任何密钥信息。
function chatStatus(env) {
  const providers = chatProviders(env);
  return json({
    ok: true,
    cost: POINTS_CHAT_COST,
    providers: {
      dots: { label: providers.dots.label, model: providers.dots.model, configured: providers.dots.configured },
      amd: { label: providers.amd.label, model: providers.amd.model || null, configured: providers.amd.configured },
    },
  });
}

async function checkChatRateLimit(db, ip) {
  const ipHash = await hashIp(ip);
  const windowHour = new Date().toISOString().slice(0, 13);
  const row = await db.prepare("SELECT count FROM rate_limit_chat WHERE ip_hash = ? AND window_hour = ?").bind(ipHash, windowHour).first();
  if (row && row.count >= CHAT_RATE_LIMIT_PER_HOUR) return false;
  await db.prepare("INSERT INTO rate_limit_chat (ip_hash, window_hour, count) VALUES (?, ?, 1) ON CONFLICT(ip_hash, window_hour) DO UPDATE SET count = count + 1").bind(ipHash, windowHour).run();
  return true;
}

// 规范化对话消息：只收 user/assistant，截断条数与单条长度，防滥用与超长上下文烧额度。
function normalizeMessages(body) {
  let raw = [];
  if (Array.isArray(body.messages)) raw = body.messages;
  else if (typeof body.message === "string") raw = [{ role: "user", content: body.message }];
  const messages = [];
  for (const m of raw.slice(-CHAT_MAX_MESSAGES)) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const content = String(m.content || "").trim().slice(0, CHAT_MAX_CONTENT_CHARS);
    if (content) messages.push({ role: m.role, content });
  }
  if (!messages.length || messages[messages.length - 1].role !== "user") return null;
  return messages;
}

async function callProvider(provider, messages) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const resp = await fetch(provider.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...provider.authHeaders(provider.apiKey) },
      body: JSON.stringify({ model: provider.model, messages, stream: false }),
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error("upstream_" + resp.status);
    const data = await resp.json();
    const reply = data && data.choices && data.choices[0] && data.choices[0].message
      ? String(data.choices[0].message.content || "").trim() : "";
    if (!reply) throw new Error("upstream_empty");
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

// POST /api/chat {user, model: "auto"|"dots"|"amd", messages:[{role,content}]} 或 {user, message}
// 先确认有可用通道再扣分；扣分原子化（积分不足直接拒绝）；上游全失败退回积分。
async function chat(request, env) {
  const body = await parseBody(request);
  if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
  const user = normalizeUser(body.user);
  if (!user) return json({ ok: false, error: "请先填你的 X 用户名（1-15 位字母、数字或下划线）" }, 400);
  const messages = normalizeMessages(body);
  if (!messages) return json({ ok: false, error: "请输入要问的内容" }, 400);

  const providers = chatProviders(env);
  const wanted = String(body.model || "auto").toLowerCase();
  let candidates;
  if (wanted === "dots" || wanted === "amd") {
    if (!providers[wanted].configured) {
      return json({ ok: false, error: providers[wanted].label + " 通道还没开通，站长配置好密钥后就能用。先去邀请码页关注领积分、供码攒积分。", code: "provider_not_configured", provider: wanted }, 503);
    }
    candidates = [providers[wanted]];
  } else {
    candidates = [providers.dots, providers.amd].filter((p) => p.configured);
    if (!candidates.length) {
      return json({ ok: false, error: "模型通道还没开通，站长配置好免费模型密钥后就能用。先去邀请码页关注领积分、供码攒积分，开通后 1 积分聊一次。", code: "provider_not_configured" }, 503);
    }
  }

  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkChatRateLimit(env.DB, ip))) return json({ ok: false, error: "聊得太频繁了，请稍后再试" }, 429);

  // 原子扣分：积分 >= 1 才扣，扣不到说明积分不足（或用户名还没领过积分）。
  const deducted = await env.DB.prepare("UPDATE points SET points = points - ?, updated_at = datetime('now') WHERE username = ? AND points >= ?")
    .bind(POINTS_CHAT_COST, user.username, POINTS_CHAT_COST).run();
  if (!deducted.meta || deducted.meta.changes === 0) {
    const row = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(user.username).first();
    return json({ ok: false, error: "积分不足。关注 X 后去邀请码页填用户名领 10 分，供码再 +5 分，1 积分聊一次。", code: "insufficient_points", points: row ? row.points : 0 }, 402);
  }
  await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, 'chat')").bind(user.username, -POINTS_CHAT_COST).run();

  let lastError = null;
  for (const provider of candidates) {
    try {
      const reply = await callProvider(provider, messages);
      const row = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(user.username).first();
      return json({ ok: true, reply, provider: provider.id, provider_label: provider.label, model: provider.model, points_deducted: POINTS_CHAT_COST, points: row ? row.points : null });
    } catch (e) {
      lastError = e; // auto 模式继续试下一个通道；单通道模式直接走退款
    }
  }

  // 上游全失败：退回积分，不让用户白花。
  await env.DB.prepare("UPDATE points SET points = points + ?, updated_at = datetime('now') WHERE username = ?").bind(POINTS_CHAT_COST, user.username).run();
  await env.DB.prepare("INSERT INTO point_events (username, delta, reason) VALUES (?, ?, 'chat_refund')").bind(user.username, POINTS_CHAT_COST).run();
  const row = await env.DB.prepare("SELECT points FROM points WHERE username = ?").bind(user.username).first();
  return json({ ok: false, error: "模型暂时没响应，积分已退回，请稍后再试。", code: "upstream_failed", points_refunded: POINTS_CHAT_COST, points: row ? row.points : null }, 502);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
      const blocked = checkOrigin(request);
      if (blocked) return blocked;
      try {
        await ensurePointsTables(env);
        if (url.pathname === "/api/points/claim" && request.method === "POST") return await claimPoints(request, env);
        if (url.pathname === "/api/points" && request.method === "GET") return await getPoints(url, env);
        if (url.pathname === "/api/points/board" && request.method === "GET") return await pointsBoard(env);
        if (url.pathname === "/api/codes" && request.method === "GET") return await listCodes(env);
        if (url.pathname === "/api/codes" && request.method === "POST") return await submitCode(request, env);
        if (url.pathname === "/api/codes/use" && request.method === "POST") return await useCode(request, env);
        if (url.pathname === "/api/codes/recent" && request.method === "GET") return await recentCodes(env);
        if (url.pathname === "/api/chat/status" && request.method === "GET") return chatStatus(env);
        if (url.pathname === "/api/chat" && request.method === "POST") return await chat(request, env);
        return json({ ok: false, error: "接口不存在" }, 404);
      } catch {
        return json({ ok: false, error: "服务器错误，请稍后再试" }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
