// PostgreSQL storage. DATABASE_URL is required: every feature is backed by real tables and constraints.
const { Pool } = require("pg");

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Add your PostgreSQL connection string as the DATABASE_URL environment variable.");
  process.exit(1);
}
const host = (() => { try { return new URL(url).hostname; } catch { return ""; } })();
const local = host === "localhost" || host === "127.0.0.1" || !host.includes(".");
const pool = new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, max: 8 });
pool.on("error", (e) => console.error("database connection error:", e.message));

const q = (text, params) => pool.query(text, params);

// Run several statements as one all-or-nothing transaction.
async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn((text, params) => c.query(text, params));
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally { c.release(); }
}

async function init(skeleton) {
  const now = Date.now();
  // ---- users (key = lowercase username, the primary key, so usernames are unique in the database itself)
  await q(`CREATE TABLE IF NOT EXISTS chat_users (key TEXT PRIMARY KEY, name TEXT NOT NULL, pass TEXT NOT NULL)`);
  for (const col of [
    "about TEXT NOT NULL DEFAULT ''", "first_name TEXT", "last_name TEXT", "display_name TEXT",
    "skel TEXT", "role TEXT NOT NULL DEFAULT 'user'", `created_at BIGINT NOT NULL DEFAULT ${now}`,
    "last_seen BIGINT NOT NULL DEFAULT 0", "banned BOOLEAN NOT NULL DEFAULT FALSE",
    "suspended_until BIGINT NOT NULL DEFAULT 0", "restricted_until BIGINT NOT NULL DEFAULT 0",
    "name_status TEXT NOT NULL DEFAULT 'ok'", "must_rename BOOLEAN NOT NULL DEFAULT FALSE",
    "verified BOOLEAN NOT NULL DEFAULT FALSE", "sv INTEGER NOT NULL DEFAULT 0",
    "ann_seen BIGINT NOT NULL DEFAULT 0", "color INTEGER NOT NULL DEFAULT 0",
  ]) await q(`ALTER TABLE chat_users ADD COLUMN IF NOT EXISTS ${col}`);
  await q(`UPDATE chat_users SET display_name = name WHERE display_name IS NULL`);
  await q(`CREATE UNIQUE INDEX IF NOT EXISTS chat_users_skel ON chat_users (skel)`); // blocks look-alike usernames
  await q(`DO $$ BEGIN
    ALTER TABLE chat_users ADD CONSTRAINT chat_users_role_ck CHECK (role IN ('user','support','moderator','super'));
  EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  for (const u of (await q(`SELECT key FROM chat_users WHERE skel IS NULL`)).rows) {
    await q(`UPDATE chat_users SET skel = $2 WHERE key = $1`, [u.key, skeleton(u.key)]).catch(() => {});
  }

  // ---- messages
  await q(`CREATE TABLE IF NOT EXISTS chat_messages (
    id BIGSERIAL PRIMARY KEY, convo TEXT NOT NULL, sender TEXT NOT NULL,
    recipient TEXT, body TEXT NOT NULL, time BIGINT NOT NULL)`);
  await q(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_to BIGINT`);
  await q(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS deleted BOOLEAN NOT NULL DEFAULT FALSE`);
  await q(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS gone BOOLEAN NOT NULL DEFAULT FALSE`); // cleared by an administrator
  await q(`CREATE INDEX IF NOT EXISTS chat_messages_convo ON chat_messages (convo, id)`);
  // kind: text | image | gif | sticker.  media_url: a GIF chosen from the GIF search (hosted by GIPHY).
  await q(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'text'`);
  await q(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS media_url TEXT`);
  // Uploaded photos and GIFs live in the database, tied to their message (deleted together with it).
  await q(`CREATE TABLE IF NOT EXISTS chat_media (
    msg_id BIGINT PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
    mime TEXT NOT NULL, data BYTEA NOT NULL, w INTEGER NOT NULL DEFAULT 0, h INTEGER NOT NULL DEFAULT 0)`);

  // ---- private conversations: exactly two participant columns, so a third person is impossible by design
  await q(`CREATE TABLE IF NOT EXISTS chat_convos (
    id TEXT PRIMARY KEY,
    a_key TEXT NOT NULL REFERENCES chat_users(key) ON DELETE CASCADE,
    b_key TEXT NOT NULL REFERENCES chat_users(key) ON DELETE CASCADE,
    created_by TEXT NOT NULL REFERENCES chat_users(key) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','active')),
    shadow BOOLEAN NOT NULL DEFAULT FALSE,
    CHECK (a_key <> b_key),
    CHECK (id = 'dm:' || a_key || '|' || b_key))`);
  await q(`CREATE INDEX IF NOT EXISTS chat_convos_a ON chat_convos (a_key)`);
  await q(`CREATE INDEX IF NOT EXISTS chat_convos_b ON chat_convos (b_key)`);
  // Private chats that existed before this update keep working.
  await q(`INSERT INTO chat_convos (id, a_key, b_key, created_by, created_at, status)
    SELECT DISTINCT m.convo, split_part(substr(m.convo, 4), '|', 1), split_part(substr(m.convo, 4), '|', 2),
           split_part(substr(m.convo, 4), '|', 1), 0, 'active'
    FROM chat_messages m
    WHERE m.convo LIKE 'dm:%'
      AND EXISTS (SELECT 1 FROM chat_users WHERE key = split_part(substr(m.convo, 4), '|', 1))
      AND EXISTS (SELECT 1 FROM chat_users WHERE key = split_part(substr(m.convo, 4), '|', 2))
      AND split_part(substr(m.convo, 4), '|', 1) <> split_part(substr(m.convo, 4), '|', 2)
    ON CONFLICT DO NOTHING`);

  await q(`CREATE TABLE IF NOT EXISTS chat_invites (
    token TEXT PRIMARY KEY,
    creator TEXT NOT NULL REFERENCES chat_users(key) ON DELETE CASCADE,
    created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL DEFAULT 0,
    revoked BOOLEAN NOT NULL DEFAULT FALSE,
    used_by TEXT REFERENCES chat_users(key) ON DELETE SET NULL, used_at BIGINT)`);

  // ---- per-user state
  await q(`CREATE TABLE IF NOT EXISTS chat_nicknames (
    owner TEXT NOT NULL, target TEXT NOT NULL, nickname TEXT NOT NULL, PRIMARY KEY (owner, target))`);
  await q(`CREATE TABLE IF NOT EXISTS chat_hidden (
    owner TEXT NOT NULL, msg_id BIGINT NOT NULL, PRIMARY KEY (owner, msg_id))`);
  await q(`CREATE TABLE IF NOT EXISTS chat_cleared (
    owner TEXT NOT NULL, convo TEXT NOT NULL, before_id BIGINT NOT NULL, PRIMARY KEY (owner, convo))`);
  await q(`CREATE TABLE IF NOT EXISTS chat_read (
    owner TEXT NOT NULL, convo TEXT NOT NULL, last_id BIGINT NOT NULL, PRIMARY KEY (owner, convo))`);
  await q(`ALTER TABLE chat_read ADD COLUMN IF NOT EXISTS delivered_id BIGINT NOT NULL DEFAULT 0`);
  await q(`CREATE TABLE IF NOT EXISTS chat_archived (
    owner TEXT NOT NULL REFERENCES chat_users(key) ON DELETE CASCADE,
    convo TEXT NOT NULL REFERENCES chat_convos(id) ON DELETE CASCADE, PRIMARY KEY (owner, convo))`);
  await q(`CREATE TABLE IF NOT EXISTS chat_blocks (
    blocker TEXT NOT NULL REFERENCES chat_users(key) ON DELETE CASCADE,
    blocked TEXT NOT NULL REFERENCES chat_users(key) ON DELETE CASCADE,
    time BIGINT NOT NULL, PRIMARY KEY (blocker, blocked), CHECK (blocker <> blocked))`);
  await q(`CREATE TABLE IF NOT EXISTS chat_pins (
    msg_id BIGINT PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
    convo TEXT NOT NULL REFERENCES chat_convos(id) ON DELETE CASCADE,
    pinned_by TEXT NOT NULL REFERENCES chat_users(key) ON DELETE CASCADE, time BIGINT NOT NULL)`);

  // ---- moderation, enforcement, reports, announcements, audit
  await q(`CREATE TABLE IF NOT EXISTS chat_moderation (
    id BIGSERIAL PRIMARY KEY, user_key TEXT, field TEXT NOT NULL, value TEXT NOT NULL,
    verdict TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', time BIGINT NOT NULL,
    reviewed_by TEXT, review TEXT, review_time BIGINT)`);
  await q(`CREATE TABLE IF NOT EXISTS chat_modwords (
    word TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('block','allow')), added_by TEXT, time BIGINT NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS chat_enforcements (
    id BIGSERIAL PRIMARY KEY,
    user_key TEXT NOT NULL REFERENCES chat_users(key) ON DELETE CASCADE,
    admin_key TEXT NOT NULL, type TEXT NOT NULL, reason TEXT NOT NULL,
    time BIGINT NOT NULL, until BIGINT NOT NULL DEFAULT 0, acked BOOLEAN NOT NULL DEFAULT FALSE)`);
  await q(`CREATE INDEX IF NOT EXISTS chat_enforcements_user ON chat_enforcements (user_key, id)`);
  await q(`CREATE TABLE IF NOT EXISTS chat_reports (
    id BIGSERIAL PRIMARY KEY,
    reporter TEXT NOT NULL REFERENCES chat_users(key) ON DELETE CASCADE,
    target TEXT NOT NULL REFERENCES chat_users(key) ON DELETE CASCADE,
    reason TEXT NOT NULL, time BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
    resolved_by TEXT, note TEXT, resolved_at BIGINT)`);
  await q(`CREATE TABLE IF NOT EXISTS chat_announcements (
    id BIGSERIAL PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
    audience TEXT NOT NULL DEFAULT 'all' CHECK (audience IN ('all','members','staff')),
    pinned BOOLEAN NOT NULL DEFAULT FALSE, expires_at BIGINT NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS chat_audit (
    id BIGSERIAL PRIMARY KEY, admin_key TEXT NOT NULL, action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '', time BIGINT NOT NULL)`);
}

module.exports = { q, tx, init };
