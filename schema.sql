CREATE TABLE IF NOT EXISTS codes (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, remaining INTEGER NOT NULL DEFAULT 3, status TEXT NOT NULL DEFAULT 'available', created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_codes_status ON codes(status, created_at DESC);
CREATE TABLE IF NOT EXISTS rate_limit (ip_hash TEXT NOT NULL, window_hour TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip_hash, window_hour));
INSERT OR IGNORE INTO codes (code, remaining) VALUES ('19PX6X', 3);
