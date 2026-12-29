-- 掘金AI实验室 邀请码集合 数据库建表语句（Cloudflare D1 / SQLite）
-- 只存邀请码本身、剩余次数与时间，不存邮箱/密码/验证码等任何个人信息。
-- 在 Cloudflare 控制台 D1 数据库 jingouai-codes 的 Console 里整段执行一次即可。

CREATE TABLE IF NOT EXISTS codes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT    NOT NULL UNIQUE,              -- 邀请码（6位字母数字，大写存储）
  remaining   INTEGER NOT NULL DEFAULT 3,           -- 剩余可用次数 1-3
  status      TEXT    NOT NULL DEFAULT 'available', -- available / used / expired
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_codes_status ON codes(status, created_at DESC);

-- 简单限流表：按 IP + 小时窗口计数防刷（IP 只存哈希，不存明文）
CREATE TABLE IF NOT EXISTS rate_limit (
  ip_hash     TEXT    NOT NULL,
  window_hour TEXT    NOT NULL,                     -- 形如 2026-12-29T16
  count       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip_hash, window_hour)
);
