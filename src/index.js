// 掘金AI实验室 Workers 入口：静态资产 + 邀请码 API + 积分闭环（D1 env.DB）
// 只存邀请码、剩余次数、X 用户名与积分；不存邮箱/密码/验证码。CORS 只允许 https://jingouai.com。
// 积分规则：关注 X 自觉申报领 10 分（每用户名一次）；供码 +5 分；领码有分扣 1 分（没分不设门槛）。
// 说明：无法自动验证是否真关注，靠自觉申报，如实标注，不装作已验证。

const ALLOWED_ORIGIN = "https://jingouai.com";
const CODE_RE = /^[A-Z0-9]{6}$/;
const RATE_LIMIT_PER_HOUR = 10;
const CLAIM_RATE_LIMIT_PER_HOUR = 5;
const X_USER_RE = /^[A-Za-z0-9_]{1,15}$/;
const POINTS_FOLLOW_CLAIM = 10;
const POINTS_SUPPLY = 5;
const POINTS_USE_COST = 1;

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
        return json({ ok: false, error: "接口不存在" }, 404);
      } catch {
        return json({ ok: false, error: "服务器错误，请稍后再试" }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
