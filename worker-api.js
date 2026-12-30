/**
 * 掘金AI实验室 邀请码集合后端（Cloudflare Worker + D1）
 *
 * 接口：
 *   GET  /api/codes      返回可用邀请码列表（status=available、remaining>0 且上架未超过48小时）
 *   POST /api/codes      提交邀请码 {code, remaining}，校验格式/次数/防重复/限流
 *   POST /api/codes/use  标记用掉一次 {code}，次数归零或上架超过48小时自动下架
 *
 * 底线：只存邀请码本身、剩余次数与时间；不存邮箱/密码/验证码。
 * CORS 只允许 https://jingouai.com。
 * 部署：Worker 绑定 D1，变量名 DB；先执行 schema.sql 建表。
 */

const ALLOWED_ORIGIN = "https://jingouai.com";
const CODE_RE = /^[A-Z0-9]{6}$/;
const RATE_LIMIT_PER_HOUR = 10; // 每 IP 每小时最多提交 10 次
const CODE_TTL_HOURS = 48; // 与 Muse 官方 48 小时兑换窗口对齐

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

// IP 只存 SHA-256 哈希，不存明文
async function hashIp(ip) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip || "unknown"));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function checkRateLimit(db, ip) {
  const ipHash = await hashIp(ip);
  const windowHour = new Date().toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const row = await db
    .prepare("SELECT count FROM rate_limit WHERE ip_hash = ? AND window_hour = ?")
    .bind(ipHash, windowHour)
    .first();
  if (row && row.count >= RATE_LIMIT_PER_HOUR) return false;
  await db
    .prepare(
      "INSERT INTO rate_limit (ip_hash, window_hour, count) VALUES (?, ?, 1) " +
        "ON CONFLICT(ip_hash, window_hour) DO UPDATE SET count = count + 1"
    )
    .bind(ipHash, windowHour)
    .run();
  return true;
}

async function listCodes(db) {
  await db.batch([
    db.prepare(
      "UPDATE codes SET status = 'expired', updated_at = datetime('now') " +
        "WHERE status = 'available' AND created_at < datetime('now', '-' || ? || ' hours')"
    ).bind(CODE_TTL_HOURS),
    db.prepare(
      "UPDATE codes SET status = 'used', updated_at = datetime('now') " +
        "WHERE status = 'available' AND remaining <= 0"
    ),
  ]);
  const { results } = await db
    .prepare(
      "SELECT code, remaining, created_at, updated_at FROM codes " +
        "WHERE status = 'available' AND remaining > 0 " +
        "AND created_at >= datetime('now', '-' || ? || ' hours') " +
        "ORDER BY created_at DESC LIMIT 100"
    )
    .bind(CODE_TTL_HOURS)
    .all();
  return json({ ok: true, codes: results });
}

async function submitCode(db, request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "请求格式错误" }, 400);
  }
  const code = String(body.code || "").trim().toUpperCase();
  const remaining = Number(body.remaining);

  if (!CODE_RE.test(code)) return json({ ok: false, error: "邀请码须为6位字母或数字" }, 400);
  if (!Number.isInteger(remaining) || remaining < 1 || remaining > 3)
    return json({ ok: false, error: "剩余次数须为1到3" }, 400);

  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await checkRateLimit(db, ip)))
    return json({ ok: false, error: "提交太频繁，请稍后再试" }, 429);

  const existing = await db.prepare("SELECT id FROM codes WHERE code = ?").bind(code).first();
  if (existing) return json({ ok: false, error: "这个邀请码已在清单里" }, 409);

  await db
    .prepare("INSERT INTO codes (code, remaining, status) VALUES (?, ?, 'available')")
    .bind(code, remaining)
    .run();
  return json({ ok: true, code, remaining });
}

async function useCode(db, request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "请求格式错误" }, 400);
  }
  const code = String(body.code || "").trim().toUpperCase();
  if (!CODE_RE.test(code)) return json({ ok: false, error: "邀请码格式错误" }, 400);

  const row = await db
    .prepare("SELECT remaining, status, created_at >= datetime('now', '-' || ? || ' hours') AS fresh FROM codes WHERE code = ?")
    .bind(CODE_TTL_HOURS, code)
    .first();
  if (!row || row.status !== "available" || row.remaining <= 0)
    return json({ ok: false, error: "邀请码不可用或已用完" }, 404);
  if (!row.fresh) {
    await db
      .prepare("UPDATE codes SET status = 'expired', updated_at = datetime('now') WHERE code = ? AND status = 'available'")
      .bind(code)
      .run();
    return json({ ok: false, error: "邀请码上架已超过48小时，已自动下架" }, 410);
  }

  const remaining = row.remaining - 1;
  const status = remaining <= 0 ? "used" : "available"; // 归零自动下架
  await db
    .prepare("UPDATE codes SET remaining = ?, status = ?, updated_at = datetime('now') WHERE code = ?")
    .bind(remaining, status, code)
    .run();
  return json({ ok: true, code, remaining, status });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });

    // 只接受本站来源的浏览器请求（无 Origin 的服务端请求放行便于自测）
    const origin = request.headers.get("Origin");
    if (origin && origin !== ALLOWED_ORIGIN)
      return json({ ok: false, error: "来源不允许" }, 403);

    try {
      if (url.pathname === "/api/codes" && request.method === "GET") return listCodes(env.DB);
      if (url.pathname === "/api/codes" && request.method === "POST") return submitCode(env.DB, request);
      if (url.pathname === "/api/codes/use" && request.method === "POST") return useCode(env.DB, request);
      return json({ ok: false, error: "接口不存在" }, 404);
    } catch (err) {
      return json({ ok: false, error: "服务器错误，请稍后再试" }, 500);
    }
  },
};
