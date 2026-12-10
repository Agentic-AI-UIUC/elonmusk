import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';

fs.mkdirSync(path.dirname(cfg.dbPath), { recursive: true });
export const db = new DatabaseSync(cfg.dbPath);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT,
  type INTEGER,
  parent_id TEXT,            -- category for channels, parent channel for threads
  is_thread INTEGER DEFAULT 0,
  is_private INTEGER DEFAULT 0,
  backfill_done INTEGER DEFAULT 0,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  parent_id TEXT,            -- parent channel when channel_id is a thread
  thread_private INTEGER DEFAULT 0,
  channel_name TEXT,
  author_id TEXT,
  author_name TEXT,
  author_bot INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  content TEXT,
  reply_to TEXT,
  pinned INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_msg_chan_time ON messages(channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_parent_time ON messages(parent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_time ON messages(created_at);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content, author_name, channel_name,
  content='messages', content_rowid='rowid',
  tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content, author_name, channel_name)
  VALUES (new.rowid, new.content, new.author_name, new.channel_name);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content, author_name, channel_name)
  VALUES ('delete', old.rowid, old.content, old.author_name, old.channel_name);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content, author_name, channel_name)
  VALUES ('delete', old.rowid, old.content, old.author_name, old.channel_name);
  INSERT INTO messages_fts(rowid, content, author_name, channel_name)
  VALUES (new.rowid, new.content, new.author_name, new.channel_name);
END;

CREATE TABLE IF NOT EXISTS facts (
  key TEXT PRIMARY KEY, value TEXT NOT NULL, set_by TEXT, updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS commitments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_by TEXT, created_by_name TEXT,
  channel_id TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | sending | sent | failed | cancelled
  attempts INTEGER DEFAULT 0,
  sent_message_id TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_commit_due ON commitments(status, due_at);

CREATE TABLE IF NOT EXISTS summaries (
  channel_id TEXT NOT NULL, day TEXT NOT NULL, summary TEXT NOT NULL, msg_count INTEGER, created_at INTEGER,
  PRIMARY KEY (channel_id, day)
);

CREATE TABLE IF NOT EXISTS user_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, note TEXT NOT NULL, created_at INTEGER
);

CREATE TABLE IF NOT EXISTS usage_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER, day TEXT, user_id TEXT, user_name TEXT, channel_id TEXT,
  question TEXT, answer TEXT, tools TEXT, model TEXT,
  tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0, latency_ms INTEGER, ok INTEGER
);
CREATE INDEX IF NOT EXISTS idx_usage_day ON usage_log(day, user_id);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
`);

// Migrations for columns added after the first schema.
const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
if (!cols('facts').includes('scope')) db.exec("ALTER TABLE facts ADD COLUMN scope TEXT NOT NULL DEFAULT 'mts'"); // 'public' | 'mts' | 'private'
// Where a fact or note came from: 'private' facts and every note are only used where that channel's readers already are.
if (!cols('facts').includes('source_channel_id')) db.exec('ALTER TABLE facts ADD COLUMN source_channel_id TEXT');
if (!cols('user_notes').includes('channel_id')) db.exec('ALTER TABLE user_notes ADD COLUMN channel_id TEXT');
// Layered answers (Dec 10, 2026): the router's pick, main-model cached tokens, total cost over every layer in USD,
// and a JSON record of each layer's model, tokens, cache hits, time and cost plus the fact-check verdict.
{
  const u = cols('usage_log');
  if (!u.includes('route')) db.exec('ALTER TABLE usage_log ADD COLUMN route TEXT');
  if (!u.includes('tokens_cached')) db.exec('ALTER TABLE usage_log ADD COLUMN tokens_cached INTEGER DEFAULT 0');
  if (!u.includes('cost_usd')) db.exec('ALTER TABLE usage_log ADD COLUMN cost_usd REAL DEFAULT 0');
  if (!u.includes('layers')) db.exec('ALTER TABLE usage_log ADD COLUMN layers TEXT');
}

const stmtCache = new Map();
export function q(sql) {
  let s = stmtCache.get(sql);
  if (!s) { s = db.prepare(sql); stmtCache.set(sql, s); }
  return s;
}

export function getSetting(key, def = null) {
  const r = q('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? r.value : def;
}
export function setSetting(key, value) {
  if (value === null || value === undefined) q('DELETE FROM settings WHERE key = ?').run(key);
  else q('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

export function upsertMessage(m) {
  q(`INSERT INTO messages (id, channel_id, parent_id, thread_private, channel_name, author_id, author_name, author_bot,
       created_at, edited_at, content, reply_to, pinned)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       channel_name = excluded.channel_name, author_name = excluded.author_name,
       edited_at = excluded.edited_at, content = excluded.content, pinned = excluded.pinned`)
    .run(m.id, m.channel_id, m.parent_id ?? null, m.thread_private ? 1 : 0, m.channel_name ?? null,
      m.author_id ?? null, m.author_name ?? null, m.author_bot ? 1 : 0, m.created_at, m.edited_at ?? null,
      m.content ?? '', m.reply_to ?? null, m.pinned ? 1 : 0);
}

export function upsertChannel(c) {
  q(`INSERT INTO channels (id, name, type, parent_id, is_thread, is_private, updated_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, type = excluded.type, parent_id = excluded.parent_id,
       is_thread = excluded.is_thread, is_private = excluded.is_private, updated_at = excluded.updated_at`)
    .run(c.id, c.name, c.type, c.parent_id ?? null, c.is_thread ? 1 : 0, c.is_private ? 1 : 0, Date.now());
}

export function deleteMessage(id) { q('DELETE FROM messages WHERE id = ?').run(id); }
