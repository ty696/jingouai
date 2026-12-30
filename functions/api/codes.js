// GET /api/codes 列表；POST /api/codes 提交 {code, remaining}
import { CODE_RE, CODE_TTL_HOURS, checkOrigin, checkRateLimit, json, onRequestOptions, parseBody } from "./_shared.js";

export { onRequestOptions };

export async function onRequestGet({ request, env }) {
  const blocked = checkOrigin(request);
  if (blocked) return blocked;
  try {
    // 自动清除：上架超过48小时下架、用完下架
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE codes SET status = 'expired', updated_at = datetime('now') " +
          `WHERE status = 'available' AND created_at < datetime('now', '-' || ${CODE_TTL_HOURS} || ' hours')`
      ),
      env.DB.prepare(
        "UPDATE codes SET status = 'used', updated_at = datetime('now') " +
          "WHERE status = 'available' AND remaining <= 0"
      ),
    ]);
    const { results } = await env.DB
      .prepare(
        "SELECT code, remaining, created_at FROM codes " +
          "WHERE status = 'available' AND remaining > 0 " +
          `AND created_at >= datetime('now', '-' || ${CODE_TTL_HOURS} || ' hours') ` +
          "ORDER BY created_at DESC LIMIT 100"
      )
      .all();
    return json({ ok: true, codes: results });
  } catch {
    return json({ ok: false, error: "服务器错误，请稍后再试" }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  const blocked = checkOrigin(request);
  if (blocked) return blocked;
  try {
    const body = await parseBody(request);
    if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
    const code = String(body.code || "").trim().toUpperCase();
    const remaining = Number(body.remaining);
    if (!CODE_RE.test(code)) return json({ ok: false, error: "邀请码须为6位字母或数字" }, 400);
    if (!Number.isInteger(remaining) || remaining < 1 || remaining > 3)
      return json({ ok: false, error: "剩余次数须为1到3" }, 400);
    const ip = request.headers.get("CF-Connecting-IP") || "";
    if (!(await checkRateLimit(env.DB, ip)))
      return json({ ok: false, error: "提交太频繁，请稍后再试" }, 429);
    const existing = await env.DB.prepare("SELECT id FROM codes WHERE code = ?").bind(code).first();
    if (existing) return json({ ok: false, error: "这个邀请码已在清单里" }, 409);
    await env.DB
      .prepare("INSERT INTO codes (code, remaining, status) VALUES (?, ?, 'available')")
      .bind(code, remaining)
      .run();
    return json({ ok: true, code, remaining });
  } catch {
    return json({ ok: false, error: "服务器错误，请稍后再试" }, 500);
  }
}
