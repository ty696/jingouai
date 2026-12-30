// POST /api/codes/use 标记用掉一次 {code}，次数归零或上架超过48小时自动下架
import { CODE_RE, CODE_TTL_HOURS, checkOrigin, json, onRequestOptions, parseBody } from "../_shared.js";

export { onRequestOptions };

export async function onRequestPost({ request, env }) {
  const blocked = checkOrigin(request);
  if (blocked) return blocked;
  try {
    const body = await parseBody(request);
    if (!body) return json({ ok: false, error: "请求格式错误" }, 400);
    const code = String(body.code || "").trim().toUpperCase();
    if (!CODE_RE.test(code)) return json({ ok: false, error: "邀请码格式错误" }, 400);
    const row = await env.DB
      .prepare("SELECT remaining, status, created_at >= datetime('now', '-' || ? || ' hours') AS fresh FROM codes WHERE code = ?")
      .bind(CODE_TTL_HOURS, code)
      .first();
    if (!row || row.status !== "available" || row.remaining <= 0)
      return json({ ok: false, error: "邀请码不可用或已用完" }, 404);
    if (!row.fresh) {
      await env.DB
        .prepare("UPDATE codes SET status = 'expired', updated_at = datetime('now') WHERE code = ? AND status = 'available'")
        .bind(code)
        .run();
      return json({ ok: false, error: "邀请码上架已超过48小时，已自动下架" }, 410);
    }
    const remaining = row.remaining - 1;
    const status = remaining <= 0 ? "used" : "available";
    await env.DB
      .prepare("UPDATE codes SET remaining = ?, status = ?, updated_at = datetime('now') WHERE code = ?")
      .bind(remaining, status, code)
      .run();
    return json({ ok: true, code, remaining, status });
  } catch {
    return json({ ok: false, error: "服务器错误，请稍后再试" }, 500);
  }
}
