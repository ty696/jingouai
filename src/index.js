// 掘金AI实验室 Workers 入口：静态资产 + 邀请码 API（D1 env.DB）
// 只存邀请码本身、剩余次数与时间；不存邮箱/密码/验证码。CORS 只允许 https://jingouai.com。

const ALLOWED_ORIGIN = "https://jingouai.com";
const CODE_RE = /^[A-Z0-9]{6}$/;
const RATE_LIMIT_PER_HOUR = 10;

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
  return json({ ok: true, code, remaining });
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
  return json({ ok: true, code, remaining, status });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
      const blocked = checkOrigin(request);
      if (blocked) return blocked;
      try {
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
