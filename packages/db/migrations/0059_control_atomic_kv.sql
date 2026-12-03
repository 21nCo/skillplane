-- skillplane:roles=combined,control
CREATE TABLE IF NOT EXISTS sf_kv (
  key TEXT COLLATE "C" PRIMARY KEY,
  value TEXT COLLATE "C" NOT NULL,
  expires_at BIGINT,
  cas_applied INTEGER NOT NULL DEFAULT 1
);
