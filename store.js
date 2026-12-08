// Storage: PostgreSQL when DATABASE_URL is set (permanent), otherwise a local data.json file.
const fs = require("fs");
const path = require("path");

const HISTORY = 200;

function fileStore() {
  const file = path.join(__dirname, "data.json");
  let db = { users: {}, convos: {} };
  try { db = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  let timer = null;
  const save = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      fs.writeFile(file, JSON.stringify(db), (e) => e && console.error("save failed", e.message));
    }, 200);
  };
  return {
    kind: "file",
    async init() {},
    async getUser(key) { return db.users[key] || null; },
    async createUser(key, name, pass) { db.users[key] = { name, pass }; save(); },
    async listUsers() { return Object.values(db.users).map((u) => u.name); },
    async addMessage(convo, m) {
      const list = (db.convos[convo] ||= []);
      list.push(m);
      if (list.length > 2000) list.splice(0, list.length - 2000);
      save();
    },
    async history(convo) { return (db.convos[convo] || []).slice(-HISTORY); },
    async getNicknames(owner) { return { ...((db.nicks ||= {})[owner] || {}) }; },
    async setNickname(owner, target, nickname) {
      const mine = ((db.nicks ||= {})[owner] ||= {});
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
  return {
    kind: "postgres",
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS chat_users (
        key TEXT PRIMARY KEY, name TEXT NOT NULL, pass TEXT NOT NULL)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS chat_messages (
        id BIGSERIAL PRIMARY KEY, convo TEXT NOT NULL, sender TEXT NOT NULL,
        recipient TEXT, body TEXT NOT NULL, time BIGINT NOT NULL)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS chat_nicknames (
        owner TEXT NOT NULL, target TEXT NOT NULL, nickname TEXT NOT NULL,
        PRIMARY KEY (owner, target))`);
      await pool.query(`CREATE INDEX IF NOT EXISTS chat_messages_convo ON chat_messages (convo, id)`);
    },
    async getUser(key) {
      const r = await pool.query("SELECT name, pass FROM chat_users WHERE key = $1", [key]);
      return r.rows[0] || null;
    },
    async createUser(key, name, pass) {
      await pool.query("INSERT INTO chat_users (key, name, pass) VALUES ($1, $2, $3)", [key, name, pass]);
    },
    async listUsers() {
      return (await pool.query("SELECT name FROM chat_users")).rows.map((r) => r.name);
    },
    async addMessage(convo, m) {
      await pool.query(
        "INSERT INTO chat_messages (convo, sender, recipient, body, time) VALUES ($1, $2, $3, $4, $5)",
        [convo, m.from, m.to, m.text, m.time]);
    },
    async history(convo) {
      const r = await pool.query(
        `SELECT sender, recipient, body, time FROM chat_messages
         WHERE convo = $1 ORDER BY id DESC LIMIT ${HISTORY}`, [convo]);
      return r.rows.reverse().map((x) => ({ from: x.sender, to: x.recipient, text: x.body, time: Number(x.time) }));
    },
    async getNicknames(owner) {
      const r = await pool.query("SELECT target, nickname FROM chat_nicknames WHERE owner = $1", [owner]);
      return Object.fromEntries(r.rows.map((x) => [x.target, x.nickname]));
    },
    async setNickname(owner, target, nickname) {
      if (nickname) {
        await pool.query(
          `INSERT INTO chat_nicknames (owner, target, nickname) VALUES ($1, $2, $3)
           ON CONFLICT (owner, target) DO UPDATE SET nickname = EXCLUDED.nickname`, [owner, target, nickname]);
      } else {
        await pool.query("DELETE FROM chat_nicknames WHERE owner = $1 AND target = $2", [owner, target]);
      }
    },
  };
}

module.exports = process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : fileStore();
