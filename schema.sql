CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT DEFAULT '#0A84FF',
  icon_url TEXT, app_store_url TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, platform TEXT NOT NULL,
  account_id TEXT NOT NULL, username TEXT, display_name TEXT, avatar TEXT,
  access_token TEXT, refresh_token TEXT, expires_at INTEGER,
  meta TEXT DEFAULT '{}', created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_channels_acct ON channels(project_id, platform, account_id);
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, text TEXT DEFAULT '',
  media TEXT DEFAULT '[]', options TEXT DEFAULT '{}',
  scheduled_at INTEGER, status TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_posts_due ON posts(status, scheduled_at);
CREATE TABLE IF NOT EXISTS post_targets (
  id TEXT PRIMARY KEY, post_id TEXT NOT NULL, channel_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', state TEXT DEFAULT '{}',
  external_id TEXT, url TEXT, error TEXT, published_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_targets_post ON post_targets(post_id);
CREATE INDEX IF NOT EXISTS idx_targets_status ON post_targets(status);
CREATE TABLE IF NOT EXISTS media (
  key TEXT PRIMARY KEY, type TEXT NOT NULL, mime TEXT, size INTEGER,
  name TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY, platform TEXT, project_id TEXT, verifier TEXT, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS stats (
  id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, captured_at INTEGER NOT NULL,
  followers INTEGER, data TEXT DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_stats_ch ON stats(channel_id, captured_at);
