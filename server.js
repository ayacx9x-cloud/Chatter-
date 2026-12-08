const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const store = require("./store");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });
app.use(express.static(path.join(__dirname, "public")));

const MAX_MSG = 1000;
const SECRET = process.env.SESSION_SECRET ||
  (process.env.DATABASE_URL
    ? crypto.createHash("sha256").update("chat:" + process.env.DATABASE_URL).digest("hex")
    : crypto.randomBytes(32).toString("hex"));

// ---- helpers
const keyOf = (name) => name.toLowerCase();
const convoOf = (a, b) => (b ? "dm:" + [keyOf(a), keyOf(b)].sort().join("|") : "group");
const validName = (n) => /^[A-Za-z0-9_\- ]{2,20}$/.test(n);

function hashPassword(pw, salt = crypto.randomBytes(16).toString("hex")) {
  return salt + ":" + crypto.scryptSync(pw, salt, 32).toString("hex");
}
function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(":");
  const a = Buffer.from(hash, "hex");
  const b = crypto.scryptSync(pw, salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const sign = (key) => crypto.createHmac("sha256", SECRET).update(key).digest("hex");
const makeToken = (key) => Buffer.from(key).toString("base64url") + "." + sign(key);
function readToken(token) {
  const [k, sig] = String(token || "").split(".");
  if (!k || !sig) return null;
  const key = Buffer.from(k, "base64url").toString();
  const good = sign(key);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good)) ? key : null;
}

// ---- presence
const online = new Map(); // user key -> number of open connections
async function broadcastUsers() {
  const names = await store.listUsers();
  names.sort((a, b) => a.localeCompare(b));
  io.to("authed").emit("users", names.map((name) => ({ name, online: online.has(keyOf(name)) })));
}

io.on("connection", (socket) => {
  let lastSent = 0, lastLogin = 0;
  const safe = (fn) => async (...args) => {
    try { await fn(...args); }
    catch (e) {
      console.error(e);
      const ack = args[args.length - 1];
      if (typeof ack === "function") ack({ ok: false, error: "Something went wrong. Please try again." });
    }
  };

  socket.on("login", safe(async (data, ack) => {
    if (typeof ack !== "function") return;
    if (socket.data.key) return ack({ ok: false, error: "Already signed in." });
    let user = null, key = null;

    if (data?.token) {
      key = readToken(data.token);
      user = key && (await store.getUser(key));
      if (!user) return ack({ ok: false, expired: true });
    } else {
      const now = Date.now();
      if (now - lastLogin < 1000) return ack({ ok: false, error: "Please wait a moment and try again." });
      lastLogin = now;
      const name = String(data?.name ?? "").replace(/\s+/g, " ").trim();
      const password = String(data?.password ?? "");
      if (!validName(name)) return ack({ ok: false, error: "Username must be 2–20 letters, numbers, spaces, _ or -." });
      if (password.length < 4 || password.length > 100) return ack({ ok: false, error: "Password must be at least 4 characters." });
      key = keyOf(name);
      user = await store.getUser(key);
      if (user) {
        if (!checkPassword(password, user.pass)) return ack({ ok: false, error: "That username is taken, and the password doesn't match." });
      } else {
        user = { name, pass: hashPassword(password) };
        await store.createUser(key, user.name, user.pass);
      }
    }

    socket.data.key = key;
    socket.data.name = user.name;
    socket.join("authed");
    socket.join("user:" + key);
    online.set(key, (online.get(key) || 0) + 1);
    ack({ ok: true, name: user.name, token: makeToken(key), nicknames: await store.getNicknames(key) });
    await broadcastUsers();
  }));

  socket.on("history", safe(async (other, ack) => {
    if (!socket.data.key || typeof ack !== "function") return;
    const target = other ? await store.getUser(keyOf(String(other))) : null;
    if (other && !target) return ack({ ok: false, error: "User not found." });
    ack({ ok: true, messages: await store.history(convoOf(socket.data.name, target?.name)) });
  }));

  socket.on("send", safe(async (data, ack) => {
    if (!socket.data.key) return;
    const now = Date.now();
    if (now - lastSent < 250) return;
    lastSent = now;
    const text = String(data?.text ?? "").trim().slice(0, MAX_MSG);
    if (!text) return;
    let to = null;
    if (data?.to) {
      const target = await store.getUser(keyOf(String(data.to)));
      if (!target) return typeof ack === "function" && ack({ ok: false, error: "User not found." });
      to = target.name;
    }
    const msg = { from: socket.data.name, to, text, time: now };
    await store.addMessage(convoOf(msg.from, to), msg);
    if (to) io.to("user:" + keyOf(to)).to("user:" + socket.data.key).emit("message", msg);
    else io.to("authed").emit("message", msg);
  }));

  // Save a personal name for another user. Only the person who set it ever sees it.
  socket.on("setNickname", safe(async (data, ack) => {
    if (!socket.data.key) return;
    const reply = typeof ack === "function" ? ack : () => {};
    const targetKey = keyOf(String(data?.user ?? ""));
    if (targetKey === socket.data.key) return reply({ ok: false, error: "You can't rename yourself." });
    if (!(await store.getUser(targetKey))) return reply({ ok: false, error: "User not found." });
    const nickname = String(data?.nickname ?? "").replace(/\s+/g, " ").trim().slice(0, 30);
    await store.setNickname(socket.data.key, targetKey, nickname);
    reply({ ok: true });
    io.to("user:" + socket.data.key).emit("nicknames", await store.getNicknames(socket.data.key));
  }));

  socket.on("typing", (data) => {
    if (!socket.data.key) return;
    const payload = { from: socket.data.name, to: data?.to ? String(data.to) : null, isTyping: !!data?.isTyping };
    if (payload.to) socket.to("user:" + keyOf(payload.to)).emit("typing", payload);
    else socket.to("authed").emit("typing", payload);
  });

  socket.on("disconnect", () => {
    const key = socket.data.key;
    if (!key) return;
    const n = (online.get(key) || 1) - 1;
    if (n <= 0) online.delete(key); else online.set(key, n);
    broadcastUsers().catch(console.error);
  });
});

const PORT = process.env.PORT || 3000;
store.init().then(() => {
  server.listen(PORT, () => console.log(`Chat running on port ${PORT} (storage: ${store.kind})`));
}).catch((e) => { console.error("Could not start storage:", e); process.exit(1); });
