-- Cloudflare D1 (SQLite) schema for permanent Christmas wishes
CREATE TABLE IF NOT EXISTS wishes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  msg TEXT NOT NULL,
  theme TEXT NOT NULL DEFAULT 'classic',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_wishes_code ON wishes(code);
CREATE INDEX IF NOT EXISTS idx_wishes_name_key ON wishes(name_key);

-- Optional lightweight write-rate tracking (prevents accidental spam)
CREATE TABLE IF NOT EXISTS rate_limits (
  ip_hash TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
