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
const inConvo = (convo, key) => convo === "group" || convo.slice(3).split("|").includes(key);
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
  const list = await store.listUsers();
  list.sort((a, b) => a.name.localeCompare(b.name));
  io.to("authed").emit("users", list.map((u) => ({ name: u.name, about: u.about || "", online: online.has(keyOf(u.name)) })));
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
    ack({ ok: true, name: user.name, about: user.about || "", token: makeToken(key), nicknames: await store.getNicknames(key) });
    await broadcastUsers();
  }));

  socket.on("history", safe(async (other, ack) => {
    if (!socket.data.key || typeof ack !== "function") return;
    const target = other ? await store.getUser(keyOf(String(other))) : null;
    if (other && !target) return ack({ ok: false, error: "User not found." });
    const convo = convoOf(socket.data.name, target?.name);
    ack({
      ok: true,
      messages: await store.history(convo, socket.data.key),
      seenUpTo: target ? await store.getRead(keyOf(target.name), convo) : 0, // how far the other person has read
    });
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
    const convo = convoOf(socket.data.name, to);
    let replyTo = null;
    if (data?.replyTo != null) {
      const original = await store.getMessage(data.replyTo);
      if (original && original.convo === convo && !original.deleted) replyTo = original.id;
    }
    const saved = await store.addMessage(convo, { from: socket.data.name, to, text, time: now, replyTo });
    const msg = { id: saved.id, from: saved.from, to: saved.to, text: saved.text, time: saved.time, deleted: false, reply: saved.reply };
    if (to) io.to("user:" + keyOf(to)).to("user:" + socket.data.key).emit("message", msg);
    else io.to("authed").emit("message", msg);
  }));

  // I have seen this private chat up to message `id`. Tells the other person.
  socket.on("read", safe(async (data) => {
    if (!socket.data.key || !data?.with) return;
    const msg = await store.getMessage(data.id);
    const otherKey = keyOf(String(data.with));
    if (!msg || msg.convo !== convoOf(socket.data.key, otherKey) || otherKey === socket.data.key) return;
    await store.setRead(socket.data.key, msg.convo, msg.id);
    io.to("user:" + otherKey).emit("seen", { by: socket.data.name, id: msg.id });
  }));

  // Delete a message: for everyone (sender only) or just for me.
  socket.on("deleteMessage", safe(async (data, ack) => {
    if (!socket.data.key) return;
    const reply = typeof ack === "function" ? ack : () => {};
    const msg = await store.getMessage(data?.id);
    if (!msg || !inConvo(msg.convo, socket.data.key)) return reply({ ok: false, error: "Message not found." });
    if (data?.forEveryone) {
      if (keyOf(msg.from) !== socket.data.key) return reply({ ok: false, error: "You can only delete your own messages for everyone." });
      await store.deleteForEveryone(msg.id);
      const target = msg.to ? io.to("user:" + keyOf(msg.to)).to("user:" + socket.data.key) : io.to("authed");
      target.emit("messageDeleted", { id: msg.id });
    } else {
      await store.hideMessage(socket.data.key, msg.id);
      io.to("user:" + socket.data.key).emit("messageHidden", { id: msg.id });
    }
    reply({ ok: true });
  }));

  // Clear a chat for me only. Other people keep their copy.
  socket.on("clearChat", safe(async (other, ack) => {
    if (!socket.data.key) return;
    const reply = typeof ack === "function" ? ack : () => {};
    const target = other ? await store.getUser(keyOf(String(other))) : null;
    if (other && !target) return reply({ ok: false, error: "User not found." });
    await store.clearChat(socket.data.key, convoOf(socket.data.name, target?.name));
    reply({ ok: true });
    io.to("user:" + socket.data.key).emit("chatCleared", { with: target ? target.name : null });
  }));

  socket.on("setAbout", safe(async (text, ack) => {
    if (!socket.data.key) return;
    const about = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
    await store.setAbout(socket.data.key, about);
    if (typeof ack === "function") ack({ ok: true, about });
    await broadcastUsers();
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
