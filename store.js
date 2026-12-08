// Storage: PostgreSQL when DATABASE_URL is set (permanent), otherwise a local data.json file.
const fs = require("fs");
const path = require("path");

const HISTORY = 200;
const SNIPPET = 140;

const replyOf = (r) => r && { id: r.id, from: r.from, text: r.deleted ? "" : r.text.slice(0, SNIPPET), deleted: !!r.deleted };

function fileStore() {
  const file = path.join(__dirname, "data.json");
  let db = {};
  try { db = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  db.users ||= {}; db.convos ||= {}; db.nicks ||= {}; db.hidden ||= {}; db.cleared ||= {}; db.seq ||= 0;
  const byId = new Map();
  for (const [convo, list] of Object.entries(db.convos)) {
    for (const m of list) { if (!m.id) m.id = ++db.seq; byId.set(m.id, { convo, m }); }
  }
  let timer = null;
  const save = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      fs.writeFile(file, JSON.stringify(db), (e) => e && console.error("save failed", e.message));
    }, 200);
  };
  const out = (m) => ({
    id: m.id, from: m.from, to: m.to, text: m.deleted ? "" : m.text, time: m.time, deleted: !!m.deleted,
    reply: m.replyTo ? replyOf(byId.get(m.replyTo)?.m) || null : null,
  });
  return {
    kind: "file",
    async init() {},
    async getUser(key) { return db.users[key] || null; },
    async createUser(key, name, pass) { db.users[key] = { name, pass, about: "" }; save(); },
    async listUsers() { return Object.values(db.users).map((u) => ({ name: u.name, about: u.about || "" })); },
    async setAbout(key, about) { if (db.users[key]) { db.users[key].about = about; save(); } },
    async addMessage(convo, m) {
      const rec = { id: ++db.seq, from: m.from, to: m.to, text: m.text, time: m.time, replyTo: m.replyTo || null };
      const list = (db.convos[convo] ||= []);
      list.push(rec); byId.set(rec.id, { convo, m: rec });
      if (list.length > 2000) for (const old of list.splice(0, list.length - 2000)) byId.delete(old.id);
      save();
      return out(rec);
    },
    async getMessage(id) {
      const e = byId.get(Number(id));
      return e ? { ...out(e.m), convo: e.convo } : null;
    },
    async history(convo, owner) {
      const after = db.cleared[owner]?.[convo] || 0;
      const hidden = db.hidden[owner] || {};
      return (db.convos[convo] || []).filter((m) => m.id > after && !hidden[m.id]).slice(-HISTORY).map(out);
    },
    async deleteForEveryone(id) { const e = byId.get(Number(id)); if (e) { e.m.deleted = true; e.m.text = ""; save(); } },
    async hideMessage(owner, id) { (db.hidden[owner] ||= {})[Number(id)] = 1; save(); },
    async clearChat(owner, convo) {
      const list = db.convos[convo] || [];
      (db.cleared[owner] ||= {})[convo] = list.length ? list[list.length - 1].id : 0;
      save();
    },
    async getRead(owner, convo) { return (db.read ||= {})[owner]?.[convo] || 0; },
    async setRead(owner, convo, id) {
      const mine = ((db.read ||= {})[owner] ||= {});
      if (id > (mine[convo] || 0)) { mine[convo] = id; save(); }
    },
    async getNicknames(owner) { return { ...(db.nicks[owner] || {}) }; },
    async setNickname(owner, target, nickname) {
      const mine = (db.nicks[owner] ||= {});
      if (nickname) mine[target] = nickname; else delete mine[target];
      save();
    },
  };
}

function pgStore(url) {
  const { Pool } = require("pg");
  const host = (() => { try { return new URL(url).hostname; } catch { return ""; } })();
  const local = host === "localhost" || host === "127.0.0.1" || !host.includes(".");
  const pool = new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false } });
  const q = (text, params) => pool.query(text, params);
  const SELECT = `SELECT m.id, m.convo, m.sender, m.recipient, m.body, m.time, m.deleted, m.reply_to,
      r.sender AS r_sender, r.body AS r_body, r.deleted AS r_deleted
    FROM chat_messages m LEFT JOIN chat_messages r ON r.id = m.reply_to`;
  const out = (x) => ({
    id: Number(x.id), from: x.sender, to: x.recipient, text: x.deleted ? "" : x.body, time: Number(x.time), deleted: x.deleted,
    reply: x.reply_to && x.r_sender != null
      ? replyOf({ id: Number(x.reply_to), from: x.r_sender, text: x.r_body, deleted: x.r_deleted }) : null,
  });
  return {
    kind: "postgres",
    async init() {
      await q(`CREATE TABLE IF NOT EXISTS chat_users (
        key TEXT PRIMARY KEY, name TEXT NOT NULL, pass TEXT NOT NULL)`);
      await q(`ALTER TABLE chat_users ADD COLUMN IF NOT EXISTS about TEXT NOT NULL DEFAULT ''`);
      await q(`CREATE TABLE IF NOT EXISTS chat_messages (
        id BIGSERIAL PRIMARY KEY, convo TEXT NOT NULL, sender TEXT NOT NULL,
        recipient TEXT, body TEXT NOT NULL, time BIGINT NOT NULL)`);
      await q(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_to BIGINT`);
      await q(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS deleted BOOLEAN NOT NULL DEFAULT FALSE`);
      await q(`CREATE INDEX IF NOT EXISTS chat_messages_convo ON chat_messages (convo, id)`);
      await q(`CREATE TABLE IF NOT EXISTS chat_nicknames (
        owner TEXT NOT NULL, target TEXT NOT NULL, nickname TEXT NOT NULL, PRIMARY KEY (owner, target))`);
      await q(`CREATE TABLE IF NOT EXISTS chat_hidden (
        owner TEXT NOT NULL, msg_id BIGINT NOT NULL, PRIMARY KEY (owner, msg_id))`);
      await q(`CREATE TABLE IF NOT EXISTS chat_read (
        owner TEXT NOT NULL, convo TEXT NOT NULL, last_id BIGINT NOT NULL, PRIMARY KEY (owner, convo))`);
      await q(`CREATE TABLE IF NOT EXISTS chat_cleared (
        owner TEXT NOT NULL, convo TEXT NOT NULL, before_id BIGINT NOT NULL, PRIMARY KEY (owner, convo))`);
    },
    async getUser(key) {
      return (await q("SELECT name, pass, about FROM chat_users WHERE key = $1", [key])).rows[0] || null;
    },
    async createUser(key, name, pass) {
      await q("INSERT INTO chat_users (key, name, pass) VALUES ($1, $2, $3)", [key, name, pass]);
    },
    async listUsers() { return (await q("SELECT name, about FROM chat_users")).rows; },
    async setAbout(key, about) { await q("UPDATE chat_users SET about = $2 WHERE key = $1", [key, about]); },
    async addMessage(convo, m) {
      const r = await q(
        `INSERT INTO chat_messages (convo, sender, recipient, body, time, reply_to)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [convo, m.from, m.to, m.text, m.time, m.replyTo || null]);
      return this.getMessage(r.rows[0].id);
    },
    async getMessage(id) {
      if (!Number.isSafeInteger(Number(id))) return null;
      const x = (await q(`${SELECT} WHERE m.id = $1`, [Number(id)])).rows[0];
      return x ? { ...out(x), convo: x.convo } : null;
    },
    async history(convo, owner) {
      const r = await q(
        `${SELECT} WHERE m.convo = $1
           AND m.id > COALESCE((SELECT before_id FROM chat_cleared WHERE owner = $2 AND convo = $1), 0)
           AND NOT EXISTS (SELECT 1 FROM chat_hidden h WHERE h.owner = $2 AND h.msg_id = m.id)
         ORDER BY m.id DESC LIMIT ${HISTORY}`, [convo, owner]);
      return r.rows.reverse().map(out);
    },
    async deleteForEveryone(id) { await q("UPDATE chat_messages SET deleted = TRUE, body = '' WHERE id = $1", [Number(id)]); },
    async hideMessage(owner, id) {
      await q("INSERT INTO chat_hidden (owner, msg_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [owner, Number(id)]);
    },
    async clearChat(owner, convo) {
      await q(
        `INSERT INTO chat_cleared (owner, convo, before_id)
         VALUES ($1, $2, COALESCE((SELECT MAX(id) FROM chat_messages WHERE convo = $2), 0))
         ON CONFLICT (owner, convo) DO UPDATE SET before_id = EXCLUDED.before_id`, [owner, convo]);
    },
    async getRead(owner, convo) {
      const r = await q("SELECT last_id FROM chat_read WHERE owner = $1 AND convo = $2", [owner, convo]);
      return r.rows[0] ? Number(r.rows[0].last_id) : 0;
    },
    async setRead(owner, convo, id) {
      await q(
        `INSERT INTO chat_read (owner, convo, last_id) VALUES ($1, $2, $3)
         ON CONFLICT (owner, convo) DO UPDATE SET last_id = GREATEST(chat_read.last_id, EXCLUDED.last_id)`,
        [owner, convo, id]);
    },
    async getNicknames(owner) {
      const r = await q("SELECT target, nickname FROM chat_nicknames WHERE owner = $1", [owner]);
      return Object.fromEntries(r.rows.map((x) => [x.target, x.nickname]));
    },
    async setNickname(owner, target, nickname) {
      if (nickname) {
        await q(
          `INSERT INTO chat_nicknames (owner, target, nickname) VALUES ($1, $2, $3)
           ON CONFLICT (owner, target) DO UPDATE SET nickname = EXCLUDED.nickname`, [owner, target, nickname]);
      } else {
        await q("DELETE FROM chat_nicknames WHERE owner = $1 AND target = $2", [owner, target]);
      }
    },
  };
}

module.exports = process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : fileStore();
