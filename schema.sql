-- XS ROOT 网站结构化数据（D1 / SQLite）
-- 目的：把原先写 KV 的账号、封禁、失败计数等高频写入迁到 D1，避免 KV 每日 1000 次 put 限额

CREATE TABLE IF NOT EXISTS users (
  username          TEXT PRIMARY KEY,
  salt              TEXT,
  hash              TEXT,
  is_admin          INTEGER DEFAULT 0,
  is_super          INTEGER DEFAULT 0,
  is_test           INTEGER DEFAULT 0,
  banned            INTEGER DEFAULT 0,
  ban_reason        TEXT,
  banned_at         INTEGER,
  created           INTEGER,
  last_login        INTEGER,
  last_ip           TEXT,
  last_machine      TEXT,
  last_region       TEXT,
  last_request_ip   TEXT,
  last_request_at   INTEGER,
  last_verify_at    INTEGER,
  token             TEXT,
  token_expires     INTEGER
);

CREATE TABLE IF NOT EXISTS bans (
  kind     TEXT NOT NULL,          -- ip | mac
  value    TEXT NOT NULL,
  reason   TEXT,
  expires  INTEGER,
  created  INTEGER,
  PRIMARY KEY (kind, value)
);

CREATE TABLE IF NOT EXISTS fails (
  kind     TEXT NOT NULL,          -- ip | mac
  value    TEXT NOT NULL,
  count    INTEGER DEFAULT 0,
  updated  INTEGER,
  PRIMARY KEY (kind, value)
);

CREATE INDEX IF NOT EXISTS idx_users_token ON users(token);
