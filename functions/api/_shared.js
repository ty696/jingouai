// 掘金AI实验室 邀请码集合后端共享逻辑（Cloudflare Pages Functions + D1）
// 只存邀请码本身、剩余次数与时间；不存邮箱/密码/验证码。CORS 只允许 https://jingouai.com。
// 部署：Pages 项目设置绑定 D1 数据库 jingouai-codes，变量名 DB；先执行 schema.sql 建表。

export const ALLOWED_ORIGIN = "https://jingouai.com";
export const CODE_RE = /^[A-Z0-9]{6}$/;
export const CODE_TTL_HOURS = 48; // 与 Muse 官方 48 小时兑换窗口对齐
const RATE_LIMIT_PER_HOUR = 10;

export function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders() },
  });
}

// 返回 null 表示来源允许，否则返回 403 响应（无 Origin 放行便于自测）
export function checkOrigin(request) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== ALLOWED_ORIGIN) return json({ ok: false, error: "来源不允许" }, 403);
  return null;
}

export function onRequestOptions() {
  return new Response(null, { headers: corsHeaders() });
}

// IP 只存 SHA-256 哈希，不存明文
async function hashIp(ip) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip || "unknown"));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function checkRateLimit(db, ip) {
  const ipHash = await hashIp(ip);
  const windowHour = new Date().toISOString().slice(0, 13);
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

export async function parseBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}
