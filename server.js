const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { q, tx, init } = require("./db");
const mod = require("./moderation");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4e6 }); // room for one photo or GIF
app.use(express.static(path.join(__dirname, "public")));

const SECRET = process.env.SESSION_SECRET ||
  crypto.createHash("sha256").update("chat:" + process.env.DATABASE_URL).digest("hex");
// Usernames listed here become Super Administrators. Set on the server only, never in the web page.
const ADMIN_USERNAMES = String(process.env.ADMIN_USERNAME || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

const ROLES = { user: 0, support: 1, moderator: 2, super: 3 };
const HOUR = 3600e3;
const MAX_MSG = 2000;
const MAX_MEDIA = 2.5 * 1024 * 1024;
const GIPHY_KEY = process.env.GIPHY_API_KEY || ""; // optional: turns on GIF search. Kept on the server only.
const STICKERS = ["😀", "😂", "🥹", "😍", "😎", "🤔", "😴", "😭", "😡", "🥳", "🤯", "🙏", "👍", "👎", "👏", "🙌", "💪", "🔥", "❤️", "💔",
  "🎉", "💯", "⭐", "⚽", "🏏", "⛳", "🍕", "☕", "🐶", "🐱", "🌈", "✅"];
// The first bytes of a file say what it really is, whatever the upload claims.
function sniff(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}
function giphyUrl(u) {
  try {
    const x = new URL(String(u));
    return x.protocol === "https:" && /(^|\.)giphy\.com$/.test(x.hostname) && /\.(gif|webp)$/.test(x.pathname) && String(u).length < 600 ? x.href : null;
  } catch { return null; }
}
const NAME_REJECT = "Your chosen name does not meet our community guidelines. Please choose another name.";
const TAKEN = "This username is already taken. Please choose another.";

class Err extends Error { constructor(message, extra) { super(message); this.extra = extra; } }
const fail = (message, extra) => { throw new Err(message, extra); };

// ---------------------------------------------------------------- helpers
const keyOf = (name) => String(name ?? "").trim().toLowerCase();
const convoId = (a, b) => "dm:" + [a, b].sort().join("|");
const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const now = () => Date.now();

// Look-alike key: usernames that would read the same are treated as the same username.
function skeleton(name) {
  return keyOf(name).replace(/[^a-z0-9]/g, "").replace(/0/g, "o").replace(/[1l]/g, "i").replace(/5/g, "s")
    .replace(/rn/g, "m").replace(/vv/g, "w");
}
const USERNAME_RE = /^[a-z0-9](?:[a-z0-9._]{1,18})[a-z0-9]$/i;
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}'’.\- ]{0,29}$/u;
function usernameProblem(name) {
  if (!USERNAME_RE.test(name) || /[._]{2}/.test(name)) {
    return "Usernames are 3–20 characters: letters, numbers, dots and underscores only, with no spaces.";
  }
  return null;
}

function hashPassword(pw, salt = crypto.randomBytes(16).toString("hex")) {
  return salt + ":" + crypto.scryptSync(pw, salt, 32).toString("hex");
}
function checkPassword(pw, stored) {
  const [salt, hash] = String(stored).split(":");
  if (!salt || !hash) return false;
  const a = Buffer.from(hash, "hex");
  const b = crypto.scryptSync(String(pw), salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const sign = (s) => crypto.createHmac("sha256", SECRET).update(s).digest("hex");
const makeToken = (key, sv) => Buffer.from(key + "\n" + sv).toString("base64url") + "." + sign(key + "\n" + sv);
function readToken(token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const raw = Buffer.from(body, "base64url").toString();
  const good = sign(raw);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  const [key, sv] = raw.split("\n");
  return { key, sv: Number(sv) };
}

const pub = (u) => u && ({ key: u.key, username: u.name, name: u.display_name || u.name, color: u.color || 0, verified: !!u.verified, about: u.about || "" });
const getUser = async (key) => (await q("SELECT * FROM chat_users WHERE key = $1", [key])).rows[0] || null;
const audit = (run, admin, action, target = "", detail = "") =>
  run("INSERT INTO chat_audit (admin_key, action, target, detail, time) VALUES ($1,$2,$3,$4,$5)", [admin, action, target, String(detail).slice(0, 500), now()]);
const modLog = (userKey, field, value, r) =>
  q("INSERT INTO chat_moderation (user_key, field, value, verdict, reason, time) VALUES ($1,$2,$3,$4,$5,$6)",
    [userKey, field, String(value).slice(0, 80), r.verdict, r.reason + (r.scripts.length ? ` [${r.scripts.join(", ")}]` : ""), now()]);

async function loadCustomWords() {
  mod.compile((await q("SELECT word, kind FROM chat_modwords")).rows);
}

// Too many wrong passwords for one account locks sign-in for a few minutes.
const failures = new Map();
function lockedOut(key) { const f = failures.get(key); return f && f.until > now(); }
function wrongPassword(key) {
  const f = failures.get(key) || { n: 0, until: 0 };
  f.n += 1;
  if (f.n >= 8) { f.until = now() + 5 * 60e3; f.n = 0; }
  failures.set(key, f);
}

// ---------------------------------------------------------------- presence
const online = new Map(); // user key -> open connections
const isBlocked = async (blocker, blocked) =>
  (await q("SELECT 1 FROM chat_blocks WHERE blocker = $1 AND blocked = $2", [blocker, blocked])).rowCount > 0;

// Tell conversation partners that `key` came online / went offline. People `key` has blocked are not told.
async function announcePresence(key) {
  const r = await q(
    `SELECT o.other FROM (
       SELECT CASE WHEN a_key = $1 THEN b_key ELSE a_key END AS other
       FROM chat_convos WHERE status = 'active' AND (a_key = $1 OR b_key = $1)) o
     WHERE NOT EXISTS (SELECT 1 FROM chat_blocks WHERE blocker = $1 AND blocked = o.other)`, [key]);
  for (const row of r.rows) io.to("user:" + row.other).emit("presence", { key, online: online.has(key) });
  io.to("authed").emit("onlineCount", online.size);
}
const refresh = (...keys) => { for (const k of new Set(keys)) if (k) io.to("user:" + k).emit("refresh"); };
const pingStaff = () => io.to("staff").emit("adminPing");

function kick(key, reason) {
  io.to("user:" + key).emit("signedOut", { reason });
  io.in("user:" + key).disconnectSockets(true);
}

// ---------------------------------------------------------------- messages
const MSG_SELECT = `
  SELECT m.id, m.convo, lower(m.sender) AS skey, m.body, m.time, m.deleted, m.reply_to, m.kind, m.media_url,
         md.w AS mw, md.h AS mh, (md.msg_id IS NOT NULL) AS has_media,
         u.display_name AS sname, u.color AS scolor, u.verified AS sver,
         lower(r.sender) AS rkey, r.body AS rbody, r.deleted AS rdel, r.gone AS rgone, r.kind AS rkind, ru.display_name AS rname
  FROM chat_messages m
  LEFT JOIN (SELECT msg_id, w, h FROM chat_media) md ON md.msg_id = m.id
  LEFT JOIN chat_users u ON u.key = lower(m.sender)
  LEFT JOIN chat_messages r ON r.id = m.reply_to
  LEFT JOIN chat_users ru ON ru.key = lower(r.sender)`;
const msgOut = (x) => ({
  id: Number(x.id), convo: x.convo, from: x.skey, fromName: x.sname || x.skey, color: x.scolor || 0, verified: !!x.sver,
  text: x.deleted ? "" : x.body, time: Number(x.time), deleted: x.deleted,
  kind: x.deleted ? "text" : x.kind,
  media: !x.deleted && x.has_media ? { w: x.mw, h: x.mh } : null,       // uploaded photo/GIF: fetched with the "media" request
  url: !x.deleted && x.media_url ? x.media_url : null,                  // GIF from the GIF search
  reply: x.reply_to && x.rkey != null
    ? { id: Number(x.reply_to), from: x.rkey, fromName: x.rname || x.rkey, text: x.rdel || x.rgone ? "" : x.rbody.slice(0, 140), deleted: x.rdel || x.rgone, kind: x.rkind }
    : null,
});
async function getMessage(id) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) return null;
  const x = (await q(`${MSG_SELECT} WHERE m.id = $1 AND NOT m.gone`, [Number(id)])).rows[0];
  return x ? msgOut(x) : null;
}

// Membership check used by EVERY conversation request. The page is never trusted about who is in a conversation.
async function access(key, convo) {
  if (convo === "group") return { group: true, other: null };
  if (typeof convo !== "string" || !convo.startsWith("dm:")) fail("Conversation not found.");
  const c = (await q(
    "SELECT a_key, b_key FROM chat_convos WHERE id = $1 AND status = 'active' AND (a_key = $2 OR b_key = $2)", [convo, key])).rows[0];
  if (!c) fail("Conversation not found.");
  return { group: false, other: c.a_key === key ? c.b_key : c.a_key };
}

// Restricted accounts, and accounts told to pick a new name, can read but not send or invite.
async function canAct(key) {
  const u = (await q("SELECT restricted_until, must_rename FROM chat_users WHERE key = $1", [key])).rows[0];
  if (!u) fail("Please sign in.");
  if (u.must_rename) fail("Please choose a new name in Settings before continuing.");
  if (Number(u.restricted_until) > now()) {
    fail(`Your account is restricted until ${new Date(Number(u.restricted_until)).toUTCString()}. You can read messages but not send them.`);
  }
}

// ---------------------------------------------------------------- everything a signed-in page needs
async function buildSync(key) {
  const me = await getUser(key);
  const rows = (await q(
    `SELECT c.id, c.status, c.created_by, c.shadow, c.created_at,
            o.key, o.name, o.display_name, o.color, o.about, o.verified,
            n.nickname, (ar.owner IS NOT NULL) AS archived,
            COALESCE(r.last_id, 0) AS my_read,
            (SELECT COUNT(*) FROM chat_messages m
              WHERE m.convo = c.id AND NOT m.gone AND lower(m.sender) <> $1
                AND m.id > GREATEST(COALESCE(r.last_id, 0), COALESCE(cl.before_id, 0))
                AND NOT EXISTS (SELECT 1 FROM chat_hidden h WHERE h.owner = $1 AND h.msg_id = m.id)) AS unread,
            lm.body AS ltext, lm.time AS ltime, lm.skey AS lfrom, lm.deleted AS ldel, lm.kind AS lkind
     FROM chat_convos c
     JOIN chat_users o ON o.key = CASE WHEN c.a_key = $1 THEN c.b_key ELSE c.a_key END
     LEFT JOIN chat_read r ON r.owner = $1 AND r.convo = c.id
     LEFT JOIN chat_cleared cl ON cl.owner = $1 AND cl.convo = c.id
     LEFT JOIN chat_archived ar ON ar.owner = $1 AND ar.convo = c.id
     LEFT JOIN chat_nicknames n ON n.owner = $1 AND n.target = o.key
     LEFT JOIN LATERAL (
       SELECT m.body, m.time, lower(m.sender) AS skey, m.deleted, m.kind FROM chat_messages m
       WHERE m.convo = c.id AND NOT m.gone AND m.id > COALESCE(cl.before_id, 0)
         AND NOT EXISTS (SELECT 1 FROM chat_hidden h WHERE h.owner = $1 AND h.msg_id = m.id)
       ORDER BY m.id DESC LIMIT 1) lm ON TRUE
     WHERE c.a_key = $1 OR c.b_key = $1`, [key])).rows;
  const blockedMe = new Set((await q("SELECT blocker FROM chat_blocks WHERE blocked = $1", [key])).rows.map((x) => x.blocker));
  const blocks = (await q(
    `SELECT u.* FROM chat_blocks b JOIN chat_users u ON u.key = b.blocked WHERE b.blocker = $1 ORDER BY b.time DESC`, [key])).rows.map(pub);
  const iBlocked = new Set(blocks.map((b) => b.key));

  const convos = [], incoming = [], outgoing = [];
  for (const x of rows) {
    const other = { ...pub(x), nickname: x.nickname || "" };
    if (x.status === "active") {
      convos.push({
        id: x.id, other, archived: x.archived, unread: Number(x.unread), blocked: iBlocked.has(x.key),
        online: online.has(x.key) && !blockedMe.has(x.key),
        last: x.ltime ? { text: x.ldel ? "" : x.ltext.slice(0, 80), time: Number(x.ltime), from: x.lfrom, deleted: x.ldel, kind: x.lkind } : null,
        createdAt: Number(x.created_at),
      });
    } else if (x.created_by === key) outgoing.push({ id: x.id, other, time: Number(x.created_at) });
    else if (!x.shadow && !iBlocked.has(x.key)) incoming.push({ id: x.id, other, time: Number(x.created_at) });
  }

  const g = (await q(
    `SELECT COUNT(*) AS unread FROM chat_messages m
     WHERE m.convo = 'group' AND NOT m.gone AND lower(m.sender) <> $1
       AND m.id > GREATEST(COALESCE((SELECT last_id FROM chat_read WHERE owner = $1 AND convo = 'group'), 0),
                           COALESCE((SELECT before_id FROM chat_cleared WHERE owner = $1 AND convo = 'group'), 0))
       AND NOT EXISTS (SELECT 1 FROM chat_hidden h WHERE h.owner = $1 AND h.msg_id = m.id)`, [key])).rows[0];

  const staff = me.role !== "user";
  const anns = (await q(
    `SELECT a.*, u.display_name AS by_name FROM chat_announcements a LEFT JOIN chat_users u ON u.key = a.created_by
     WHERE (a.expires_at = 0 OR a.expires_at > $1)
       AND (a.audience = 'all' OR (a.audience = 'staff' AND $2) OR (a.audience = 'members' AND NOT $2))
     ORDER BY a.pinned DESC, a.id DESC LIMIT 60`, [now(), staff])).rows.map(annOut);
  const warnings = (await q(
    `SELECT id, reason, time FROM chat_enforcements WHERE user_key = $1 AND type = 'warning' AND NOT acked ORDER BY id`, [key])).rows
    .map((w) => ({ id: Number(w.id), reason: w.reason, time: Number(w.time) }));
  const nicknames = Object.fromEntries((await q("SELECT target, nickname FROM chat_nicknames WHERE owner = $1", [key])).rows.map((x) => [x.target, x.nickname]));

  return {
    me: meOut(me), convos, incoming, outgoing, blocks, nicknames, warnings,
    group: { unread: Number(g.unread) }, onlineCount: online.size,
    stickers: STICKERS, gifSearch: !!GIPHY_KEY,
    announcements: anns, annUnseen: anns.filter((a) => a.id > Number(me.ann_seen)).length,
  };
}
const meOut = (u) => ({
  ...pub(u), first: u.first_name || "", last: u.last_name || "", role: u.role,
  mustRename: u.must_rename, restrictedUntil: Number(u.restricted_until) > now() ? Number(u.restricted_until) : 0,
  nameStatus: u.name_status,
});
const annOut = (a) => ({
  id: Number(a.id), title: a.title, body: a.body, priority: a.priority, audience: a.audience, pinned: a.pinned,
  expiresAt: Number(a.expires_at), createdAt: Number(a.created_at), updatedAt: Number(a.updated_at), by: a.by_name || "Admin",
});

// ---------------------------------------------------------------- sockets
io.on("connection", (socket) => {
  let lastSent = 0, lastTry = 0, lastCheck = 0;
  const me = () => socket.data.key;

  // Registers a request handler. Replies { ok: true, ... } or { ok: false, error }.
  // opts.auth === false: no sign-in needed.  opts.role: minimum administrator role, re-checked in the database every time.
  function handle(ev, opts, fn) {
    socket.on(ev, async (data, ack) => {
      if (typeof data === "function") { ack = data; data = {}; }
      const reply = typeof ack === "function" ? ack : () => {};
      try {
        if (data === null || typeof data !== "object") data = {};
        if (opts.auth !== false && !me()) return reply({ ok: false, error: "Please sign in.", auth: true });
        let admin = null;
        if (opts.role) {
          admin = (await q("SELECT key, role, banned, suspended_until FROM chat_users WHERE key = $1", [me()])).rows[0];
          if (!admin || admin.banned || Number(admin.suspended_until) > now() || !(ROLES[admin.role] >= ROLES[opts.role])) {
            fail("You don't have permission to do that.", { forbidden: true });
          }
          if (!(socket.data.adminUntil > now())) fail("Confirm your password to continue.", { adminLocked: true });
        }
        reply({ ok: true, ...((await fn(data, admin)) || {}) });
      } catch (e) {
        if (e instanceof Err) return reply({ ok: false, error: e.message, ...(e.extra || {}) });
        if (e && e.code === "23505") return reply({ ok: false, error: "That already exists." });
        console.error(ev, e);
        reply({ ok: false, error: "Something went wrong. Please try again." });
      }
    });
  }

  // ------------------------------------------------ registration and sign-in
  async function enter(u) {
    const key = u.key;
    // Promote configured Super Administrators (server-side setting only).
    if (ADMIN_USERNAMES.includes(key) && u.role !== "super") {
      await q("UPDATE chat_users SET role = 'super' WHERE key = $1", [key]);
      u.role = "super";
    }
    socket.data.key = key;
    socket.join("authed"); socket.join("user:" + key);
    if (u.role !== "user") socket.join("staff");
    online.set(key, (online.get(key) || 0) + 1);
    await q("UPDATE chat_users SET last_seen = $2 WHERE key = $1", [key, now()]);

    // Everything sent while this person was away is now "delivered" (hidden from people they have blocked).
    const pend = (await q(
      `SELECT c.id, o.other, MAX(m.id) AS top, COALESCE(r.delivered_id, 0) AS have
       FROM chat_convos c
       CROSS JOIN LATERAL (SELECT CASE WHEN c.a_key = $1 THEN c.b_key ELSE c.a_key END AS other) o
       JOIN chat_messages m ON m.convo = c.id AND lower(m.sender) = o.other AND NOT m.gone
         AND NOT EXISTS (SELECT 1 FROM chat_hidden h WHERE h.owner = $1 AND h.msg_id = m.id)
       LEFT JOIN chat_read r ON r.owner = $1 AND r.convo = c.id
       WHERE c.status = 'active' AND (c.a_key = $1 OR c.b_key = $1)
       GROUP BY c.id, o.other, r.delivered_id HAVING MAX(m.id) > COALESCE(r.delivered_id, 0)`, [key])).rows;
    for (const p of pend) {
      await setDelivered(key, p.id, Number(p.top));
      if (!(await isBlocked(key, p.other))) io.to("user:" + p.other).emit("delivered", { convo: p.id, id: Number(p.top) });
    }
    announcePresence(key).catch(console.error);
    return { token: makeToken(key, u.sv), ...(await buildSync(key)) };
  }
  const setDelivered = (owner, convo, id) => q(
    `INSERT INTO chat_read (owner, convo, last_id, delivered_id) VALUES ($1, $2, 0, $3)
     ON CONFLICT (owner, convo) DO UPDATE SET delivered_id = GREATEST(chat_read.delivered_id, EXCLUDED.delivered_id)`, [owner, convo, id]);

  async function refuseIfBarred(u) {
    if (!u.banned && !(Number(u.suspended_until) > now())) return;
    const type = u.banned ? "ban" : "suspension";
    const e = (await q("SELECT reason FROM chat_enforcements WHERE user_key = $1 AND type = $2 ORDER BY id DESC LIMIT 1", [u.key, type])).rows[0];
    const why = e ? ` Reason: ${e.reason}` : "";
    fail(u.banned ? `This account has been permanently banned.${why}`
      : `This account is suspended until ${new Date(Number(u.suspended_until)).toUTCString()}.${why}`, { barred: true });
  }

  // Live check while someone types a username on the registration form.
  handle("checkUsername", { auth: false }, async ({ username }) => {
    if (now() - lastCheck < 150) return { available: false, pending: true };
    lastCheck = now();
    const name = String(username ?? "").trim();
    const problem = usernameProblem(name);
    if (problem) return { available: false, message: problem };
    if (mod.check(name).verdict === "reject") return { available: false, message: NAME_REJECT };
    const taken = (await q("SELECT 1 FROM chat_users WHERE key = $1 OR skel = $2", [keyOf(name), skeleton(name)])).rowCount > 0;
    return taken ? { available: false, message: TAKEN } : { available: true, message: "Username is available." };
  });

  handle("register", { auth: false }, async ({ first, last, username, password }) => {
    if (me()) fail("Already signed in.");
    if (now() - lastTry < 1000) fail("Please wait a moment and try again.");
    lastTry = now();
    first = clean(first, 30); last = clean(last, 30);
    const name = String(username ?? "").trim();
    password = String(password ?? "");
    if (!NAME_RE.test(first) || !NAME_RE.test(last)) fail("Please enter your real first and last name (letters only).");
    const problem = usernameProblem(name);
    if (problem) fail(problem);
    if (password.length < 6 || password.length > 100) fail("Password must be at least 6 characters.");

    const key = keyOf(name);
    const uCheck = mod.check(name);
    const nCheck = mod.checkName([first, last]);
    if (uCheck.verdict === "reject") { await modLog(null, "username", name, uCheck); fail(NAME_REJECT); }
    if (nCheck.verdict === "reject") { await modLog(null, "display name", first + " " + last, nCheck); fail(NAME_REJECT); }
    const flagged = uCheck.verdict === "flag" || nCheck.verdict === "flag";

    let created;
    try {
      created = await tx(async (run) => {
        const dupe = await run("SELECT 1 FROM chat_users WHERE key = $1 OR skel = $2", [key, skeleton(name)]);
        if (dupe.rowCount) fail(TAKEN);
        const r = await run(
          `INSERT INTO chat_users (key, name, pass, first_name, last_name, display_name, skel, created_at, name_status, color)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [key, name, hashPassword(password), first, last, first + " " + last, skeleton(name), now(),
            flagged ? "flagged" : "ok", crypto.randomInt(8)]);
        return r.rows[0];
      });
    } catch (e) {
      if (e && e.code === "23505") fail(TAKEN); // the database itself refused a duplicate
      throw e;
    }
    if (uCheck.verdict === "flag") await modLog(key, "username", name, uCheck);
    if (nCheck.verdict === "flag") await modLog(key, "display name", first + " " + last, nCheck);
    if (flagged) pingStaff();
    return enter(created);
  });

  handle("login", { auth: false }, async ({ username, password, token }) => {
    if (me()) fail("Already signed in.");
    let u;
    if (token) {
      const t = readToken(token);
      u = t && (await getUser(t.key));
      if (!u || u.sv !== t.sv) fail("Please sign in again.", { expired: true });
    } else {
      if (now() - lastTry < 800) fail("Please wait a moment and try again.");
      lastTry = now();
      const key = keyOf(username);
      if (lockedOut(key)) fail("Too many wrong attempts. Please try again in a few minutes.");
      u = await getUser(key);
      if (!u || !checkPassword(password, u.pass)) { wrongPassword(key); fail("Wrong username or password."); }
      failures.delete(key);
    }
    await refuseIfBarred(u);
    return enter(u);
  });

  handle("sync", {}, async () => buildSync(me()));

  // ------------------------------------------------ profile and account
  handle("setProfile", {}, async ({ first, last, about, color }) => {
    const u = await getUser(me());
    const set = {};
    if (first !== undefined || last !== undefined) {
      first = clean(first, 30); last = clean(last, 30);
      if (!NAME_RE.test(first) || !NAME_RE.test(last)) fail("Please enter your real first and last name (letters only).");
      const display = first + " " + last;
      if (display !== u.display_name) {
        if (Number(u.restricted_until) > now() && !u.must_rename) fail("Your account is restricted, so your name can't be changed right now.");
        const r = mod.checkName([first, last]);
        if (r.verdict !== "ok") await modLog(me(), "display name", display, r);
        if (r.verdict === "reject") fail(NAME_REJECT);
        Object.assign(set, { first_name: first, last_name: last, display_name: display,
          name_status: r.verdict === "flag" ? "flagged" : "ok", must_rename: false, verified: false });
        if (r.verdict === "flag") pingStaff();
      } else if (!u.first_name) Object.assign(set, { first_name: first, last_name: last });
    }
    if (about !== undefined) set.about = clean(about, 140);
    if (color !== undefined && Number.isInteger(color) && color >= 0 && color < 8) set.color = color;
    const cols = Object.keys(set);
    if (cols.length) {
      await q(`UPDATE chat_users SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(", ")} WHERE key = $1`, [me(), ...cols.map((c) => set[c])]);
      announcePartners(me());
    }
    return { me: meOut(await getUser(me())) };
  });
  async function announcePartners(key) {
    const r = await q(`SELECT CASE WHEN a_key = $1 THEN b_key ELSE a_key END AS other FROM chat_convos WHERE a_key = $1 OR b_key = $1`, [key]);
    refresh(...r.rows.map((x) => x.other));
  }

  handle("changePassword", {}, async ({ current, next }) => {
    const u = await getUser(me());
    if (lockedOut(me())) fail("Too many wrong attempts. Please try again in a few minutes.");
    if (!checkPassword(current, u.pass)) { wrongPassword(me()); fail("Your current password is not correct."); }
    next = String(next ?? "");
    if (next.length < 6 || next.length > 100) fail("New password must be at least 6 characters.");
    const r = await q("UPDATE chat_users SET pass = $2, sv = sv + 1 WHERE key = $1 RETURNING sv", [me(), hashPassword(next)]);
    // Sign out every other device.
    for (const s of await io.in("user:" + me()).fetchSockets()) {
      if (s.id !== socket.id) { s.emit("signedOut", { reason: "Your password was changed." }); s.disconnect(true); }
    }
    return { token: makeToken(me(), r.rows[0].sv) };
  });

  handle("logoutAll", {}, async () => {
    const key = me();
    await q("UPDATE chat_users SET sv = sv + 1 WHERE key = $1", [key]);
    setTimeout(() => kick(key, "You signed out on all devices."), 50);
  });

  handle("setNickname", {}, async ({ user, nickname }) => {
    const target = keyOf(user);
    if (target === me()) fail("You can't rename yourself.");
    if (!(await getUser(target))) fail("User not found.");
    nickname = clean(nickname, 30);
    if (nickname) {
      await q(`INSERT INTO chat_nicknames (owner, target, nickname) VALUES ($1,$2,$3)
               ON CONFLICT (owner, target) DO UPDATE SET nickname = EXCLUDED.nickname`, [me(), target, nickname]);
    } else await q("DELETE FROM chat_nicknames WHERE owner = $1 AND target = $2", [me(), target]);
    refresh(me());
  });

  handle("ackWarning", {}, async ({ id }) => {
    await q("UPDATE chat_enforcements SET acked = TRUE WHERE id = $1 AND user_key = $2 AND type = 'warning'", [Number(id) || 0, me()]);
  });
  handle("annSeen", {}, async () => {
    await q("UPDATE chat_users SET ann_seen = COALESCE((SELECT MAX(id) FROM chat_announcements), 0) WHERE key = $1", [me()]);
  });

  // ------------------------------------------------ messages
  handle("history", {}, async ({ convo, before }) => {
    const acc = await access(me(), convo);
    const cut = Number.isSafeInteger(Number(before)) && Number(before) > 0 ? Number(before) : null;
    const rows = (await q(
      `${MSG_SELECT} WHERE m.convo = $1 AND NOT m.gone
         AND m.id > COALESCE((SELECT before_id FROM chat_cleared WHERE owner = $2 AND convo = $1), 0)
         AND ($3::bigint IS NULL OR m.id < $3)
         AND NOT EXISTS (SELECT 1 FROM chat_hidden h WHERE h.owner = $2 AND h.msg_id = m.id)
       ORDER BY m.id DESC LIMIT 101`, [convo, me(), cut])).rows;
    const more = rows.length > 100;
    const out = { messages: rows.slice(0, 100).reverse().map(msgOut), more, seenUpTo: 0, deliveredUpTo: 0, pins: [] };
    if (acc.other && !cut) {
      // The other person's read position is not revealed if they have blocked me.
      if (!(await isBlocked(acc.other, me()))) {
        const r = (await q("SELECT last_id, delivered_id FROM chat_read WHERE owner = $1 AND convo = $2", [acc.other, convo])).rows[0];
        if (r) { out.seenUpTo = Number(r.last_id); out.deliveredUpTo = Math.max(Number(r.delivered_id), Number(r.last_id)); }
      }
      out.pins = await pinsOf(convo, me());
    }
    return out;
  });

  async function pinsOf(convo, viewer) {
    return (await q(
      `SELECT p.msg_id, p.pinned_by, p.time, pu.display_name AS by_name, m.body, m.kind, lower(m.sender) AS skey, su.display_name AS sname
       FROM chat_pins p JOIN chat_messages m ON m.id = p.msg_id
       LEFT JOIN chat_users pu ON pu.key = p.pinned_by LEFT JOIN chat_users su ON su.key = lower(m.sender)
       WHERE p.convo = $1 AND NOT m.gone AND NOT m.deleted
         AND NOT EXISTS (SELECT 1 FROM chat_hidden h WHERE h.owner = $2 AND h.msg_id = m.id)
       ORDER BY p.time DESC`, [convo, viewer])).rows
      .map((p) => ({ id: Number(p.msg_id), by: p.pinned_by, byName: p.by_name || p.pinned_by, time: Number(p.time),
        text: p.body.slice(0, 200), kind: p.kind, from: p.skey, fromName: p.sname || p.skey }));
  }

  handle("send", {}, async ({ convo, text, replyTo, kind, sticker, gifUrl, image }) => {
    if (now() - lastSent < (image ? 1500 : 250)) fail("You're sending messages too quickly.");
    lastSent = now();
    text = String(text ?? "").trim().slice(0, MAX_MSG);
    let mediaUrl = null, upload = null;
    if (kind === "sticker") {
      if (!STICKERS.includes(sticker)) fail("That sticker isn't available.");
      text = sticker;
    } else if (kind === "gif" && gifUrl) {
      mediaUrl = giphyUrl(gifUrl);
      if (!mediaUrl) fail("That GIF can't be sent.");
      text = "";
    } else if (image) {
      const data = Buffer.isBuffer(image.data) ? image.data : null;
      if (!data || !data.length) fail("That picture couldn't be read.");
      if (data.length > MAX_MEDIA) fail("That file is too large. The limit is 2.5 MB.");
      const mime = sniff(data);
      if (!mime) fail("Only JPEG, PNG, WebP and GIF pictures can be sent.");
      const dim = (v) => Math.min(8192, Math.max(0, Math.round(Number(v)) || 0));
      upload = { mime, data, w: dim(image.w), h: dim(image.h) };
      kind = mime === "image/gif" ? "gif" : "image";
    } else {
      kind = "text";
      if (!text) fail("Message is empty.");
    }
    const acc = await access(me(), convo);
    await canAct(me());
    // Chats allow swearing and slang; only sexual words and comments are stopped.
    if (kind !== "sticker" && text && mod.checkMessage(text)) fail("Your message wasn't sent. Sexual words and comments aren't allowed in chats.", { blockedContent: true });
    let shadow = false;
    if (acc.other) {
      if (await isBlocked(me(), acc.other)) fail("You have blocked this person. Unblock them to send a message.");
      shadow = await isBlocked(acc.other, me()); // the blocked sender is not told; the message just never arrives
    }
    let reply = null;
    if (replyTo != null) {
      const original = await getMessage(replyTo);
      if (original && original.convo === convo && !original.deleted) reply = original.id;
    }
    const id = await tx(async (run) => {
      const mid = Number((await run(
        `INSERT INTO chat_messages (convo, sender, recipient, body, time, reply_to, kind, media_url) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [convo, me(), acc.other, text, now(), reply, kind, mediaUrl])).rows[0].id);
      if (upload) await run("INSERT INTO chat_media (msg_id, mime, data, w, h) VALUES ($1,$2,$3,$4,$5)", [mid, upload.mime, upload.data, upload.w, upload.h]);
      return mid;
    });
    if (shadow) await q("INSERT INTO chat_hidden (owner, msg_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [acc.other, id]);
    const msg = await getMessage(id);
    if (acc.group) io.to("authed").emit("message", msg);
    else {
      io.to("user:" + me()).emit("message", msg);
      if (!shadow) {
        io.to("user:" + acc.other).emit("message", msg);
        if (online.has(acc.other)) {
          await setDelivered(acc.other, convo, id);
          io.to("user:" + me()).emit("delivered", { convo, id });
        }
      }
    }
    return { id };
  });

  // A photo or uploaded GIF. Same membership check as reading the conversation.
  handle("media", {}, async ({ id }) => {
    const msg = await getMessage(id);
    if (!msg || msg.deleted || !msg.media) fail("Picture not found.");
    await access(me(), msg.convo);
    const hidden = await q("SELECT 1 FROM chat_hidden WHERE owner = $1 AND msg_id = $2", [me(), msg.id]);
    if (hidden.rowCount) fail("Picture not found.");
    const r = (await q("SELECT mime, data FROM chat_media WHERE msg_id = $1", [msg.id])).rows[0];
    if (!r) fail("Picture not found.");
    return { mime: r.mime, data: r.data };
  });

  // GIF search (only when GIPHY_API_KEY is set on the server). Results are limited to a "PG" rating.
  let lastGif = 0;
  handle("gifSearch", {}, async ({ query }) => {
    if (!GIPHY_KEY) return { enabled: false, gifs: [] };
    if (now() - lastGif < 300) return { enabled: true, gifs: [], busy: true };
    lastGif = now();
    const term = clean(query, 60);
    if (term && mod.checkMessage(term)) return { enabled: true, gifs: [] };
    const url = new URL("https://api.giphy.com/v1/gifs/" + (term ? "search" : "trending"));
    url.searchParams.set("api_key", GIPHY_KEY); url.searchParams.set("limit", "24"); url.searchParams.set("rating", "pg");
    if (term) url.searchParams.set("q", term);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
      if (!res.ok) fail("GIF search isn't available right now.");
      const json = await res.json();
      const gifs = (json.data || []).map((g) => {
        const small = g.images && (g.images.fixed_width_small || g.images.fixed_width), big = g.images && (g.images.fixed_height || g.images.downsized || g.images.original);
        return small && big && giphyUrl(big.url) && giphyUrl(small.url)
          ? { preview: small.url, url: big.url, w: Number(big.width) || 0, h: Number(big.height) || 0, title: String(g.title || "GIF").slice(0, 80) } : null;
      }).filter(Boolean);
      return { enabled: true, gifs };
    } catch (e) { if (e instanceof Err) throw e; fail("GIF search isn't available right now."); }
  });

  socket.on("typing", async (data) => {
    try {
      if (!me() || !data) return;
      const acc = await access(me(), data.convo);
      const payload = { convo: data.convo, from: me(), isTyping: !!data.isTyping };
      if (acc.group) socket.to("authed").emit("typing", payload);
      else if (!(await isBlocked(me(), acc.other)) && !(await isBlocked(acc.other, me()))) io.to("user:" + acc.other).emit("typing", payload);
    } catch {}
  });

  handle("read", {}, async ({ convo, id }) => {
    const acc = await access(me(), convo);
    const msg = await getMessage(id);
    if (!msg || msg.convo !== convo) return;
    await q(`INSERT INTO chat_read (owner, convo, last_id, delivered_id) VALUES ($1,$2,$3,$3)
             ON CONFLICT (owner, convo) DO UPDATE SET last_id = GREATEST(chat_read.last_id, EXCLUDED.last_id),
               delivered_id = GREATEST(chat_read.delivered_id, EXCLUDED.delivered_id)`, [me(), convo, msg.id]);
    io.to("user:" + me()).emit("readSelf", { convo, id: msg.id });
    if (acc.other && !(await isBlocked(me(), acc.other))) io.to("user:" + acc.other).emit("seen", { convo, id: msg.id });
  });

  handle("deleteMessage", {}, async ({ id, forEveryone }) => {
    const msg = await getMessage(id);
    if (!msg) fail("Message not found.");
    const acc = await access(me(), msg.convo);
    if (forEveryone) {
      if (msg.from !== me()) fail("You can only delete your own messages for everyone.");
      await q("UPDATE chat_messages SET deleted = TRUE, body = '', media_url = NULL WHERE id = $1", [msg.id]);
      await q("DELETE FROM chat_media WHERE msg_id = $1", [msg.id]);
      await q("DELETE FROM chat_pins WHERE msg_id = $1", [msg.id]);
      const ev = { id: msg.id, convo: msg.convo };
      if (acc.group) io.to("authed").emit("messageDeleted", ev);
      else io.to("user:" + acc.other).to("user:" + me()).emit("messageDeleted", ev);
    } else {
      await q("INSERT INTO chat_hidden (owner, msg_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [me(), msg.id]);
      io.to("user:" + me()).emit("messageHidden", { id: msg.id, convo: msg.convo });
    }
  });

  handle("clearChat", {}, async ({ convo }) => {
    await access(me(), convo);
    await q(`INSERT INTO chat_cleared (owner, convo, before_id)
             VALUES ($1, $2, COALESCE((SELECT MAX(id) FROM chat_messages WHERE convo = $2), 0))
             ON CONFLICT (owner, convo) DO UPDATE SET before_id = EXCLUDED.before_id`, [me(), convo]);
    io.to("user:" + me()).emit("chatCleared", { convo });
  });

  // ------------------------------------------------ pins (private conversations)
  handle("pin", {}, async ({ id, on }) => {
    const msg = await getMessage(id);
    if (!msg) fail("Message not found.");
    const acc = await access(me(), msg.convo);
    if (acc.group) fail("Messages can only be pinned in private conversations.");
    if (on) {
      if (msg.deleted) fail("A deleted message can't be pinned.");
      const n = (await q("SELECT COUNT(*) AS n FROM chat_pins WHERE convo = $1", [msg.convo])).rows[0].n;
      if (Number(n) >= 25) fail("This conversation already has 25 pinned messages. Unpin one first.");
      await q("INSERT INTO chat_pins (msg_id, convo, pinned_by, time) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [msg.id, msg.convo, me(), now()]);
    } else await q("DELETE FROM chat_pins WHERE msg_id = $1 AND convo = $2", [msg.id, msg.convo]);
    for (const k of [me(), acc.other]) io.to("user:" + k).emit("pins", { convo: msg.convo, pins: await pinsOf(msg.convo, k) });
  });

  // ------------------------------------------------ private conversations and invitations
  handle("searchUsers", {}, async ({ query }) => {
    const term = clean(query, 40);
    if (term.length < 2) return { users: [] };
    const like = "%" + term.replace(/[\\%_]/g, "\\$&") + "%";
    const rows = (await q(
      `SELECT u.* FROM chat_users u
       WHERE u.key <> $1 AND NOT u.banned AND (u.display_name ILIKE $2 OR u.name ILIKE $2)
       ORDER BY u.display_name LIMIT 20`, [me(), like])).rows;
    const mine = new Map((await q("SELECT id, status FROM chat_convos WHERE a_key = $1 OR b_key = $1", [me()])).rows.map((c) => [c.id, c.status]));
    return { users: rows.map((u) => ({ ...pub(u), relation: mine.get(convoId(me(), u.key)) || null })) };
  });

  handle("inviteUser", {}, async ({ user }) => {
    await canAct(me());
    const target = await getUser(keyOf(user));
    if (!target || target.banned || target.key === me()) fail("User not found.");
    if (await isBlocked(me(), target.key)) fail("You have blocked this person. Unblock them first.");
    const id = convoId(me(), target.key);
    const existing = (await q("SELECT status, created_by FROM chat_convos WHERE id = $1", [id])).rows[0];
    if (existing) {
      if (existing.status === "active") fail("You are already friends with this person.");
      if (existing.created_by === me()) fail("You have already sent this person a friend request.");
      await q("UPDATE chat_convos SET status = 'active' WHERE id = $1", [id]); // they had invited me: that is an accept
      refresh(me(), target.key);
      return { convo: id, active: true };
    }
    const [a, b] = [me(), target.key].sort();
    const shadow = await isBlocked(target.key, me()); // invitations to someone who blocked you silently go nowhere
    await q(`INSERT INTO chat_convos (id, a_key, b_key, created_by, created_at, status, shadow) VALUES ($1,$2,$3,$4,$5,'pending',$6)`,
      [id, a, b, me(), now(), shadow]);
    refresh(me(), shadow ? null : target.key);
    return { convo: id };
  });

  handle("respondInvite", {}, async ({ convo, accept }) => {
    const c = (await q("SELECT * FROM chat_convos WHERE id = $1 AND status = 'pending' AND (a_key = $2 OR b_key = $2)", [String(convo), me()])).rows[0];
    if (!c || c.created_by === me() || c.shadow) fail("Friend request not found.");
    if (accept) await q("UPDATE chat_convos SET status = 'active', created_at = $2 WHERE id = $1", [c.id, now()]);
    else await q("DELETE FROM chat_convos WHERE id = $1 AND status = 'pending'", [c.id]);
    refresh(c.a_key, c.b_key);
    if (accept) { announcePresence(c.a_key).catch(() => {}); announcePresence(c.b_key).catch(() => {}); }
  });

  handle("cancelInvite", {}, async ({ convo }) => {
    const r = await q("DELETE FROM chat_convos WHERE id = $1 AND status = 'pending' AND created_by = $2 RETURNING a_key, b_key", [String(convo), me()]);
    if (!r.rowCount) fail("Friend request not found.");
    refresh(r.rows[0].a_key, r.rows[0].b_key);
  });

  // Invitation links: an unguessable token that exactly one other person can use.
  const linkState = (l) => l.used_by ? "used" : l.revoked ? "revoked" : Number(l.expires_at) && Number(l.expires_at) < now() ? "expired" : "active";
  handle("createLink", {}, async ({ hours }) => {
    await canAct(me());
    hours = Number(hours) || 0;
    if (![0, 1, 24, 168].includes(hours)) fail("Choose a valid expiry.");
    const active = (await q(
      "SELECT COUNT(*) AS n FROM chat_invites WHERE creator = $1 AND used_by IS NULL AND NOT revoked AND (expires_at = 0 OR expires_at > $2)", [me(), now()])).rows[0].n;
    if (Number(active) >= 10) fail("You already have 10 active invitation links. Revoke one first.");
    const token = crypto.randomBytes(24).toString("base64url");
    await q("INSERT INTO chat_invites (token, creator, created_at, expires_at) VALUES ($1,$2,$3,$4)", [token, me(), now(), hours ? now() + hours * HOUR : 0]);
    return { token };
  });
  handle("listLinks", {}, async () => {
    const rows = (await q(
      `SELECT i.*, u.display_name AS used_name FROM chat_invites i LEFT JOIN chat_users u ON u.key = i.used_by
       WHERE i.creator = $1 ORDER BY i.created_at DESC LIMIT 30`, [me()])).rows;
    return { links: rows.map((l) => ({ token: l.token, state: linkState(l), createdAt: Number(l.created_at), expiresAt: Number(l.expires_at), usedBy: l.used_name || "" })) };
  });
  handle("revokeLink", {}, async ({ token }) => {
    const r = await q("UPDATE chat_invites SET revoked = TRUE WHERE token = $1 AND creator = $2 AND used_by IS NULL", [String(token), me()]);
    if (!r.rowCount) fail("That link can't be revoked.");
  });

  async function linkStatus(l) {
    if (!l) return "invalid";
    if (l.creator === me()) return "own";
    if (l.used_by) return l.used_by === me() ? "joined" : "occupied";
    if (linkState(l) !== "active") return "invalid";
    if ((await isBlocked(l.creator, me())) || (await isBlocked(me(), l.creator))) return "invalid";
    const creator = await getUser(l.creator);
    if (!creator || creator.banned) return "invalid";
    return "open";
  }
  handle("inviteInfo", {}, async ({ token }) => {
    const l = (await q("SELECT * FROM chat_invites WHERE token = $1", [String(token ?? "")])).rows[0];
    const state = await linkStatus(l);
    const out = { state };
    if (state === "open" || state === "joined") { out.from = pub(await getUser(l.creator)); out.convo = convoId(me(), l.creator); }
    return out;
  });
  handle("acceptLink", {}, async ({ token }) => {
    await canAct(me());
    const result = await tx(async (run) => {
      // The row is locked so two people opening the link at the same moment cannot both get in.
      const l = (await run("SELECT * FROM chat_invites WHERE token = $1 FOR UPDATE", [String(token ?? "")])).rows[0];
      const state = await linkStatus(l);
      if (state === "occupied") fail("This conversation is private and already occupied.");
      if (state === "own") fail("This is your own invitation link. Send it to the person you want to talk to.");
      if (state === "invalid") fail("This invitation link is no longer valid.");
      const id = convoId(me(), l.creator);
      if (state === "joined") return { convo: id, creator: l.creator };
      const [a, b] = [me(), l.creator].sort();
      await run(`INSERT INTO chat_convos (id, a_key, b_key, created_by, created_at, status) VALUES ($1,$2,$3,$4,$5,'active')
                 ON CONFLICT (id) DO UPDATE SET status = 'active', shadow = FALSE`, [id, a, b, l.creator, now()]);
      await run("UPDATE chat_invites SET used_by = $2, used_at = $3 WHERE token = $1", [l.token, me(), now()]);
      return { convo: id, creator: l.creator };
    });
    refresh(me(), result.creator);
    announcePresence(me()).catch(() => {});
    return { convo: result.convo };
  });

  // ------------------------------------------------ archive, block, report
  handle("archive", {}, async ({ convo, on }) => {
    const acc = await access(me(), convo);
    if (acc.group) fail("The group chat can't be archived.");
    if (on) await q("INSERT INTO chat_archived (owner, convo) VALUES ($1,$2) ON CONFLICT DO NOTHING", [me(), convo]);
    else await q("DELETE FROM chat_archived WHERE owner = $1 AND convo = $2", [me(), convo]);
    refresh(me());
  });

  handle("block", {}, async ({ user, on }) => {
    const target = keyOf(user);
    if (target === me() || !(await getUser(target))) fail("User not found.");
    if (on) {
      await q("INSERT INTO chat_blocks (blocker, blocked, time) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [me(), target, now()]);
      io.to("user:" + target).emit("presence", { key: me(), online: false }); // I simply look offline to them; no notice is sent
    } else {
      await q("DELETE FROM chat_blocks WHERE blocker = $1 AND blocked = $2", [me(), target]);
      const linked = (await q("SELECT 1 FROM chat_convos WHERE id = $1 AND status = 'active'", [convoId(me(), target)])).rowCount;
      if (linked) io.to("user:" + target).emit("presence", { key: me(), online: online.has(me()) });
    }
    refresh(me());
  });

  handle("report", {}, async ({ user, reason }) => {
    const target = keyOf(user);
    if (target === me() || !(await getUser(target))) fail("User not found.");
    reason = clean(reason, 500);
    if (reason.length < 5) fail("Please describe the problem in a few words.");
    const open = await q("SELECT 1 FROM chat_reports WHERE reporter = $1 AND target = $2 AND status = 'open'", [me(), target]);
    if (open.rowCount) fail("You have already reported this person. Our team will review it.");
    await q("INSERT INTO chat_reports (reporter, target, reason, time) VALUES ($1,$2,$3,$4)", [me(), target, reason, now()]);
    pingStaff();
  });

  // ================================================ ADMINISTRATION
  // Opening the dashboard needs the password again, even on a signed-in device. It unlocks this connection for 30 minutes.
  handle("adminAuth", {}, async ({ password }) => {
    const u = await getUser(me());
    if (!u || u.role === "user") fail("You don't have permission to do that.", { forbidden: true });
    if (lockedOut(me())) fail("Too many wrong attempts. Please try again in a few minutes.");
    if (!checkPassword(password, u.pass)) { wrongPassword(me()); fail("That password is not correct."); }
    failures.delete(me());
    socket.data.adminUntil = now() + 30 * 60e3;
    return { role: u.role };
  });
  handle("adminLock", {}, async () => { socket.data.adminUntil = 0; });

  handle("admin.stats", { role: "support" }, async () => {
    const t = now(), day = 24 * HOUR;
    const one = async (sql, p = []) => Number((await q(sql, p)).rows[0].n);
    const series = async (table, col) => {
      const r = (await q(
        `SELECT to_char(to_timestamp(${col} / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d, COUNT(*) AS n
         FROM ${table} WHERE ${col} > $1 GROUP BY 1`, [t - 14 * day])).rows;
      const map = new Map(r.map((x) => [x.d, Number(x.n)]));
      return Array.from({ length: 14 }, (_, i) => {
        const d = new Date(t - (13 - i) * day).toISOString().slice(0, 10);
        return { day: d, n: map.get(d) || 0 };
      });
    };
    return {
      stats: {
        users: await one("SELECT COUNT(*) AS n FROM chat_users"),
        onlineNow: online.size,
        active: await one("SELECT COUNT(*) AS n FROM chat_users WHERE last_seen > $1", [t - 7 * day]),
        banned: await one("SELECT COUNT(*) AS n FROM chat_users WHERE banned"),
        suspended: await one("SELECT COUNT(*) AS n FROM chat_users WHERE suspended_until > $1", [t]),
        conversations: (await one("SELECT COUNT(*) AS n FROM chat_convos WHERE status = 'active'")) + 1,
        activePrivate: await one(
          `SELECT COUNT(*) AS n FROM chat_convos c WHERE c.status = 'active'
             AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.convo = c.id AND m.time > $1)`, [t - 7 * day]),
        messages: await one("SELECT COUNT(*) AS n FROM chat_messages WHERE NOT gone"),
        reportedUsers: await one("SELECT COUNT(DISTINCT target) AS n FROM chat_reports WHERE status = 'open'"),
        pendingNames: await one("SELECT COUNT(*) AS n FROM chat_users WHERE name_status = 'flagged'"),
      },
      signups: await series("chat_users", "created_at"),
      messages: await series("chat_messages", "time"),
      recent: await auditRows(8),
    };
  });
  const auditRows = async (limit) => (await q(
    `SELECT a.*, u.display_name AS admin_name FROM chat_audit a LEFT JOIN chat_users u ON u.key = a.admin_key ORDER BY a.id DESC LIMIT $1`, [limit])).rows
    .map((a) => ({ id: Number(a.id), admin: a.admin_name || a.admin_key, action: a.action, target: a.target, detail: a.detail, time: Number(a.time) }));
  handle("admin.audit", { role: "support" }, async () => ({ rows: await auditRows(200) }));

  const adminUser = (u) => ({
    ...pub(u), role: u.role, createdAt: Number(u.created_at), lastSeen: Number(u.last_seen), online: online.has(u.key),
    banned: u.banned, suspendedUntil: Number(u.suspended_until) > now() ? Number(u.suspended_until) : 0,
    restrictedUntil: Number(u.restricted_until) > now() ? Number(u.restricted_until) : 0,
    nameStatus: u.name_status, mustRename: u.must_rename,
  });
  handle("admin.users", { role: "support" }, async ({ query, filter }) => {
    const like = "%" + clean(query, 40).replace(/[\\%_]/g, "\\$&") + "%";
    const where = { banned: "AND banned", suspended: `AND suspended_until > ${now()}`, restricted: `AND restricted_until > ${now()}`,
      staff: "AND role <> 'user'", flagged: "AND name_status = 'flagged'" }[filter] || "";
    const rows = (await q(
      `SELECT * FROM chat_users WHERE (name ILIKE $1 OR display_name ILIKE $1) ${where} ORDER BY created_at DESC LIMIT 100`, [like])).rows;
    return { users: rows.map(adminUser) };
  });
  handle("admin.user", { role: "support" }, async ({ user }) => {
    const u = await getUser(keyOf(user));
    if (!u) fail("User not found.");
    const history = (await q(
      `SELECT e.*, a.display_name AS admin_name FROM chat_enforcements e LEFT JOIN chat_users a ON a.key = e.admin_key
       WHERE e.user_key = $1 ORDER BY e.id DESC LIMIT 100`, [u.key])).rows
      .map((e) => ({ id: Number(e.id), type: e.type, reason: e.reason, admin: e.admin_name || e.admin_key, time: Number(e.time), until: Number(e.until) }));
    const moderation = (await q("SELECT * FROM chat_moderation WHERE user_key = $1 ORDER BY id DESC LIMIT 50", [u.key])).rows.map(modOut);
    const reports = (await q(
      `SELECT r.*, ru.display_name AS reporter_name FROM chat_reports r LEFT JOIN chat_users ru ON ru.key = r.reporter
       WHERE r.target = $1 ORDER BY r.id DESC LIMIT 50`, [u.key])).rows.map(reportOut);
    const counts = (await q(
      `SELECT (SELECT COUNT(*) FROM chat_messages WHERE lower(sender) = $1 AND NOT gone) AS messages,
              (SELECT COUNT(*) FROM chat_convos WHERE status = 'active' AND (a_key = $1 OR b_key = $1)) AS convos`, [u.key])).rows[0];
    return { user: { ...adminUser(u), messages: Number(counts.messages), convos: Number(counts.convos) }, history, moderation, reports };
  });
  const modOut = (m) => ({ id: Number(m.id), user: m.user_key, field: m.field, value: m.value, verdict: m.verdict, reason: m.reason,
    time: Number(m.time), reviewedBy: m.reviewed_by, review: m.review, reviewTime: Number(m.review_time) });
  const reportOut = (r) => ({ id: Number(r.id), reporter: r.reporter_name || r.reporter, target: r.target, targetName: r.target_name,
    reason: r.reason, time: Number(r.time), status: r.status, note: r.note || "", resolvedBy: r.resolved_by || "" });

  // Shared safety rules for acting on another account.
  async function targetFor(admin, user) {
    const t = await getUser(keyOf(user));
    if (!t) fail("User not found.");
    if (t.key === admin.key) fail("You can't apply this to your own account.");
    if (t.role !== "user" && admin.role !== "super") fail("Only a Super Administrator can act on another administrator.");
    return t;
  }
  const needReason = (reason) => { reason = clean(reason, 300); if (reason.length < 3) fail("A reason is required."); return reason; };

  // Warning → restriction → suspension → permanent ban. Every action needs a reason and is recorded.
  handle("admin.enforce", { role: "moderator" }, async ({ user, type, reason, hours }, admin) => {
    if (!["warning", "restriction", "suspension", "ban"].includes(type)) fail("Unknown action.");
    if (type === "ban" && admin.role !== "super") fail("Only a Super Administrator can permanently ban an account.", { forbidden: true });
    const t = await targetFor(admin, user);
    reason = needReason(reason);
    let until = 0;
    if (type === "restriction" || type === "suspension") {
      hours = Number(hours);
      const max = admin.role === "super" ? 8760 : 720;
      if (!(hours >= 1 && hours <= max)) fail(`Choose a duration between 1 hour and ${max / 24} days.`);
      until = now() + hours * HOUR;
    }
    await tx(async (run) => {
      await run("INSERT INTO chat_enforcements (user_key, admin_key, type, reason, time, until) VALUES ($1,$2,$3,$4,$5,$6)", [t.key, admin.key, type, reason, now(), until]);
      if (type === "restriction") await run("UPDATE chat_users SET restricted_until = $2 WHERE key = $1", [t.key, until]);
      if (type === "suspension") await run("UPDATE chat_users SET suspended_until = $2, sv = sv + 1 WHERE key = $1", [t.key, until]);
      if (type === "ban") await run("UPDATE chat_users SET banned = TRUE, sv = sv + 1 WHERE key = $1", [t.key]);
      await audit(run, admin.key, type, t.key, reason + (until ? ` (until ${new Date(until).toISOString()})` : ""));
    });
    if (type === "ban") kick(t.key, "This account has been permanently banned. Reason: " + reason);
    else if (type === "suspension") kick(t.key, `This account is suspended until ${new Date(until).toUTCString()}. Reason: ${reason}`);
    else refresh(t.key);
    if (type === "ban" || type === "suspension") io.to("authed").emit("onlineCount", online.size);
  });

  handle("admin.lift", { role: "moderator" }, async ({ user, type, reason }, admin) => {
    if (!["ban", "suspension", "restriction"].includes(type)) fail("Unknown action.");
    if (type === "ban" && admin.role !== "super") fail("Only a Super Administrator can unban an account.", { forbidden: true });
    const t = await targetFor(admin, user);
    reason = needReason(reason);
    const label = { ban: "unban", suspension: "unsuspend", restriction: "unrestrict" }[type];
    await tx(async (run) => {
      if (type === "ban") await run("UPDATE chat_users SET banned = FALSE WHERE key = $1", [t.key]);
      if (type === "suspension") await run("UPDATE chat_users SET suspended_until = 0 WHERE key = $1", [t.key]);
      if (type === "restriction") await run("UPDATE chat_users SET restricted_until = 0 WHERE key = $1", [t.key]);
      await run("INSERT INTO chat_enforcements (user_key, admin_key, type, reason, time) VALUES ($1,$2,$3,$4,$5)", [t.key, admin.key, label, reason, now()]);
      await audit(run, admin.key, label, t.key, reason);
    });
    refresh(t.key);
  });

  handle("admin.role", { role: "super" }, async ({ user, role }, admin) => {
    if (!(role in ROLES)) fail("Unknown role.");
    const t = await getUser(keyOf(user));
    if (!t) fail("User not found.");
    if (t.key === admin.key) fail("You can't change your own administrator role.");
    if (ADMIN_USERNAMES.includes(t.key) && role !== "super") fail("This Super Administrator is set in the server settings and can't be changed here.");
    await tx(async (run) => {
      await run("UPDATE chat_users SET role = $2, sv = sv + 1 WHERE key = $1", [t.key, role]);
      await audit(run, admin.key, "role", t.key, `${t.role} → ${role}`);
    });
    kick(t.key, "Your account permissions changed. Please sign in again.");
  });

  // ---- flagged names
  handle("admin.names", { role: "moderator" }, async () => {
    const users = (await q("SELECT * FROM chat_users WHERE name_status = 'flagged' ORDER BY created_at DESC LIMIT 100")).rows.map(adminUser);
    const log = (await q("SELECT * FROM chat_moderation ORDER BY id DESC LIMIT 100")).rows.map(modOut);
    return { users, log };
  });
  handle("admin.nameReview", { role: "moderator" }, async ({ user, action, reason }, admin) => {
    if (!["approve", "rename", "verify", "unverify"].includes(action)) fail("Unknown action.");
    const t = await targetFor(admin, user);
    reason = action === "rename" ? needReason(reason) : clean(reason, 300);
    await tx(async (run) => {
      if (action === "approve") await run("UPDATE chat_users SET name_status = 'ok' WHERE key = $1", [t.key]);
      if (action === "rename") await run("UPDATE chat_users SET name_status = 'rejected', must_rename = TRUE, verified = FALSE WHERE key = $1", [t.key]);
      if (action === "verify") await run("UPDATE chat_users SET verified = TRUE, name_status = 'ok' WHERE key = $1", [t.key]);
      if (action === "unverify") await run("UPDATE chat_users SET verified = FALSE WHERE key = $1", [t.key]);
      await run(`UPDATE chat_moderation SET reviewed_by = $2, review = $3, review_time = $4 WHERE user_key = $1 AND reviewed_by IS NULL`, [t.key, admin.key, action, now()]);
      await run("INSERT INTO chat_moderation (user_key, field, value, verdict, reason, time, reviewed_by, review, review_time) VALUES ($1,'review',$2,$3,$4,$5,$6,$3,$5)",
        [t.key, t.display_name, action, reason, now(), admin.key]);
      await audit(run, admin.key, "name " + action, t.key, reason || t.display_name);
    });
    refresh(t.key); announcePartners(t.key);
  });

  // ---- reports
  handle("admin.reports", { role: "support" }, async () => {
    const rows = (await q(
      `SELECT r.*, ru.display_name AS reporter_name, tu.display_name AS target_name FROM chat_reports r
       LEFT JOIN chat_users ru ON ru.key = r.reporter LEFT JOIN chat_users tu ON tu.key = r.target
       ORDER BY (r.status = 'open') DESC, r.id DESC LIMIT 200`)).rows.map(reportOut);
    return { reports: rows };
  });
  handle("admin.reportResolve", { role: "moderator" }, async ({ id, note }, admin) => {
    note = needReason(note);
    const r = await tx(async (run) => {
      const x = await run("UPDATE chat_reports SET status = 'resolved', resolved_by = $2, note = $3, resolved_at = $4 WHERE id = $1 AND status = 'open' RETURNING target",
        [Number(id) || 0, admin.key, note, now()]);
      if (x.rowCount) await audit(run, admin.key, "report resolved", x.rows[0].target, note);
      return x;
    });
    if (!r.rowCount) fail("Report not found.");
  });

  // ---- announcements
  handle("admin.annList", { role: "support" }, async () => ({
    announcements: (await q(`SELECT a.*, u.display_name AS by_name FROM chat_announcements a LEFT JOIN chat_users u ON u.key = a.created_by ORDER BY a.id DESC LIMIT 200`)).rows.map(annOut),
  }));
  handle("admin.annSave", { role: "super" }, async ({ id, title, body, priority, audience, pinned, hours, keepExpiry }, admin) => {
    title = clean(title, 120); body = String(body ?? "").trim().slice(0, 2000);
    if (title.length < 3) fail("Give the announcement a title.");
    if (!["low", "normal", "high", "urgent"].includes(priority)) fail("Choose a priority.");
    if (!["all", "members", "staff"].includes(audience)) fail("Choose who can see it.");
    hours = Number(hours) || 0;
    if (hours < 0 || hours > 8760) fail("Choose a valid duration.");
    const expires = hours ? now() + hours * HOUR : 0;
    await tx(async (run) => {
      if (id) {
        const r = await run(
          `UPDATE chat_announcements SET title=$2, body=$3, priority=$4, audience=$5, pinned=$6,
             expires_at = CASE WHEN $7::boolean THEN expires_at ELSE $8::bigint END, updated_at=$9 WHERE id=$1`,
          [Number(id), title, body, priority, audience, !!pinned, !!keepExpiry, expires, now()]);
        if (!r.rowCount) fail("Announcement not found.");
        await audit(run, admin.key, "announcement edited", "#" + id, title);
      } else {
        const r = await run(
          `INSERT INTO chat_announcements (title, body, priority, audience, pinned, expires_at, created_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING id`, [title, body, priority, audience, !!pinned, expires, admin.key, now()]);
        await audit(run, admin.key, "announcement published", "#" + r.rows[0].id, title);
      }
    });
    io.to("authed").emit("announce", { title: id ? null : title, priority });
  });
  handle("admin.annDelete", { role: "super" }, async ({ id }, admin) => {
    await tx(async (run) => {
      const r = await run("DELETE FROM chat_announcements WHERE id = $1 RETURNING title", [Number(id) || 0]);
      if (!r.rowCount) fail("Announcement not found.");
      await audit(run, admin.key, "announcement deleted", "#" + id, r.rows[0].title);
    });
    io.to("authed").emit("announce", { title: null });
  });

  // ---- clearing messages (Super Administrator only). Administrators see who is in a conversation, never what was said.
  handle("admin.convos", { role: "super" }, async ({ query }) => {
    const like = "%" + clean(query, 40).replace(/[\\%_]/g, "\\$&") + "%";
    const rows = (await q(
      `SELECT c.id, a.display_name AS an, b.display_name AS bn, a.name AS au, b.name AS bu,
              (SELECT COUNT(*) FROM chat_messages m WHERE m.convo = c.id AND NOT m.gone) AS n,
              (SELECT MAX(time) FROM chat_messages m WHERE m.convo = c.id) AS last
       FROM chat_convos c JOIN chat_users a ON a.key = c.a_key JOIN chat_users b ON b.key = c.b_key
       WHERE c.status = 'active' AND (a.display_name ILIKE $1 OR b.display_name ILIKE $1 OR a.name ILIKE $1 OR b.name ILIKE $1)
       ORDER BY last DESC NULLS LAST LIMIT 100`, [like])).rows;
    const g = (await q("SELECT COUNT(*) AS n, MAX(time) AS last FROM chat_messages WHERE convo = 'group' AND NOT gone")).rows[0];
    return {
      convos: [{ id: "group", label: "Everyone (group chat)", messages: Number(g.n), last: Number(g.last) || 0 },
        ...rows.map((c) => ({ id: c.id, label: `${c.an} (@${c.au}) and ${c.bn} (@${c.bu})`, messages: Number(c.n), last: Number(c.last) || 0 }))],
    };
  });
  handle("admin.clear", { role: "super" }, async ({ scope, convos, mode, reason, confirm, password }, admin) => {
    reason = needReason(reason);
    if (!["hide", "delete"].includes(mode)) fail("Choose how the messages should be cleared.");
    let ids = null;
    if (scope === "all") {
      // Platform-wide clearing needs the exact phrase AND the password again.
      if (confirm !== "CLEAR ALL MESSAGES") fail("Type CLEAR ALL MESSAGES to confirm.");
      const u = await getUser(admin.key);
      if (!checkPassword(password, u.pass)) fail("That password is not correct.");
    } else {
      ids = [...new Set((Array.isArray(convos) ? convos : []).map(String))].slice(0, 200);
      if (!ids.length) fail("Choose at least one conversation.");
      const known = new Set((await q("SELECT id FROM chat_convos WHERE id = ANY($1)", [ids])).rows.map((x) => x.id));
      if (ids.some((id) => id !== "group" && !known.has(id))) fail("Conversation not found.");
    }
    const count = await tx(async (run) => {
      const where = ids ? "convo = ANY($1)" : "TRUE", params = ids ? [ids] : [];
      const r = mode === "delete"
        ? await run(`DELETE FROM chat_messages WHERE ${where}`, params)
        : await run(`UPDATE chat_messages SET gone = TRUE WHERE NOT gone AND ${where}`, params);
      if (mode === "hide") await run(`DELETE FROM chat_pins WHERE ${ids ? "convo = ANY($1)" : "TRUE"}`, params);
      await audit(run, admin.key, scope === "all" ? "cleared ALL messages" : "cleared messages",
        ids ? ids.join(", ").slice(0, 200) : "entire platform",
        `${r.rowCount} messages, ${mode === "delete" ? "permanently deleted" : "removed from chats (stored copy kept)"}. Reason: ${reason}`);
      return r.rowCount;
    });
    if (!ids) io.to("authed").emit("chatCleared", { all: true });
    else for (const id of ids) {
      if (id === "group") io.to("authed").emit("chatCleared", { convo: id });
      else for (const k of id.slice(3).split("|")) io.to("user:" + k).emit("chatCleared", { convo: id });
    }
    return { count };
  });

  // ---- custom name-filter words
  handle("admin.words", { role: "moderator" }, async () => ({
    words: (await q("SELECT word, kind, added_by, time FROM chat_modwords ORDER BY time DESC")).rows.map((w) => ({ ...w, time: Number(w.time) })),
  }));
  handle("admin.wordSave", { role: "super" }, async ({ word, kind, remove }, admin) => {
    word = clean(word, 40).toLowerCase();
    if (word.length < 2) fail("Enter a word of at least 2 characters.");
    await tx(async (run) => {
      if (remove) await run("DELETE FROM chat_modwords WHERE word = $1", [word]);
      else {
        if (!["block", "allow"].includes(kind)) fail("Choose block or allow.");
        await run(`INSERT INTO chat_modwords (word, kind, added_by, time) VALUES ($1,$2,$3,$4)
                   ON CONFLICT (word) DO UPDATE SET kind = EXCLUDED.kind, added_by = EXCLUDED.added_by, time = EXCLUDED.time`, [word, kind, admin.key, now()]);
      }
      await audit(run, admin.key, remove ? "filter word removed" : "filter word " + kind, word);
    });
    await loadCustomWords();
  });
  handle("admin.testName", { role: "moderator" }, async ({ name }) => {
    const r = mod.checkName(clean(name, 60).split(" "));
    return { verdict: r.verdict, reason: r.reason, scripts: r.scripts };
  });

  // ------------------------------------------------ leaving
  socket.on("disconnect", async () => {
    const key = me();
    if (!key) return;
    const n = (online.get(key) || 1) - 1;
    if (n <= 0) online.delete(key); else online.set(key, n);
    try {
      await q("UPDATE chat_users SET last_seen = $2 WHERE key = $1", [key, now()]);
      await announcePresence(key);
    } catch (e) { console.error(e); }
  });
});

const PORT = process.env.PORT || 3000;
init(skeleton).then(loadCustomWords).then(async () => {
  if (ADMIN_USERNAMES.length) await q("UPDATE chat_users SET role = 'super' WHERE key = ANY($1) AND role <> 'super'", [ADMIN_USERNAMES]);
  server.listen(PORT, () => console.log(`Chat running on port ${PORT} (storage: postgres)`));
}).catch((e) => { console.error("Could not start:", e); process.exit(1); });
