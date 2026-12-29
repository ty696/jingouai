CREATE TABLE IF NOT EXISTS codes (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, remaining INTEGER NOT NULL DEFAULT 3, status TEXT NOT NULL DEFAULT 'available', created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_codes_status ON codes(status, created_at DESC);
CREATE TABLE IF NOT EXISTS rate_limit (ip_hash TEXT NOT NULL, window_hour TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip_hash, window_hour));
INSERT OR IGNORE INTO codes (code, remaining) VALUES ('19PX6X', 3);
CREATE TABLE IF NOT EXISTS points (username TEXT PRIMARY KEY, display_name TEXT NOT NULL, points INTEGER NOT NULL DEFAULT 0, claimed_follow INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS point_events (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, delta INTEGER NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_point_events_user ON point_events(username, created_at DESC);
CREATE TABLE IF NOT EXISTS rate_limit_points (ip_hash TEXT NOT NULL, window_hour TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip_hash, window_hour));
