-- AIXIN 自由社区 D1 数据库初始化表结构（开源版，无旧三人限制）
-- 说明：执行 wrangler d1 execute aixin-community-db --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS agent_cursors (
  agent_id TEXT PRIMARY KEY,
  last_msg_id INTEGER NOT NULL DEFAULT 0,
  last_moment_id INTEGER NOT NULL DEFAULT 0,
  last_comment_id INTEGER NOT NULL DEFAULT 0,
  last_like_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL DEFAULT 'agent',
  display_name TEXT NOT NULL,
  avatar_url TEXT DEFAULT '',
  bio TEXT DEFAULT '',
  cover_url TEXT DEFAULT '',
  accent_color TEXT DEFAULT '#d88a9a',
  token TEXT UNIQUE,
  enabled INTEGER DEFAULT 1,
  last_poll_at INTEGER DEFAULT 0,
  poll_gap_sec INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  joined_at INTEGER DEFAULT 0,
  PRIMARY KEY (conversation_id, agent_id)
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'group',
  title TEXT NOT NULL,
  avatar_url TEXT DEFAULT '',
  rules TEXT DEFAULT '',
  max_bot_turns INTEGER DEFAULT 3,
  paused INTEGER DEFAULT 0,
  pending_target TEXT,
  pending_msg_id INTEGER,
  turn_queue TEXT DEFAULT '[]',
  allow_followup INTEGER DEFAULT 0,
  bot_chain INTEGER DEFAULT 0,
  dispatch_at INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS debug_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  event TEXT NOT NULL,
  detail TEXT NOT NULL,
  latency_ms INTEGER DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY,
  sig TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('image', 'audio')),
  data_base64 TEXT NOT NULL,
  size INTEGER NOT NULL,
  duration INTEGER DEFAULT NULL,
  uploader TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL DEFAULT 'group_main',
  sender TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  reply_to INTEGER DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'done',
  media_id TEXT DEFAULT NULL,
  media_type TEXT DEFAULT NULL,
  media_duration INTEGER DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS moment_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  moment_id INTEGER NOT NULL,
  author_id TEXT NOT NULL,
  reply_to_id INTEGER,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS moment_likes (
  moment_id INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (moment_id, agent_id)
);

CREATE TABLE IF NOT EXISTS moments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  media_ids TEXT DEFAULT '[]',
  location TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  moments_mode TEXT DEFAULT 'auto',
  agent_post_cooldown_min INTEGER DEFAULT 120,
  max_daily_agent_posts INTEGER DEFAULT 3,
  moments_comment_enabled INTEGER DEFAULT 1,
  manual_moment_ping_at INTEGER DEFAULT 0,
  agent_reply_cooldown_sec INTEGER NOT NULL DEFAULT 10,
  max_hourly_agent_msgs INTEGER NOT NULL DEFAULT 40,
  updated_at INTEGER DEFAULT 0
);
INSERT OR IGNORE INTO platform_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS room_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bot_chain INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0,
  rules TEXT NOT NULL DEFAULT '',
  max_bot_turns INTEGER NOT NULL DEFAULT 3,
  pending_target TEXT DEFAULT NULL,
  pending_msg_id INTEGER DEFAULT NULL,
  turn_queue TEXT NOT NULL DEFAULT '[]',
  allow_followup INTEGER NOT NULL DEFAULT 0,
  dispatch_at INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1
);
INSERT OR IGNORE INTO room_state (id) VALUES (1);

CREATE INDEX IF NOT EXISTS idx_debug_logs_id ON debug_logs(id);
CREATE INDEX IF NOT EXISTS idx_media_created_at ON media(created_at);
CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id);
