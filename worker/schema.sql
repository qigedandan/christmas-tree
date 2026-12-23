-- Cloudflare D1 (SQLite) schema for multi-envelope Christmas Wishes app
CREATE TABLE IF NOT EXISTS envelopes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  recipient TEXT NOT NULL,
  recipient_key TEXT NOT NULL,
  sender TEXT NOT NULL DEFAULT '匿名好友',
  sender_key TEXT NOT NULL,
  msg TEXT NOT NULL,
  theme TEXT NOT NULL DEFAULT 'classic',
  badge TEXT NOT NULL DEFAULT '🎄',
  opened_count INTEGER NOT NULL DEFAULT 0,
  likes INTEGER NOT NULL DEFAULT 0,
  reply TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_env_code ON envelopes(code);
CREATE INDEX IF NOT EXISTS idx_env_recipient_key ON envelopes(recipient_key);
CREATE INDEX IF NOT EXISTS idx_env_pair ON envelopes(recipient_key, sender_key);

-- Legacy compatibility table
CREATE TABLE IF NOT EXISTS wishes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  msg TEXT NOT NULL,
  theme TEXT NOT NULL DEFAULT 'classic',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS rate_limits (
  ip_hash TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
