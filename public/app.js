(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const socket = io();

  // ---------------------------------------------------------------- small helpers
  // Builds DOM nodes. Text from people is always added as text, never as HTML.
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "dataset") Object.assign(el.dataset, v);
      else if (k in el) el[k] = v;
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat(3)) if (kid != null && kid !== false) el.append(kid);
    return el;
  }
  const PATHS = {
    home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
    chat: "M4 5h16v11H9l-5 4z",
    archive: "M3 5h18v4H3zM5 9v10h14V9M10 13h4",
    block: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM5.6 5.6l12.8 12.8",
    bell: "M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 20a2 2 0 0 0 4 0",
    settings: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM4 12h2M18 12h2M12 4v2M12 18v2M6.3 6.3l1.4 1.4M16.3 16.3l1.4 1.4M6.3 17.7l1.4-1.4M16.3 7.7l1.4-1.4",
    shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z",
    lock: "M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3",
    pin: "M9 4h6l-1 6 3 3H7l3-3zM12 13v7",
    more: "M5 12h.01M12 12h.01M19 12h.01",
    back: "M15 5l-7 7 7 7",
    check: "M5 12.5l4.5 4.5L19 7.5",
    users: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 6.5M18 14.5a6 6 0 0 1 3.5 5.5",
    image: "M4 5h16v14H4zM4 16l4.5-4.5 3.5 3.5 3-3 5 5M9 9.5h.01",
    smile: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01",
    link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
  };
  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", name === "more" ? "3" : "1.8"); svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", PATHS[name]); svg.append(p);
    return svg;
  }
  const kids = (...k) => k.flat(3).filter((x) => x != null && x !== false);
  const COLORS = ["#2f8f6b", "#3b7dd8", "#8a5cd6", "#c2528b", "#c9633a", "#a8862a", "#3a9aa8", "#6b7a8f"];
  const initials = (name) => { const p = String(name || "?").trim().split(/\s+/); return ((p[0] || "?")[0] + (p.length > 1 ? p[p.length - 1][0] : "")).toUpperCase(); };
  const avatar = (u, cls = "", dot = false) =>
    h("div", { class: "avatar " + cls, style: `background:${COLORS[(u && u.color) || 0]}` }, initials(u && u.name), dot && h("span", { class: "dot", title: "Online" }));
  const verifiedMark = (u) => u && u.verified ? h("span", { class: "verified", title: "Name verified by an administrator" }, icon("check")) : null;

  const pad = (n) => String(n).padStart(2, "0");
  const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const fmtDay = (t) => new Date(t).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const fmtDate = (t) => t ? new Date(t).toLocaleString([], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
  function fmtShort(t) {
    const d = new Date(t), n = new Date();
    if (d.toDateString() === n.toDateString()) return fmtTime(t);
    return d.toLocaleDateString([], { day: "numeric", month: "short" });
  }

  const raw = (ev, data) => new Promise((res) => socket.emit(ev, data || {}, res));
  let unlocking = null;
  // Calls the server. If an administrator action needs the password again, asks for it and retries once.
  async function rpc(ev, data) {
    let r = await raw(ev, data);
    if (r && r.adminLocked) {
      unlocking = unlocking || unlockAdmin().finally(() => { unlocking = null; });
      if (await unlocking) r = await raw(ev, data);
    }
    return r;
  }

  function toast(title, text, opts = {}) {
    const el = h("div", { class: "toast" + (opts.bad ? " bad" : ""), onclick: () => { el.remove(); opts.onClick && opts.onClick(); } },
      h("b", {}, title), text && h("span", {}, text));
    $("toasts").append(el);
    setTimeout(() => el.remove(), opts.ms || 5000);
  }
  const oops = (r) => toast("Couldn't do that", (r && r.error) || "Please try again.", { bad: true });

  // A dialog with optional form fields. Resolves to the entered values, or null if cancelled.
  // `submit(values)` may return an error message to keep the dialog open.
  function ask({ title, text, fields = [], ok = "OK", cancel = "Cancel", danger = false, submit, forced = false, wide = false, extra }) {
    return new Promise((resolve) => {
      const err = h("div", { class: "error", role: "alert" });
      const inputs = {};
      const body = fields.map((f) => {
        let input;
        if (f.type === "select") input = h("select", {}, f.options.map(([v, l]) => h("option", { value: v, selected: v === f.value }, l)));
        else if (f.type === "textarea") input = h("textarea", { maxLength: f.max || 2000, placeholder: f.placeholder || "", value: f.value || "" });
        else if (f.type === "checkbox") {
          input = h("input", { type: "checkbox", checked: !!f.value });
          inputs[f.name] = input;
          return h("label", { class: "check" }, input, h("span", {}, f.label));
        } else input = h("input", { type: f.type || "text", maxLength: f.max || 200, placeholder: f.placeholder || "", value: f.value || "", autocomplete: f.autocomplete || "off" });
        inputs[f.name] = input;
        return [h("label", {}, f.label), input, f.help && h("p", { class: "hint-line" }, f.help)];
      });
      const okBtn = h("button", { class: "btn" + (danger ? " danger" : ""), type: "submit" }, ok);
      const dlg = h("dialog", { class: wide ? "wide" : "" },
        h("form", { method: "dialog", onsubmit: async (e) => {
          e.preventDefault();
          const values = {};
          for (const [k, el] of Object.entries(inputs)) values[k] = el.type === "checkbox" ? el.checked : el.value;
          if (submit) {
            okBtn.disabled = true; err.textContent = "";
            const problem = await submit(values);
            okBtn.disabled = false;
            if (problem) { err.textContent = problem; return; }
          }
          done(values);
        } },
          h("h3", {}, title), text && h("p", { class: "lead" }, text), extra, body, err,
          h("div", { class: "actions" }, !forced && cancel && h("button", { class: "btn ghost", type: "button", onclick: () => done(null) }, cancel), okBtn)));
      function done(v) { dlg.close(); dlg.remove(); resolve(v); }
      dlg.addEventListener("cancel", (e) => { e.preventDefault(); if (!forced) done(null); });
      document.body.append(dlg);
      dlg.showModal();
      const first = Object.values(inputs)[0];
      if (first && first.type !== "checkbox") first.focus();
    });
  }
  const confirmBox = (title, text, ok = "Confirm", danger = false) => ask({ title, text, ok, danger }).then((v) => v !== null);

  // ---------------------------------------------------------------- state
  let me = null;
  let S = { convos: [], incoming: [], outgoing: [], blocks: [], announcements: [], annUnseen: 0, group: { unread: 0 }, warnings: [], nicknames: {}, onlineCount: 0 };
  let view = "home";
  let current = null;                 // open conversation id ("group" or "dm:a|b")
  let msgs = [], more = false;        // messages on screen
  let seenUpTo = 0, deliveredUpTo = 0, lastReadSent = 0, pins = [], pinsOpen = false, replyingTo = null, loadId = 0;
  const typers = new Map();           // convo id -> Map(user key -> timer)
  let adminTab = "overview";

  const getToken = () => { try { return localStorage.getItem("chat-token"); } catch { return null; } };
  const setToken = (t) => { try { t ? localStorage.setItem("chat-token", t) : localStorage.removeItem("chat-token"); } catch {} };
  const pref = (k, v) => { try { if (v === undefined) return localStorage.getItem("chat-" + k); localStorage.setItem("chat-" + k, v); } catch { return null; } };
  const nameOf = (key, fallback) => S.nicknames[key] || fallback || key;
  const convoOf = (id) => S.convos.find((c) => c.id === id);
  // Short text for a message in lists, replies, pins and notifications.
  const previewOf = (m) => m.deleted ? "Message deleted" : m.kind === "sticker" ? "Sticker " + (m.text || "") : m.kind === "gif" ? "GIF" : m.kind === "image" ? "Photo" + (m.text ? ": " + m.text : "") : m.text;
  const isStaff = () => me && me.role !== "user";
  const RANK = { user: 0, support: 1, moderator: 2, super: 3 };
  const can = (role) => me && RANK[me.role] >= RANK[role];
  const ROLE_LABEL = { user: "Member", support: "Support Administrator", moderator: "Moderator", super: "Super Administrator" };

  // ---------------------------------------------------------------- sign in / register
  const inviteFromUrl = new URLSearchParams(location.search).get("invite");
  if (inviteFromUrl) { try { sessionStorage.setItem("chat-invite", inviteFromUrl); } catch {} history.replaceState(null, "", location.pathname + location.hash); }

  function showAuth(message) {
    me = null; current = null;
    $("app").hidden = true; $("auth").hidden = false;
    $("authError").textContent = message || "";
    let pending = null; try { pending = sessionStorage.getItem("chat-invite"); } catch {}
    $("authLead").textContent = pending ? "You've been invited to a private conversation. Sign in or create an account to open it."
      : "Private, secure messaging with the people you know.";
  }
  function authTab(up) {
    $("tabUp").classList.toggle("on", up); $("tabIn").classList.toggle("on", !up);
    $("formUp").hidden = !up; $("formIn").hidden = up; $("authError").textContent = "";
  }
  $("tabIn").onclick = () => authTab(false);
  $("tabUp").onclick = () => authTab(true);
  $("formIn").addEventListener("submit", async (e) => {
    e.preventDefault();
    const r = await raw("login", { username: $("inUser").value, password: $("inPass").value });
    if (r.ok) { $("inPass").value = ""; boot(r); } else $("authError").textContent = r.error;
  });
  let checkTimer = null;
  $("upUser").addEventListener("input", () => {
    clearTimeout(checkTimer);
    const el = $("upUserState"), value = $("upUser").value.trim();
    el.className = "hint-line";
    if (!value) { el.textContent = "3–20 letters, numbers, dots or underscores. You sign in with this."; return; }
    el.textContent = "Checking…";
    checkTimer = setTimeout(async () => {
      const r = await raw("checkUsername", { username: value });
      if ($("upUser").value.trim() !== value || r.pending) return;
      el.textContent = r.message || ""; el.className = "hint-line " + (r.available ? "good" : "bad");
    }, 350);
  });
  $("formUp").addEventListener("submit", async (e) => {
    e.preventDefault();
    const r = await raw("register", { first: $("upFirst").value, last: $("upLast").value, username: $("upUser").value, password: $("upPass").value });
    if (r.ok) { $("upPass").value = ""; boot(r); } else $("authError").textContent = r.error;
  });

  function boot(res) {
    setToken(res.token);
    $("auth").hidden = true; $("app").hidden = false; $("banner").hidden = true;
    applySync(res);
    const hash = location.hash.slice(1);
    setView(["home", "messages", "archived", "blocked", "announcements", "settings", "admin"].includes(hash) ? hash : "home", true);
    checkInvite();
  }

  socket.on("connect", async () => {
    $("banner").hidden = true;
    const token = getToken();
    if (!token) return showAuth();
    const r = await raw("login", { token });
    if (r.ok) boot(r);
    else { if (r.expired || r.barred) setToken(null); showAuth(r.expired ? "Please sign in again." : r.error); }
  });
  socket.on("disconnect", () => { if (me) { $("banner").textContent = "Connection lost. Reconnecting…"; $("banner").hidden = false; } });
  socket.on("signedOut", ({ reason }) => { setToken(null); showAuth(reason || "You have been signed out."); });

  function signOut() { setToken(null); location.href = location.pathname; }

  // ---------------------------------------------------------------- sync
  let syncTimer = null;
  function resync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => { const r = await raw("sync"); if (r.ok) applySync(r); }, 180);
  }
  let forcedOpen = false;
  function applySync(res) {
    const keepOnline = new Map(S.convos.map((c) => [c.id, c.online]));
    S = res; me = res.me;
    void keepOnline;
    renderNav(); renderMeCard();
    if (view === "messages" || view === "archived") { renderList(); if (current && !convoOf(current)) closeChat(); }
    if (current) renderChatHead();
    if (view === "blocked" || view === "announcements") renderPage();
    if (view === "home") renderHomeAnn();
    composerState();
    runForced();
  }
  // Things the person must deal with before carrying on: warnings, and choosing a real name.
  async function runForced() {
    if (forcedOpen || !me) return;
    forcedOpen = true;
    try {
      for (const w of S.warnings) {
        await ask({ title: "A warning from the moderation team", text: w.reason + "\n\nSent " + fmtDate(w.time) + ". Further problems may lead to restrictions on your account.", ok: "I understand", forced: true });
        await raw("ackWarning", { id: w.id });
      }
      S.warnings = [];
      if (me.mustRename || !me.first) {
        await ask({
          title: me.mustRename ? "Please choose a different name" : "Add your real name",
          text: me.mustRename ? "An administrator has asked you to change your displayed name. Use your real first and last name."
            : "Chatter now shows people's real names. Please enter yours to continue.",
          fields: [{ name: "first", label: "First name", max: 30, value: me.mustRename ? "" : "" }, { name: "last", label: "Last name", max: 30 }],
          ok: "Save name", forced: true,
          submit: async (v) => { const r = await raw("setProfile", v); if (!r.ok) return r.error; me = r.me; return null; },
        });
        resync();
      }
    } finally { forcedOpen = false; }
  }

  // ---------------------------------------------------------------- navigation
  const NAV = [
    ["home", "Home", "home"], ["messages", "Private Messages", "chat"], ["archived", "Archived Chats", "archive"],
    ["blocked", "Blocked Users", "block"], ["announcements", "Announcements", "bell"], ["settings", "Settings", "settings"],
  ];
  function renderNav() {
    const active = S.convos.filter((c) => !c.archived), arch = S.convos.filter((c) => c.archived);
    const counts = {
      home: view === "home" ? 0 : S.group.unread,
      messages: active.reduce((n, c) => n + c.unread, 0) + S.incoming.length,
      archived: arch.reduce((n, c) => n + c.unread, 0),
      announcements: S.annUnseen,
    };
    const items = NAV.map(([id, label, ic]) => navItem(id, label, ic, counts[id]));
    if (isStaff()) items.push(h("div", { class: "nav-sep" }), navItem("admin", "Admin Dashboard", "shield", 0));
    $("navItems").replaceChildren(...items);
    const total = counts.home + counts.messages + counts.announcements;
    document.title = total ? `(${total}) Chatter` : "Chatter";
  }
  const navItem = (id, label, ic, count) =>
    h("button", { class: "nav-item" + (view === id ? " on" : ""), title: label, onclick: () => setView(id) },
      icon(ic), h("span", { class: "label" }, label), count ? h("span", { class: "badge" }, count > 99 ? "99+" : String(count)) : null);
  function renderMeCard() {
    $("meCard").replaceChildren(avatar(me, "sm"), h("div", { class: "who" }, h("b", {}, me.name, verifiedMark(me)), h("span", { class: "muted small" }, "@" + me.username)));
    $("meCard").onclick = () => setView("settings");
  }

  function setView(v, initial) {
    if (v === "admin" && !isStaff()) v = "home";
    view = v;
    if (!initial || location.hash) history.replaceState(null, "", "#" + v);
    const split = v === "messages" || v === "archived", chatView = v === "home" || split;
    $("app").classList.toggle("split", split); $("app").classList.toggle("wide", !split);
    $("list").hidden = !split; $("page").hidden = chatView;
    $("menu").hidden = true;
    if (v === "home") { openConvo("group"); }
    else if (split) {
      $("listTitle").textContent = v === "messages" ? "Private Messages" : "Archived Chats";
      $("newBtn").hidden = v !== "messages";
      const c = current && convoOf(current);
      if (!c || c.archived !== (v === "archived")) closeChat(); else showChat(true);
      renderList();
    } else { current = null; $("chat").hidden = true; $("empty").hidden = true; renderPage(); }
    if (v !== "home") renderHomeAnn();
    renderNav();
  }
  function closeChat() {
    current = null; $("chat").hidden = true; $("app").classList.remove("in-chat");
    $("empty").hidden = false;
    $("empty").replaceChildren(h("div", { class: "center-note" }, h("div", { class: "big" }, icon(view === "archived" ? "archive" : "lock")),
      h("h3", {}, view === "archived" ? "Archived chats" : "Your private messages"),
      h("p", {}, view === "archived" ? "Chats you archive are kept here, out of your main inbox. Select one to read it or restore it."
        : "To chat with someone, send them a friend request with the New button. Once they accept, your private conversation appears here.")));
  }
  function showChat(keep) { $("chat").hidden = false; $("empty").hidden = true; if (!keep) $("app").classList.add("in-chat"); }
  $("backBtn").append(icon("back"));
  $("backBtn").onclick = () => { $("app").classList.remove("in-chat"); closeChat(); renderList(); };

  // ---------------------------------------------------------------- conversation list
  function renderList() {
    const out = [];
    if (view === "messages") {
      if (S.incoming.length) {
        out.push(h("div", { class: "list-label" }, "Friend requests"));
        for (const inv of S.incoming) {
          out.push(h("div", { class: "card invite" },
            h("div", { class: "row", style: "padding:0" }, avatar(inv.other, "sm"),
              h("div", { class: "mid" }, h("span", { class: "name" }, inv.other.name, verifiedMark(inv.other)), h("span", { class: "muted small" }, "@" + inv.other.username + " sent you a friend request"))),
            h("div", { class: "actions" },
              h("button", { class: "btn small", onclick: () => respond(inv.id, true) }, "Accept"),
              h("button", { class: "btn small ghost", onclick: () => respond(inv.id, false) }, "Decline"))));
        }
      }
      if (S.outgoing.length) {
        out.push(h("div", { class: "list-label" }, "Friend requests you sent"));
        for (const inv of S.outgoing) {
          out.push(h("div", { class: "row" }, avatar(inv.other, "sm"),
            h("div", { class: "mid" }, h("span", { class: "name" }, inv.other.name), h("span", { class: "muted small" }, "Request sent " + fmtShort(inv.time) + " · waiting for them to accept")),
            h("button", { class: "btn small ghost", onclick: async () => { const r = await rpc("cancelInvite", { convo: inv.id }); if (!r.ok) oops(r); } }, "Cancel")));
        }
      }
    }
    const list = S.convos.filter((c) => c.archived === (view === "archived"))
      .sort((a, b) => ((b.last && b.last.time) || b.createdAt) - ((a.last && a.last.time) || a.createdAt));
    if (list.length && out.length) out.push(h("div", { class: "list-label" }, "Conversations"));
    for (const c of list) {
      const typing = typers.get(c.id) && typers.get(c.id).size;
      const preview = typing ? h("span", { class: "typing small" }, "typing…")
        : h("span", { class: "muted small" }, c.last ? (c.last.from === me.key ? "You: " : "") + previewOf(c.last) : "No messages yet");
      out.push(h("button", { class: "row" + (c.id === current ? " on" : ""), onclick: () => openConvo(c.id) },
        avatar(c.other, "", c.online),
        h("div", { class: "mid" }, h("span", { class: "name" }, nameOf(c.other.key, c.other.name), verifiedMark(c.other)), preview),
        h("div", { class: "end" }, c.last ? fmtShort(c.last.time) : "", c.unread ? h("span", { class: "badge" }, String(c.unread)) : c.blocked ? h("span", { class: "chip red" }, "Blocked") : null)));
    }
    if (!out.length) {
      out.push(h("div", { class: "center-note" }, h("div", { class: "big" }, icon(view === "archived" ? "archive" : "chat")),
        h("h3", {}, view === "archived" ? "Nothing archived" : "No conversations yet"),
        h("p", {}, view === "archived" ? "Use Archive in a conversation's menu to move it here." : "To chat with someone privately, you first need to send them a friend request. Once they accept, you can message each other."),
        view === "messages" && h("button", { class: "btn", style: "margin-top:14px", onclick: newConversation }, "Send a friend request")));
    }
    if (view === "messages" && (S.convos.length || S.incoming.length || S.outgoing.length)) {
      out.push(h("p", { class: "muted small", style: "margin:14px 10px 0" }, "To chat with someone new, send them a friend request with the New button. You can message each other once they accept."));
    }
    $("listBody").replaceChildren(...out);
  }
  async function respond(convo, accept) {
    const r = await rpc("respondInvite", { convo, accept });
    if (!r.ok) return oops(r);
    if (accept) { await syncNow(); openConvo(convo); }
  }
  async function syncNow() { const r = await raw("sync"); if (r.ok) applySync(r); }
  $("newBtn").onclick = () => newConversation();

  // ---------------------------------------------------------------- new conversation: find a person, or make a link
  function newConversation() {
    const results = h("div", { class: "stack", style: "margin-top:10px" });
    const search = h("input", { placeholder: "Search by name or username", maxLength: 40 });
    let timer = null;
    search.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const term = search.value.trim();
        if (term.length < 2) { results.replaceChildren(); return; }
        const r = await rpc("searchUsers", { query: term });
        if (search.value.trim() !== term) return;
        if (!r.users.length) { results.replaceChildren(h("p", { class: "muted small" }, "No one found with that name.")); return; }
        results.replaceChildren(...r.users.map((u) => {
          const btn = u.relation === "active" ? h("button", { class: "btn small ghost", type: "button", onclick: () => { dlg.close(); dlg.remove(); setView("messages"); openConvo(convoIdFor(u.key)); } }, "Open")
            : u.relation === "pending" ? h("span", { class: "chip" }, "Request pending")
              : h("button", { class: "btn small", type: "button", onclick: async (e) => {
                const x = await rpc("inviteUser", { user: u.key });
                if (!x.ok) return oops(x);
                e.target.replaceWith(h("span", { class: "chip green" }, x.active ? "Friends" : "Request sent"));
              } }, "Send friend request");
          return h("div", { class: "row", style: "padding:6px 0" }, avatar(u, "sm"),
            h("div", { class: "mid" }, h("span", { class: "name" }, u.name, verifiedMark(u)), h("span", { class: "muted small" }, "@" + u.username)), btn);
        }));
      }, 250);
    });
    const linkList = h("div", { class: "stack", style: "margin-top:10px" });
    const expiry = h("select", {}, [["24", "Expires in 24 hours"], ["1", "Expires in 1 hour"], ["168", "Expires in 7 days"], ["0", "Never expires"]].map(([v, l]) => h("option", { value: v }, l)));
    async function loadLinks() {
      const r = await rpc("listLinks");
      if (!r.ok) return;
      linkList.replaceChildren(...(r.links.length ? r.links.map((l) => {
        const url = location.origin + location.pathname + "?invite=" + l.token;
        const state = { active: ["green", "Active"], used: ["blue", "Used by " + l.usedBy], revoked: ["red", "Revoked"], expired: ["amber", "Expired"] }[l.state];
        return h("div", { class: "card", style: "padding:10px" },
          h("div", { class: "row-line", style: "justify-content:space-between;flex-wrap:wrap" },
            h("span", { class: "chip " + state[0] }, state[1]),
            h("span", { class: "muted small" }, "Created " + fmtShort(l.createdAt) + (l.state === "active" ? (l.expiresAt ? " · expires " + fmtDate(l.expiresAt) : " · no expiry") : ""))),
          l.state === "active" && h("div", { class: "form-row", style: "margin-top:8px" },
            h("input", { readOnly: true, value: url, onfocus: (e) => e.target.select() }),
            h("button", { class: "btn small", type: "button", onclick: async (e) => { try { await navigator.clipboard.writeText(url); e.target.textContent = "Copied"; } catch { e.target.textContent = "Select and copy"; } } }, "Copy"),
            h("button", { class: "btn small ghost", type: "button", onclick: async () => { const x = await rpc("revokeLink", { token: l.token }); if (!x.ok) oops(x); loadLinks(); } }, "Revoke")));
      }) : [h("p", { class: "muted small" }, "You have no invitation links yet.")]));
    }
    const dlg = h("dialog", { class: "wide" },
      h("h3", {}, "Send a friend request"),
      h("p", { class: "lead" }, "To chat with someone privately, you need to send them a friend request. When they accept, a private conversation opens between just the two of you."),
      h("div", { class: "cols2", style: "margin-top:12px" },
        h("div", {}, h("h3", { style: "font-size:15px" }, "Find someone by name"), h("p", { class: "muted small", style: "margin:4px 0 10px" }, "They can accept or decline your request."), search, results),
        h("div", {}, h("h3", { style: "font-size:15px" }, "Or share a private link"), h("p", { class: "muted small", style: "margin:4px 0 10px" }, "The first person who accepts joins you. After that the link is locked."),
          h("div", { class: "form-row" }, expiry, h("button", { class: "btn small", type: "button", onclick: async () => { const r = await rpc("createLink", { hours: Number(expiry.value) }); if (!r.ok) return oops(r); loadLinks(); } }, "Create link")),
          linkList)),
      h("div", { class: "actions" }, h("button", { class: "btn ghost", type: "button", onclick: () => { dlg.close(); dlg.remove(); } }, "Done")));
    dlg.addEventListener("close", () => dlg.remove());
    document.body.append(dlg); dlg.showModal(); loadLinks(); search.focus();
  }
  const convoIdFor = (key) => "dm:" + [me.key, key].sort().join("|");

  async function checkInvite() {
    let token = null; try { token = sessionStorage.getItem("chat-invite"); sessionStorage.removeItem("chat-invite"); } catch {}
    if (!token) return;
    const info = await rpc("inviteInfo", { token });
    if (info.state === "occupied") return void ask({ title: "This conversation is private", text: "This conversation is private and already occupied. Each invitation link works for one person only.", ok: "OK", cancel: null });
    if (info.state === "own") return void ask({ title: "This is your own link", text: "Send this link to the person you want to talk to.", ok: "OK", cancel: null });
    if (info.state === "joined") { setView("messages"); return openConvo(info.convo); }
    if (info.state !== "open") return void ask({ title: "Invitation not available", text: "This invitation link is no longer valid. It may have expired or been revoked.", ok: "OK", cancel: null });
    const yes = await ask({ title: "Private conversation invitation", extra: h("div", { class: "row", style: "padding:10px 0" }, avatar(info.from), h("div", { class: "mid" }, h("span", { class: "name" }, info.from.name, verifiedMark(info.from)), h("span", { class: "muted small" }, "@" + info.from.username))),
      text: "This person has invited you to a private conversation. Only the two of you will be in it.", ok: "Accept", cancel: "Decline" });
    if (!yes) return;
    const r = await rpc("acceptLink", { token });
    if (!r.ok) return void ask({ title: "Couldn't join", text: r.error, ok: "OK", cancel: null });
    await syncNow(); setView("messages"); openConvo(r.convo);
  }

  // ---------------------------------------------------------------- chat pane
  const isGroup = () => current === "group";
  async function openConvo(id) {
    if (id !== current) { cancelReply(); closePicker(); }
    current = id; pinsOpen = false; $("menu").hidden = true;
    showChat();
    msgs = []; more = false; seenUpTo = 0; deliveredUpTo = 0; lastReadSent = 0; pins = [];
    renderChatHead(); renderPins(); renderMessages(); renderTyping(); composerState();
    if (view !== "home") renderList();
    const myLoad = ++loadId;
    const r = await rpc("history", { convo: id });
    if (myLoad !== loadId) return;
    if (!r.ok) { if (id !== "group") { closeChat(); resync(); } return; }
    msgs = r.messages; more = r.more; seenUpTo = r.seenUpTo; deliveredUpTo = r.deliveredUpTo; pins = r.pins;
    renderPins(); renderMessages();
    $("messages").scrollTop = $("messages").scrollHeight;
    markRead();
    if (matchMedia("(min-width: 761px)").matches) $("input").focus();
  }

  function renderChatHead() {
    if (!current) return;
    const typing = [...(typers.get(current) || new Map()).keys()];
    $("chatSub").classList.toggle("typing", typing.length > 0);
    if (isGroup()) {
      $("chatAvatar").replaceChildren(h("div", { class: "avatar", style: "background:var(--panel3)" }, icon("users")));
      $("chatName").textContent = "Everyone";
      $("chatBadges").replaceChildren(h("span", { class: "chip" }, "Group chat"));
      $("chatSub").textContent = typing.length ? (typing.length === 1 ? "Someone is typing…" : typing.length + " people are typing…") : `${S.onlineCount} online now`;
      $("pinBtn").hidden = true;
      return;
    }
    const c = convoOf(current);
    if (!c) return;
    $("chatAvatar").replaceChildren(avatar(c.other, "", c.online));
    $("chatName").replaceChildren(nameOf(c.other.key, c.other.name), verifiedMark(c.other) || "");
    $("chatBadges").replaceChildren(...kids(h("span", { class: "chip green", title: "Only you two can read this conversation" }, icon("lock"), "Private"),
      c.blocked && h("span", { class: "chip red" }, "Blocked"), c.archived && h("span", { class: "chip" }, "Archived")));
    const nick = S.nicknames[c.other.key];
    $("chatSub").textContent = typing.length ? "typing…"
      : [c.online ? "Online" : "Offline", "@" + c.other.username + (nick ? " · " + c.other.name : ""), c.other.about].filter(Boolean).join(" · ");
    $("pinBtn").hidden = !pins.length;
    $("pinBtn").replaceChildren(icon("pin"), `${pins.length} pinned`);
  }
  $("pinBtn").onclick = () => { pinsOpen = !pinsOpen; renderPins(); };
  $("menuBtn").append(icon("more"));
  $("menuBtn").onclick = (e) => { e.stopPropagation(); if ($("menu").hidden) openMenu(); else $("menu").hidden = true; };
  document.addEventListener("click", () => { $("menu").hidden = true; });

  function openMenu() {
    const item = (label, fn, danger) => h("button", { class: danger ? "danger" : "", onclick: fn }, label);
    const items = [];
    if (isGroup()) items.push(item("Clear chat for me", clearChat));
    else {
      const c = convoOf(current); if (!c) return;
      items.push(
        item("Save contact as…", () => saveAs(c)),
        item(pins.length ? `Pinned messages (${pins.length})` : "No pinned messages", () => { pinsOpen = pins.length > 0; renderPins(); }),
        item(c.archived ? "Move back to inbox" : "Archive chat", async () => {
          const r = await rpc("archive", { convo: c.id, on: !c.archived });
          if (!r.ok) return oops(r);
          toast(c.archived ? "Moved back to your inbox" : "Chat archived", c.archived ? "" : "Find it under Archived Chats. Nothing was deleted.");
          await syncNow(); if (view !== "home") closeChat(), renderList();
        }),
        item("Clear chat for me", clearChat),
        item(c.blocked ? "Unblock " + c.other.name : "Block " + c.other.name, () => toggleBlock(c.other, !c.blocked), !c.blocked),
        item("Report " + c.other.name, () => report(c.other), true));
    }
    $("menu").replaceChildren(...items); $("menu").hidden = false;
  }
  async function saveAs(c) {
    await ask({ title: `Save ${c.other.name} as…`, text: "Choose your own name for this person. Only you will see it.",
      fields: [{ name: "nickname", label: "Your name for them", max: 30, value: S.nicknames[c.other.key] || "", help: "Leave empty to use their real name." }], ok: "Save",
      submit: async (v) => { const r = await rpc("setNickname", { user: c.other.key, nickname: v.nickname }); return r.ok ? null : r.error; } });
    await syncNow(); renderMessages();
  }
  async function clearChat() {
    if (!(await confirmBox("Clear this chat?", "All messages in this chat will be removed for you only. The other person keeps their copy, and new messages will appear as normal.", "Clear chat", true))) return;
    const r = await rpc("clearChat", { convo: current }); if (!r.ok) oops(r);
  }
  async function toggleBlock(u, on) {
    if (on && !(await confirmBox(`Block ${u.name}?`, "They won't be able to send you private messages or invitations, and they won't see when you are online. They are not told that you blocked them. Your chat history stays.", "Block", true))) return;
    const r = await rpc("block", { user: u.key, on }); if (!r.ok) return oops(r);
    toast(on ? `${u.name} is blocked` : `${u.name} is unblocked`);
  }
  function report(u) {
    ask({ title: `Report ${u.name}`, text: "Tell the moderation team what happened. Your report is private.", fields: [{ name: "reason", label: "What is the problem?", type: "textarea", max: 500 }], ok: "Send report", danger: true,
      submit: async (v) => { const r = await rpc("report", { user: u.key, reason: v.reason }); return r.ok ? null : r.error; } })
      .then((v) => v && toast("Report sent", "Thank you. The moderation team will review it."));
  }

  // ---- pinned messages
  function renderPins() {
    $("pinPanel").hidden = !(pinsOpen && pins.length && !isGroup());
    if ($("pinPanel").hidden) return;
    $("pinPanel").replaceChildren(...pins.map((p) => h("div", { class: "pin" }, h("span", { class: "muted", style: "margin-top:2px" }, icon("pin")),
      h("div", { class: "mid", onclick: () => jumpTo(p.id) }, h("div", { class: "text" }, h("b", {}, (p.from === me.key ? "You" : nameOf(p.from, p.fromName)) + ": "), previewOf(p)),
        h("div", { class: "muted small" }, `Pinned by ${p.by === me.key ? "you" : nameOf(p.by, p.byName)} · ${fmtDate(p.time)}`)),
      h("button", { class: "btn small ghost", onclick: () => setPin(p.id, false) }, "Unpin"))));
  }
  async function setPin(id, on) { const r = await rpc("pin", { id, on }); if (!r.ok) oops(r); }
  socket.on("pins", (d) => { if (d.convo !== current) return; pins = d.pins; if (!pins.length) pinsOpen = false; renderChatHead(); renderPins(); renderMessages(true); });

  // ---- messages
  function statusOf(m) {
    if (m.id <= seenUpTo) return ["Seen", "seen"];
    if (m.id <= deliveredUpTo) return ["Delivered", ""];
    return ["Sent", ""];
  }
  // ---- photos, GIFs and stickers
  const mediaCache = new Map(); // message id -> object URL (or a promise while loading)
  function loadMedia(id) {
    if (!mediaCache.has(id)) {
      mediaCache.set(id, raw("media", { id }).then((r) => {
        if (!r.ok) { mediaCache.delete(id); return null; }
        const url = URL.createObjectURL(new Blob([r.data], { type: r.mime }));
        mediaCache.set(id, url);
        return url;
      }));
    }
    return mediaCache.get(id);
  }
  function viewPicture(src) {
    const dlg = h("dialog", { class: "viewer" }, h("img", { src, alt: "Picture" }),
      h("div", { class: "actions" }, h("a", { class: "btn ghost small", href: src, download: "chatter-picture", target: "_blank", rel: "noopener" }, "Download"),
        h("button", { class: "btn small", onclick: () => { dlg.close(); dlg.remove(); } }, "Close")));
    dlg.addEventListener("click", (e) => { if (e.target === dlg) { dlg.close(); dlg.remove(); } });
    dlg.addEventListener("close", () => dlg.remove());
    document.body.append(dlg); dlg.showModal();
  }
  function mediaNode(m) {
    const w = (m.media && m.media.w) || 0, hh = (m.media && m.media.h) || 0;
    const img = h("img", { alt: m.kind === "gif" ? "GIF" : "Photo", decoding: "async" });
    const box = h("div", { class: "media loading", style: w && hh ? `aspect-ratio:${w}/${hh};width:${Math.min(320, w)}px` : "min-height:120px;width:240px" }, img,
      m.kind === "gif" && h("span", { class: "tag" }, "GIF"));
    const show = (src) => { if (!src) { box.classList.remove("loading"); box.append(h("span", { class: "muted small", style: "position:absolute;inset:0;display:grid;place-items:center" }, "Picture unavailable")); return; }
      img.onload = () => { box.classList.remove("loading"); if (!(w && hh)) { box.style.minHeight = ""; } };
      img.src = src; box.onclick = (e) => { e.stopPropagation(); viewPicture(src); }; };
    if (m.url) { img.referrerPolicy = "no-referrer"; img.loading = "lazy"; show(m.url); }
    else { const got = loadMedia(m.id); if (typeof got === "string") show(got); else got.then(show); }
    return box;
  }
  function bodyNode(m) {
    if (m.deleted) return h("div", { class: "body gone" }, "This message was deleted");
    if (m.kind === "sticker") return h("div", { class: "body sticker", title: "Sticker" }, m.text);
    if (m.media || m.url) return h("div", { class: "body" }, mediaNode(m), m.text || null);
    return h("div", { class: "body" }, m.text);
  }

  function messageNode(m) {
    const mine = m.from === me.key, pinned = pins.some((p) => p.id === m.id);
    const meta = h("div", { class: "meta" }, h("span", { class: "who" }, mine ? "You" : nameOf(m.from, m.fromName), !mine && verifiedMark(m)),
      h("span", {}, fmtTime(m.time)), pinned && h("span", { class: "pinned-mark", title: "Pinned" }, icon("pin")));
    if (mine && !isGroup() && !m.deleted) { const [label, cls] = statusOf(m); meta.append(h("span", { class: "status " + cls }, label)); }
    const bubble = h("div", { class: "msg" + (m.kind === "sticker" && !m.deleted ? " bare" : ""), dataset: { id: m.id } }, meta,
      m.reply && !m.deleted && h("div", { class: "quote", onclick: (e) => { e.stopPropagation(); jumpTo(m.reply.id); } },
        h("b", {}, m.reply.from === me.key ? "You" : nameOf(m.reply.from, m.reply.fromName)), m.reply.deleted ? "Deleted message" : previewOf(m.reply)),
      bodyNode(m),
      h("div", { class: "acts" },
        !m.deleted && h("button", { type: "button", onclick: (e) => { e.stopPropagation(); startReply(m); } }, "Reply"),
        !m.deleted && !isGroup() && h("button", { type: "button", onclick: (e) => { e.stopPropagation(); setPin(m.id, !pinned); } }, pinned ? "Unpin" : "Pin"),
        h("button", { type: "button", onclick: (e) => { e.stopPropagation(); askDelete(m); } }, "Delete")));
    bubble.onclick = () => { const was = bubble.classList.contains("sel"); document.querySelectorAll(".msg.sel").forEach((x) => x.classList.remove("sel")); if (!was) bubble.classList.add("sel"); };
    let face = null;
    if (!mine && isGroup()) {
      face = avatar({ name: m.fromName, color: m.color }, "sm");
      face.style.cursor = "pointer"; face.title = "Send friend request";
      face.onclick = () => friendRequest(m.from, m.fromName);
    }
    return h("div", { class: "msg-row" + (mine ? " mine" : "") }, face, bubble);
  }
  async function friendRequest(key, name) {
    if (convoOf(convoIdFor(key))) { setView("messages"); return openConvo(convoIdFor(key)); }
    if (!(await confirmBox(`Send ${name} a friend request?`, "To chat privately you need to be friends first. If they accept, a private conversation opens between just the two of you.", "Send friend request"))) return;
    const r = await rpc("inviteUser", { user: key });
    if (!r.ok) return oops(r);
    toast(r.active ? `You and ${name} are now friends` : "Friend request sent", r.active ? "" : `You can chat once ${name} accepts.`);
  }
  function renderMessages(keepScroll) {
    const box = $("messages"), top = box.scrollTop;
    const out = [];
    if (more) out.push(h("button", { class: "btn small ghost", style: "align-self:center", onclick: loadEarlier }, "Load earlier messages"));
    if (!msgs.length) {
      const c = convoOf(current);
      out.push(h("div", { class: "center-note" }, h("div", { class: "big" }, icon(isGroup() ? "users" : "lock")),
        h("h3", {}, isGroup() ? "Welcome to Chatter" : "This is a private conversation"),
        h("p", {}, isGroup() ? "This is the group chat everyone can see. Say hello! To chat with someone privately, send them a friend request from Private Messages." : `Only you and ${c ? c.other.name : "this person"} can read what is written here.`)));
    }
    let day = "";
    for (const m of msgs) {
      const d = fmtDay(m.time);
      if (d !== day) { day = d; out.push(h("div", { class: "day" }, d)); }
      out.push(messageNode(m));
    }
    box.style.scrollBehavior = "auto";
    box.replaceChildren(...out);
    if (keepScroll) box.scrollTop = top;
    box.style.scrollBehavior = "";
  }
  async function loadEarlier() {
    if (!msgs.length) return;
    const box = $("messages"), fromBottom = box.scrollHeight - box.scrollTop;
    const r = await rpc("history", { convo: current, before: msgs[0].id });
    if (!r.ok) return oops(r);
    msgs = r.messages.concat(msgs); more = r.more;
    renderMessages(); box.style.scrollBehavior = "auto"; box.scrollTop = box.scrollHeight - fromBottom; box.style.scrollBehavior = "";
  }
  function addMessage(m) {
    const box = $("messages");
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    msgs.push(m);
    renderMessages(true);
    const rows = box.querySelectorAll(".msg-row"); if (rows.length) rows[rows.length - 1].classList.add("new");
    if (nearBottom || m.from === me.key) box.scrollTop = box.scrollHeight;
  }
  function jumpTo(id) {
    const el = document.querySelector(`#messages .msg[data-id="${Number(id)}"]`);
    if (!el) return toast("That message isn't loaded", "Use “Load earlier messages” to find it.");
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1300);
  }
  function markRead() {
    if (!me || !current || document.hidden || $("chat").hidden) return;
    let last = 0;
    for (const m of msgs) if (m.from !== me.key && m.id > last) last = m.id;
    if (last > lastReadSent) { lastReadSent = last; raw("read", { convo: current, id: last }); }
  }
  document.addEventListener("visibilitychange", markRead);

  function startReply(m) {
    replyingTo = m;
    $("replyWho").textContent = m.from === me.key ? "You" : nameOf(m.from, m.fromName);
    $("replyText").textContent = previewOf(m); $("replyBar").hidden = false; $("input").focus();
  }
  function cancelReply() { replyingTo = null; $("replyBar").hidden = true; }
  $("replyCancel").onclick = cancelReply;

  function askDelete(m) {
    const canAll = m.from === me.key && !m.deleted;
    const dlg = h("dialog", {}, h("h3", {}, "Delete message?"),
      h("p", { class: "lead" }, canAll ? "Delete for everyone removes it for all people in this chat. Delete for me only hides it from you." : "This hides the message from you only. Other people will still see it."),
      h("div", { class: "stack", style: "margin-top:14px" },
        canAll && h("button", { class: "btn danger", onclick: () => go(true) }, "Delete for everyone"),
        h("button", { class: "btn ghost", onclick: () => go(false) }, "Delete for me"),
        h("button", { class: "btn ghost", onclick: () => { dlg.close(); dlg.remove(); } }, "Cancel")));
    async function go(forEveryone) { dlg.close(); dlg.remove(); const r = await rpc("deleteMessage", { id: m.id, forEveryone }); if (!r.ok) oops(r); }
    document.body.append(dlg); dlg.showModal();
  }

  // ---- composer
  function composerState() {
    if (!me) return;
    const c = current && current !== "group" ? convoOf(current) : null;
    let note = "";
    if (me.restrictedUntil) note = `Your account is restricted until ${fmtDate(me.restrictedUntil)}. You can read messages but not send them.`;
    else if (c && c.blocked) note = "You have blocked this person. Unblock them to send a message.";
    $("composerNote").hidden = !note; $("composerNote").textContent = note;
    $("input").disabled = !!note; $("sendBtn").disabled = !!note;
    for (const id of ["imgBtn", "stickerBtn", "gifBtn"]) $(id).disabled = !!note;
    if (note) closePicker();
    $("input").placeholder = note ? "" : isGroup() ? "Message everyone…" : c ? `Message ${nameOf(c.other.key, c.other.name)}…` : "Type a message…";
  }
  $("imgBtn").append(icon("image")); $("stickerBtn").append(icon("smile"));
  let pickerOpen = null;
  function closePicker() { pickerOpen = null; $("picker").hidden = true; $("stickerBtn").classList.remove("on"); $("gifBtn").classList.remove("on"); }
  async function sendSpecial(payload) {
    if (!current) return false;
    const reply = replyingTo ? replyingTo.id : null;
    const r = await rpc("send", { convo: current, replyTo: reply, ...payload });
    if (!r.ok) { if (r.blockedContent) toast("Message not sent", "Sexual words and comments aren't allowed in chats.", { bad: true, ms: 7000 }); else oops(r); return false; }
    cancelReply();
    return true;
  }
  $("stickerBtn").onclick = () => {
    if (pickerOpen === "sticker") return closePicker();
    closePicker(); pickerOpen = "sticker"; $("stickerBtn").classList.add("on");
    $("picker").replaceChildren(h("h4", {}, "Stickers"), h("div", { class: "sticker-grid" }, (S.stickers || []).map((st) =>
      h("button", { type: "button", "aria-label": "Sticker " + st, onclick: () => { sendSpecial({ kind: "sticker", sticker: st }); closePicker(); } }, st))));
    $("picker").hidden = false;
  };
  $("gifBtn").onclick = () => {
    if (pickerOpen === "gif") return closePicker();
    closePicker(); pickerOpen = "gif"; $("gifBtn").classList.add("on");
    const upload = h("button", { class: "btn small ghost", type: "button", onclick: () => { $("fileInput").accept = "image/gif"; $("fileInput").click(); } }, "Upload a GIF");
    if (!S.gifSearch) {
      $("picker").replaceChildren(h("h4", {}, "GIFs"), h("p", { class: "muted small", style: "margin:0 0 10px" }, "Send an animated GIF saved on your device (up to 2.5 MB)."), upload);
    } else {
      const grid = h("div", { class: "gif-grid" }), search = h("input", { placeholder: "Search GIFs", maxLength: 60 });
      let t = null;
      const run = async () => {
        const term = search.value.trim();
        const r = await rpc("gifSearch", { query: term });
        if (search.value.trim() !== term || pickerOpen !== "gif") return;
        if (!r.ok) { grid.replaceChildren(h("p", { class: "muted small" }, r.error)); return; }
        if (r.busy) { t = setTimeout(run, 400); return; }
        grid.replaceChildren(...(r.gifs.length ? r.gifs.map((g) => h("button", { type: "button", title: g.title, onclick: () => { sendSpecial({ kind: "gif", gifUrl: g.url }); closePicker(); } },
          h("img", { src: g.preview, alt: g.title, loading: "lazy", referrerPolicy: "no-referrer" }))) : [h("p", { class: "muted small" }, "No GIFs found.")]));
      };
      search.addEventListener("input", () => { clearTimeout(t); t = setTimeout(run, 400); });
      $("picker").replaceChildren(h("h4", {}, h("span", {}, "GIFs"), h("span", {}, "Powered by GIPHY")), h("div", { class: "form-row" }, search, upload), grid);
      run(); search.focus();
    }
    $("picker").hidden = false;
  };
  $("imgBtn").onclick = () => { closePicker(); $("fileInput").accept = "image/jpeg,image/png,image/webp,image/gif"; $("fileInput").click(); };
  $("fileInput").addEventListener("change", () => { const f = $("fileInput").files[0]; $("fileInput").value = ""; closePicker(); if (f) sendPicture(f); });
  $("input").addEventListener("paste", (e) => {
    const f = [...((e.clipboardData && e.clipboardData.files) || [])].find((x) => x.type.startsWith("image/"));
    if (f) { e.preventDefault(); sendPicture(f); }
  });

  const MAX_MEDIA = 2.5 * 1024 * 1024;
  // Photos are shrunk in the browser before sending. GIFs are sent as they are so they stay animated.
  async function sendPicture(file) {
    if (!current || $("input").disabled) return;
    if (!/^image\/(jpeg|png|webp|gif)$/.test(file.type)) return toast("Can't send that file", "Choose a JPEG, PNG, WebP or GIF picture.", { bad: true });
    let blob = file, w = 0, hh = 0;
    try {
      const bmp = await createImageBitmap(file);
      w = bmp.width; hh = bmp.height;
      if (file.type !== "image/gif") {
        const scale = Math.min(1, 1600 / Math.max(w, hh));
        w = Math.max(1, Math.round(w * scale)); hh = Math.max(1, Math.round(hh * scale));
        const canvas = h("canvas", { width: w, height: hh }), ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, hh); ctx.drawImage(bmp, 0, 0, w, hh);
        blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.84));
      }
      bmp.close && bmp.close();
    } catch { return toast("Can't read that picture", "The file may be damaged or in a format this browser can't open.", { bad: true }); }
    if (!blob || blob.size > MAX_MEDIA) return toast("That file is too large", file.type === "image/gif" ? "GIFs can be up to 2.5 MB." : "Try a smaller picture.", { bad: true });
    const caption = $("input").value.trim();
    const sending = h("div", { class: "toast" }, h("b", {}, file.type === "image/gif" ? "Sending GIF…" : "Sending photo…")); $("toasts").append(sending);
    const okSent = await sendSpecial({ text: caption, image: { data: await blob.arrayBuffer(), w, h: hh } });
    sending.remove();
    if (okSent && caption) $("input").value = "";
  }

  let typingTimer = null, amTyping = false, typingIn = null;
  function setTyping(v) {
    if (v === amTyping && typingIn === current) return;
    amTyping = v; typingIn = current;
    if (current) socket.emit("typing", { convo: current, isTyping: v });
  }
  $("input").addEventListener("input", () => { setTyping(true); clearTimeout(typingTimer); typingTimer = setTimeout(() => setTyping(false), 1500); });
  $("composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("input").value.trim();
    if (!text || !current) return;
    const reply = replyingTo ? replyingTo.id : null;
    $("input").value = ""; cancelReply(); clearTimeout(typingTimer); setTyping(false);
    const r = await rpc("send", { convo: current, text, replyTo: reply });
    if (!r.ok) { $("input").value = text; if (r.blockedContent) toast("Message not sent", "Sexual words and comments aren't allowed in chats.", { bad: true, ms: 7000 }); else oops(r); }
  });
  $("messages").addEventListener("click", () => { $("menu").hidden = true; });

  // ---- typing indicator
  function renderTyping() {
    const map = typers.get(current) || new Map();
    const keys = [...map.keys()];
    const label = (k) => { const c = S.convos.find((x) => x.other.key === k); return c ? nameOf(k, c.other.name) : (msgs.find((m) => m.from === k) || {}).fromName || "Someone"; };
    $("typing").textContent = !keys.length ? "" : keys.length === 1 ? label(keys[0]) + " is typing…" : keys.length === 2 ? keys.map(label).join(" and ") + " are typing…" : "Several people are typing…";
    renderChatHead();
  }
  socket.on("typing", ({ convo, from, isTyping }) => {
    const map = typers.get(convo) || new Map(); typers.set(convo, map);
    clearTimeout(map.get(from));
    const clear = () => { map.delete(from); if (convo === current) renderTyping(); if (view === "messages" || view === "archived") renderList(); };
    if (isTyping) map.set(from, setTimeout(clear, 4000)); else map.delete(from);
    if (convo === current) renderTyping();
    if (view === "messages" || view === "archived") renderList();
  });

  // ---------------------------------------------------------------- live events
  socket.on("message", (m) => {
    const open = m.convo === current && !$("chat").hidden;
    if (open) { addMessage(m); markRead(); }
    if (m.from !== me.key && (!open || document.hidden)) notify(m);
    resync();
  });
  socket.on("delivered", ({ convo, id }) => { if (convo === current && id > deliveredUpTo) { deliveredUpTo = id; renderMessages(true); } });
  socket.on("seen", ({ convo, id }) => { if (convo === current && id > seenUpTo) { seenUpTo = id; deliveredUpTo = Math.max(deliveredUpTo, id); renderMessages(true); } });
  socket.on("readSelf", resync);
  socket.on("refresh", resync);
  socket.on("presence", ({ key, online }) => {
    const c = S.convos.find((x) => x.other.key === key); if (!c) return;
    c.online = online;
    if (view === "messages" || view === "archived") renderList();
    if (current === c.id) renderChatHead();
  });
  socket.on("onlineCount", (n) => { S.onlineCount = n; if (isGroup()) renderChatHead(); });
  socket.on("messageDeleted", ({ id, convo }) => {
    if (convo === current) {
      const m = msgs.find((x) => x.id === id); if (m) { m.deleted = true; m.text = ""; }
      for (const x of msgs) if (x.reply && x.reply.id === id) { x.reply.deleted = true; x.reply.text = ""; }
      pins = pins.filter((p) => p.id !== id);
      if (replyingTo && replyingTo.id === id) cancelReply();
      renderChatHead(); renderPins(); renderMessages(true);
    }
    resync();
  });
  socket.on("messageHidden", ({ id, convo }) => {
    if (convo === current) { msgs = msgs.filter((x) => x.id !== id); pins = pins.filter((p) => p.id !== id); if (replyingTo && replyingTo.id === id) cancelReply(); renderChatHead(); renderPins(); renderMessages(true); }
    resync();
  });
  socket.on("chatCleared", (d) => { if (current && (d.all || d.convo === current)) openConvo(current); resync(); });
  socket.on("announce", ({ title, priority }) => {
    if (title) toast("New announcement", title, { onClick: () => setView("announcements"), bad: priority === "urgent", ms: 8000 });
    resync();
  });
  socket.on("adminPing", () => { if (view === "admin" && (adminTab === "names" || adminTab === "reports" || adminTab === "overview")) renderPage(); });

  function notify(m) {
    const c = convoOf(m.convo);
    if (c && c.archived) return; // archived chats stay quiet; the Archived Chats badge shows the count
    const title = m.convo === "group" ? `${nameOf(m.from, m.fromName)} in Everyone` : nameOf(m.from, m.fromName);
    if (!(m.convo === current && !$("chat").hidden)) {
      toast(title, previewOf(m).slice(0, 120), { onClick: () => { if (m.convo === "group") setView("home"); else { setView("messages"); openConvo(m.convo); } } });
    }
    if (document.hidden && pref("notify") === "on" && "Notification" in window && Notification.permission === "granted") {
      try { const n = new Notification(title, { body: m.convo === "group" ? previewOf(m).slice(0, 120) : "New private message", tag: m.convo }); n.onclick = () => { window.focus(); n.close(); }; } catch {}
    }
  }

  // ---------------------------------------------------------------- home: pinned announcements above the group chat
  function annCard(a, compact) {
    const pr = { low: ["", "Low priority"], normal: ["blue", "Notice"], high: ["amber", "Important"], urgent: ["red", "Urgent"] }[a.priority];
    return h("div", { class: "card ann " + a.priority },
      h("h3", {}, a.title), a.body && h("p", {}, compact && a.body.length > 160 ? a.body.slice(0, 160) + "…" : a.body),
      h("div", { class: "meta-line" }, h("span", { class: "chip " + pr[0] }, pr[1]), a.pinned && h("span", { class: "chip" }, icon("pin"), "Pinned"),
        a.audience !== "all" && h("span", { class: "chip" }, a.audience === "staff" ? "Staff only" : "Members"),
        a.expiresAt ? h("span", {}, "Until " + fmtDate(a.expiresAt)) : null, h("span", {}, fmtDate(a.createdAt) + (a.updatedAt > a.createdAt + 1000 ? " · edited" : "")), h("span", {}, "by " + a.by)));
  }
  function renderHomeAnn() {
    const dismissed = pref("ann-dismissed") || "";
    const top = view === "home" ? S.announcements.filter((a) => a.pinned && !dismissed.split(",").includes(String(a.id) + ":" + a.updatedAt)).slice(0, 2) : [];
    $("homeAnn").replaceChildren(...top.map((a) => h("div", { class: "ann-strip" }, h("div", { style: "flex:1;min-width:0" }, annCard(a, true)),
      h("button", { class: "icon-btn", title: "Hide", "aria-label": "Hide announcement", onclick: () => { pref("ann-dismissed", dismissed + "," + a.id + ":" + a.updatedAt); renderHomeAnn(); } }, "✕"))));
  }

  // ---------------------------------------------------------------- pages
  function pageShell(title, sub, ...actions) {
    const inner = h("div", { class: "page-inner" }, h("div", { class: "page-head" }, h("div", {}, h("h1", {}, title), sub && h("p", { class: "muted", style: "margin:4px 0 0" }, sub)), h("div", { class: "btn-row" }, actions)));
    $("page").replaceChildren(inner);
    return inner;
  }
  const emptyNote = (ic, title, text) => h("div", { class: "center-note" }, h("div", { class: "big" }, icon(ic)), h("h3", {}, title), h("p", {}, text));
  function renderPage() {
    if (view === "blocked") return pageBlocked();
    if (view === "announcements") return pageAnnouncements();
    if (view === "settings") return pageSettings();
    if (view === "admin") return pageAdmin();
  }
  function pageBlocked() {
    const p = pageShell("Blocked Users", "People you block can't message or invite you, and can't see when you are online. They are not told.");
    if (!S.blocks.length) return p.append(emptyNote("block", "You haven't blocked anyone", "To block someone, open your conversation with them and choose Block from the menu."));
    p.append(h("div", { class: "card stack" }, S.blocks.map((u) => h("div", { class: "row", style: "padding:4px 0" }, avatar(u, "sm"),
      h("div", { class: "mid" }, h("span", { class: "name" }, u.name), h("span", { class: "muted small" }, "@" + u.username)),
      h("button", { class: "btn small ghost", onclick: () => toggleBlock(u, false) }, "Unblock")))));
  }
  function pageAnnouncements() {
    const p = pageShell("Announcements", "News and notices from the Chatter team.");
    if (S.annUnseen) raw("annSeen").then(resync);
    if (!S.announcements.length) return p.append(emptyNote("bell", "No announcements", "When the team posts an update, it will appear here."));
    p.append(h("div", { class: "stack" }, S.announcements.map((a) => annCard(a))));
  }
  function pageSettings() {
    const p = pageShell("Settings", "Your profile, security and preferences.");
    const first = h("input", { maxLength: 30, value: me.first }), last = h("input", { maxLength: 30, value: me.last }), about = h("input", { maxLength: 140, value: me.about, placeholder: "A short line about you" });
    let color = me.color;
    const sw = h("div", { class: "swatches" }, COLORS.map((c, i) => h("button", { type: "button", class: "swatch" + (i === color ? " on" : ""), style: `background:${c}`, "aria-label": "Colour " + (i + 1),
      onclick: (e) => { color = i; sw.querySelectorAll(".swatch").forEach((x) => x.classList.remove("on")); e.target.classList.add("on"); } })));
    const perr = h("div", { class: "error" });
    p.append(h("div", { class: "stack" },
      h("div", { class: "card" }, h("h3", {}, "Profile"),
        h("div", { class: "row", style: "padding:0 0 6px" }, avatar(me, "lg"), h("div", { class: "mid" }, h("span", { class: "name", style: "font-size:17px" }, me.name, verifiedMark(me)),
          h("span", { class: "muted" }, "@" + me.username + " · " + ROLE_LABEL[me.role]),
          me.nameStatus === "flagged" && h("span", { class: "chip amber", style: "margin-top:4px;display:inline-flex" }, "Name awaiting review"))),
        h("div", { class: "two" }, h("div", {}, h("label", {}, "First name"), first), h("div", {}, h("label", {}, "Last name"), last)),
        h("p", { class: "hint-line" }, "Use your real name. Names are checked against the community guidelines. Your username can't be changed."),
        h("label", {}, "About"), about, h("label", {}, "Profile colour"), sw, perr,
        h("button", { class: "btn", style: "margin-top:14px", onclick: async () => {
          const r = await rpc("setProfile", { first: first.value, last: last.value, about: about.value, color });
          if (!r.ok) { perr.textContent = r.error; return; }
          me = r.me; perr.textContent = ""; toast("Profile saved"); renderMeCard(); pageSettings();
        } }, "Save profile")),
      (() => {
        const cur = h("input", { type: "password", autocomplete: "current-password", maxLength: 100 }), nxt = h("input", { type: "password", autocomplete: "new-password", maxLength: 100, placeholder: "At least 6 characters" });
        const err = h("div", { class: "error" });
        return h("div", { class: "card" }, h("h3", {}, "Password"), h("div", { class: "two" }, h("div", {}, h("label", {}, "Current password"), cur), h("div", {}, h("label", {}, "New password"), nxt)), err,
          h("button", { class: "btn", style: "margin-top:14px", onclick: async () => {
            const r = await rpc("changePassword", { current: cur.value, next: nxt.value });
            if (!r.ok) { err.textContent = r.error; return; }
            setToken(r.token); cur.value = nxt.value = ""; err.textContent = ""; toast("Password changed", "Other devices were signed out.");
          } }, "Change password"));
      })(),
      (() => {
        const on = pref("notify") === "on" && "Notification" in window && Notification.permission === "granted";
        const sw2 = h("button", { class: "switch" + (on ? " on" : ""), role: "switch", "aria-checked": String(on), "aria-label": "Desktop notifications", onclick: async () => {
          if (sw2.classList.contains("on")) { pref("notify", "off"); sw2.classList.remove("on"); return; }
          if (!("Notification" in window)) return toast("Not supported", "This browser doesn't support notifications.", { bad: true });
          const perm = await Notification.requestPermission();
          if (perm !== "granted") return toast("Notifications are blocked", "Allow notifications for this site in your browser settings.", { bad: true });
          pref("notify", "on"); sw2.classList.add("on");
        } });
        return h("div", { class: "card" }, h("h3", {}, "Notifications"), h("div", { class: "toggle" }, h("div", {}, h("div", {}, "Desktop notifications"),
          h("div", { class: "muted small" }, "Show a notification for new messages when Chatter is in the background. Unread badges and in-app alerts are always on.")), sw2));
      })(),
      h("div", { class: "card" }, h("h3", {}, "Privacy"), h("div", { class: "toggle" }, h("div", {}, h("div", {}, "Blocked users"), h("div", { class: "muted small" }, `${S.blocks.length} blocked`)),
        h("button", { class: "btn small ghost", onclick: () => setView("blocked") }, "Manage"))),
      h("div", { class: "card" }, h("h3", {}, "Sessions"), h("div", { class: "btn-row" },
        h("button", { class: "btn ghost", onclick: signOut }, "Sign out"),
        h("button", { class: "btn ghost", onclick: async () => { if (await confirmBox("Sign out everywhere?", "Every device signed in to your account will be signed out, including this one.", "Sign out everywhere", true)) { setToken(null); await rpc("logoutAll"); } } }, "Sign out on all devices")))));
  }

  // ---------------------------------------------------------------- admin dashboard
  async function unlockAdmin() {
    const v = await ask({ title: "Confirm it's you", text: "Administrator tools need your password again. Access stays unlocked for 30 minutes.",
      fields: [{ name: "password", label: "Password", type: "password", autocomplete: "current-password", max: 100 }], ok: "Unlock",
      submit: async (x) => { const r = await raw("adminAuth", x); return r.ok ? null : r.error; } });
    return v !== null;
  }
  const table = (cols, rows, onRow) => h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, cols.map((c) => h("th", {}, c)))),
    h("tbody", {}, rows.length ? rows.map((r) => h("tr", { class: onRow ? "click" : "", onclick: onRow ? () => onRow(r) : null }, r.cells.map((c) => h("td", {}, c))))
      : h("tr", {}, h("td", { colSpan: cols.length, class: "muted" }, "Nothing to show.")))));
  const statusChips = (u) => [u.banned && h("span", { class: "chip red" }, "Banned"), u.suspendedUntil ? h("span", { class: "chip amber" }, "Suspended") : null,
    u.restrictedUntil ? h("span", { class: "chip amber" }, "Restricted") : null, u.nameStatus === "flagged" && h("span", { class: "chip amber" }, "Name flagged"),
    u.mustRename && h("span", { class: "chip red" }, "Must rename"), u.role !== "user" && h("span", { class: "chip blue" }, ROLE_LABEL[u.role]),
    u.verified && h("span", { class: "chip green" }, "Verified")].filter(Boolean);

  async function pageAdmin() {
    const TABS = [["overview", "Overview", "support"], ["users", "Users", "support"], ["names", "Name review", "moderator"], ["reports", "Reports", "support"],
      ["announcements", "Announcements", "super"], ["messages", "Clear messages", "super"], ["audit", "Audit log", "support"]].filter((t) => can(t[2]));
    if (!TABS.some((t) => t[0] === adminTab)) adminTab = "overview";
    const p = pageShell("Admin Dashboard", `Signed in as ${ROLE_LABEL[me.role]}.`, h("button", { class: "btn small ghost", onclick: async () => { await raw("adminLock"); toast("Admin tools locked"); setView("home"); } }, "Lock"));
    p.append(h("div", { class: "subtabs" }, TABS.map(([id, label]) => h("button", { class: "subtab" + (adminTab === id ? " on" : ""), onclick: () => { adminTab = id; pageAdmin(); } }, label))));
    const body = h("div", { class: "stack" }, h("p", { class: "muted" }, "Loading…"));
    p.append(body);
    const tab = adminTab;
    const fill = (...parts) => { if (view === "admin" && adminTab === tab) body.replaceChildren(...kids(parts)); };
    const failed = (r) => fill(h("div", { class: "card" }, h("p", {}, r.error || "Couldn't load this section.")));
    ({ overview: adminOverview, users: adminUsers, names: adminNames, reports: adminReports, announcements: adminAnnouncements, messages: adminMessages, audit: adminAudit })[tab](fill, failed);
  }

  async function adminOverview(fill, failed) {
    const r = await rpc("admin.stats"); if (!r.ok) return failed(r);
    const s = r.stats, stat = (n, label) => h("div", { class: "card stat" }, h("b", {}, String(n)), h("span", {}, label));
    const chart = (title, series) => { const max = Math.max(1, ...series.map((x) => x.n)); const total = series.reduce((a, x) => a + x.n, 0);
      return h("div", { class: "card" }, h("h3", {}, title), h("div", { class: "muted small" }, `${total} in the last 14 days`),
        h("div", { class: "bars" }, series.map((x) => h("div", { class: "bar", style: `height:${Math.max(2, (x.n / max) * 100)}%`, title: `${x.day}: ${x.n}` }))),
        h("div", { class: "bars-x" }, h("span", {}, series[0].day.slice(5)), h("span", {}, "today"))); };
    fill(h("div", { class: "grid" }, stat(s.users, "Registered users"), stat(s.active, "Active in the last 7 days"), stat(s.onlineNow, "Online now"), stat(s.banned, "Banned"),
      stat(s.suspended, "Suspended"), stat(s.conversations, "Conversations"), stat(s.activePrivate, "Active private conversations"), stat(s.messages, "Messages stored"),
      stat(s.reportedUsers, "Reported users (open)"), stat(s.pendingNames, "Names awaiting review")),
    h("div", { class: "cols2" }, chart("New accounts per day", r.signups), chart("Messages per day", r.messages)),
    h("div", { class: "card" }, h("h3", {}, "Recent administrative actions"), auditTable(r.recent)));
  }
  const auditTable = (rows) => table(["When", "Administrator", "Action", "Target", "Details"], rows.map((a) => ({ cells: [fmtDate(a.time), a.admin, a.action, a.target, a.detail] })));
  async function adminAudit(fill, failed) { const r = await rpc("admin.audit"); if (!r.ok) return failed(r); fill(h("div", { class: "card" }, h("h3", {}, "Audit log"), h("p", { class: "muted small" }, "Every administrator action is recorded here and cannot be edited."), auditTable(r.rows))); }

  let userQuery = "", userFilter = "";
  async function adminUsers(fill, failed) {
    const r = await rpc("admin.users", { query: userQuery, filter: userFilter }); if (!r.ok) return failed(r);
    const search = h("input", { placeholder: "Search by name or username", value: userQuery, maxLength: 40 });
    const filter = h("select", {}, [["", "All users"], ["banned", "Banned"], ["suspended", "Suspended"], ["restricted", "Restricted"], ["flagged", "Name flagged"], ["staff", "Administrators"]].map(([v, l]) => h("option", { value: v, selected: v === userFilter }, l)));
    const go = () => { userQuery = search.value; userFilter = filter.value; pageAdmin(); };
    search.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); }); filter.onchange = go;
    fill(h("div", { class: "card" }, h("div", { class: "form-row" }, search, filter, h("button", { class: "btn", onclick: go }, "Search"))),
      h("div", { class: "card" }, table(["User", "Joined", "Last seen", "Status"], r.users.map((u) => ({ key: u.key, cells: [
        h("div", { class: "row", style: "padding:0" }, avatar(u, "sm"), h("div", { class: "mid" }, h("span", { class: "name" }, u.name), h("span", { class: "muted small" }, "@" + u.username))),
        fmtDate(u.createdAt), u.online ? "Online now" : fmtDate(u.lastSeen), h("div", { class: "btn-row" }, statusChips(u).length ? statusChips(u) : h("span", { class: "chip" }, "Good standing"))] })), (row) => adminUserDialog(row.key))));
  }
  async function adminUserDialog(key) {
    const r = await rpc("admin.user", { user: key }); if (!r.ok) return oops(r);
    const u = r.user, self = u.key === me.key;
    const dlg = h("dialog", { class: "wide" });
    const close = () => { dlg.close(); dlg.remove(); }, reopen = () => { close(); adminUserDialog(key); if (view === "admin") pageAdmin(); };
    const act = (label, fn, cls = "ghost") => h("button", { class: "btn small " + cls, onclick: fn }, label);
    const enforce = (type, title, withHours) => async () => {
      const v = await ask({ title, text: `This will be recorded with your name. ${u.name} (@${u.username})`, danger: type !== "warning",
        fields: [{ name: "reason", label: "Reason (required)", type: "textarea", max: 300 }, ...(withHours ? [{ name: "hours", label: "Duration", type: "select", value: "24", options: [["1", "1 hour"], ["24", "24 hours"], ["72", "3 days"], ["168", "7 days"], ["720", "30 days"]] }] : [])],
        ok: title, submit: async (x) => { const y = await rpc("admin.enforce", { user: key, type, reason: x.reason, hours: Number(x.hours) }); return y.ok ? null : y.error; } });
      if (v) { toast("Done", title + " applied."); reopen(); }
    };
    const lift = (type, title) => async () => {
      const v = await ask({ title, fields: [{ name: "reason", label: "Reason (required)", type: "textarea", max: 300 }], ok: title,
        submit: async (x) => { const y = await rpc("admin.lift", { user: key, type, reason: x.reason }); return y.ok ? null : y.error; } });
      if (v) { toast("Done", title + "."); reopen(); }
    };
    const nameAct = (action, title, needs) => async () => {
      const v = await ask({ title, text: needs ? "The person will have to choose a new name before they can continue." : "", fields: needs ? [{ name: "reason", label: "Reason (required)", type: "textarea", max: 300 }] : [], ok: title,
        submit: async (x) => { const y = await rpc("admin.nameReview", { user: key, action, reason: x.reason || "" }); return y.ok ? null : y.error; } });
      if (v) reopen();
    };
    const actions = [];
    if (!self && can("moderator")) {
      actions.push(act("Send warning", enforce("warning", "Send warning")), act("Restrict", enforce("restriction", "Restrict account", true)), act("Suspend", enforce("suspension", "Suspend account", true)));
      if (u.restrictedUntil) actions.push(act("Remove restriction", lift("restriction", "Remove restriction")));
      if (u.suspendedUntil) actions.push(act("End suspension", lift("suspension", "End suspension")));
      if (can("super")) actions.push(u.banned ? act("Unban", lift("ban", "Unban account")) : act("Ban permanently", enforce("ban", "Ban permanently"), "danger"));
      actions.push(u.verified ? act("Remove verification", nameAct("unverify", "Remove verification")) : act("Verify name", nameAct("verify", "Verify name")), act("Require new name", nameAct("rename", "Require new name", true)));
    }
    const roleSel = can("super") && !self && h("select", { style: "max-width:240px", onchange: async (e) => {
      const role = e.target.value;
      if (!(await confirmBox("Change role?", `${u.name} will become: ${ROLE_LABEL[role]}. They will be signed out and need to sign in again.`, "Change role", true))) return reopen();
      const y = await rpc("admin.role", { user: key, role }); if (!y.ok) oops(y); reopen();
    } }, Object.keys(ROLE_LABEL).map((k) => h("option", { value: k, selected: k === u.role }, ROLE_LABEL[k])));
    dlg.append(...kids(h("div", { class: "row", style: "padding:0 0 10px" }, avatar(u, "lg"), h("div", { class: "mid" }, h("span", { class: "name", style: "font-size:18px" }, u.name, verifiedMark(u)), h("span", { class: "muted" }, "@" + u.username))),
      h("div", { class: "btn-row", style: "margin-bottom:12px" }, statusChips(u)),
      h("dl", { class: "kv" }, h("dt", {}, "Account created"), h("dd", {}, fmtDate(u.createdAt)), h("dt", {}, "Last seen"), h("dd", {}, u.online ? "Online now" : fmtDate(u.lastSeen)),
        h("dt", {}, "Role"), h("dd", {}, roleSel || ROLE_LABEL[u.role]), h("dt", {}, "About"), h("dd", {}, u.about || "—"),
        h("dt", {}, "Activity"), h("dd", {}, `${u.messages} messages · ${u.convos} private conversations`),
        u.suspendedUntil ? [h("dt", {}, "Suspended until"), h("dd", {}, fmtDate(u.suspendedUntil))] : null, u.restrictedUntil ? [h("dt", {}, "Restricted until"), h("dd", {}, fmtDate(u.restrictedUntil))] : null),
      self && h("p", { class: "muted small" }, "This is your own account. Enforcement and role controls are not available on yourself."),
      actions.length ? h("div", { class: "btn-row", style: "margin:14px 0" }, actions) : null,
      h("h3", { style: "margin-top:14px" }, "Enforcement history"),
      table(["When", "Action", "Reason", "By", "Until"], r.history.map((e) => ({ cells: [fmtDate(e.time), e.type, e.reason, e.admin, e.until ? fmtDate(e.until) : "—"] }))),
      h("h3", { style: "margin-top:14px" }, "Name moderation history"),
      table(["When", "Field", "Name", "Result", "Notes"], r.moderation.map((m) => ({ cells: [fmtDate(m.time), m.field, m.value, m.verdict, m.reason] }))),
      h("h3", { style: "margin-top:14px" }, "Reports about this user"),
      table(["When", "Reported by", "Reason", "Status"], r.reports.map((x) => ({ cells: [fmtDate(x.time), x.reporter, x.reason, x.status + (x.note ? ": " + x.note : "")] }))),
      h("div", { class: "actions" }, h("button", { class: "btn ghost", onclick: close }, "Close"))));
    dlg.addEventListener("cancel", close);
    document.body.append(dlg); dlg.showModal();
  }

  async function adminNames(fill, failed) {
    const [r, w] = await Promise.all([rpc("admin.names"), rpc("admin.words")]); if (!r.ok) return failed(r);
    const review = (key, action, needs) => async () => {
      let reason = "";
      if (needs) { const v = await ask({ title: "Require a new name", text: "The person must choose a different name before they can continue.", fields: [{ name: "reason", label: "Reason (required)", type: "textarea", max: 300 }], ok: "Require new name", danger: true }); if (!v) return; reason = v.reason; }
      const y = await rpc("admin.nameReview", { user: key, action, reason }); if (!y.ok) return oops(y); pageAdmin();
    };
    const testIn = h("input", { placeholder: "Type any name to test the filter", maxLength: 60 }), testOut = h("span", { class: "muted small" });
    const runTest = async () => { const y = await rpc("admin.testName", { name: testIn.value }); if (!y.ok) return; testOut.textContent = `Result: ${y.verdict === "ok" ? "allowed" : y.verdict === "flag" ? "allowed, but flagged for review" : "rejected"}${y.reason ? " (" + y.reason + ")" : ""}${y.scripts.length ? " · script: " + y.scripts.join(", ") : ""}`; };
    testIn.addEventListener("keydown", (e) => { if (e.key === "Enter") runTest(); });
    const word = h("input", { placeholder: "Word", maxLength: 40 }), kind = h("select", {}, h("option", { value: "block" }, "Block in names"), h("option", { value: "allow" }, "Always allow"));
    fill(h("div", { class: "card" }, h("h3", {}, `Names awaiting review (${r.users.length})`),
      h("p", { class: "muted small" }, "These names passed the automatic filter but contain a word that can be offensive in some language. Approve real names; ask for a new name otherwise."),
      table(["User", "Joined", ""], r.users.map((u) => ({ cells: [h("div", {}, h("b", {}, u.name), h("div", { class: "muted small" }, "@" + u.username)), fmtDate(u.createdAt),
        h("div", { class: "btn-row" }, h("button", { class: "btn small", onclick: review(u.key, "approve") }, "Approve"), h("button", { class: "btn small ghost", onclick: review(u.key, "verify") }, "Approve and verify"),
          h("button", { class: "btn small danger", onclick: review(u.key, "rename", true) }, "Require new name"))] })))),
    h("div", { class: "card" }, h("h3", {}, "Test the name filter"), h("p", { class: "muted small" }, "This tests the name filter (usernames and display names). Chat messages use a separate, narrower check: only sexual words and comments are stopped there."),
      h("div", { class: "form-row" }, testIn, h("button", { class: "btn", onclick: runTest }, "Test")), h("div", { style: "margin-top:8px" }, testOut)),
    h("div", { class: "card" }, h("h3", {}, "Your own filter words"), h("p", { class: "muted small" }, "Add words the built-in lists miss, or allow a real name that is being stopped. Spelling tricks (numbers, symbols, spaces, repeated letters) are handled automatically."),
      can("super") ? h("div", { class: "form-row" }, word, kind, h("button", { class: "btn", onclick: async () => { const y = await rpc("admin.wordSave", { word: word.value, kind: kind.value }); if (!y.ok) return oops(y); pageAdmin(); } }, "Add")) : h("p", { class: "muted small" }, "Only a Super Administrator can change this list."),
      w.ok ? table(["Word", "Rule", "Added by", ""], w.words.map((x) => ({ cells: [x.word, x.kind === "block" ? "Blocked" : "Allowed", x.added_by || "", can("super") ? h("button", { class: "btn small ghost", onclick: async () => { await rpc("admin.wordSave", { word: x.word, remove: true }); pageAdmin(); } }, "Remove") : ""] }))) : null),
    h("div", { class: "card" }, h("h3", {}, "Moderation log"), table(["When", "User", "Field", "Name", "Decision", "Notes"], r.log.map((m) => ({ cells: [fmtDate(m.time), m.user || "(not registered)", m.field, m.value, m.verdict, m.reason + (m.reviewedBy && m.field !== "review" ? ` · reviewed by ${m.reviewedBy}: ${m.review}` : "")] })))));
  }

  async function adminReports(fill, failed) {
    const r = await rpc("admin.reports"); if (!r.ok) return failed(r);
    fill(h("div", { class: "card" }, h("h3", {}, "User reports"), table(["When", "Reported user", "Reported by", "Reason", "Status", ""], r.reports.map((x) => ({ cells: [fmtDate(x.time),
      h("button", { class: "btn small ghost", onclick: () => adminUserDialog(x.target) }, x.targetName || x.target), x.reporter, x.reason,
      x.status === "open" ? h("span", { class: "chip amber" }, "Open") : h("span", {}, h("span", { class: "chip green" }, "Resolved"), h("div", { class: "muted small" }, x.note)),
      x.status === "open" && can("moderator") ? h("button", { class: "btn small", onclick: async () => {
        const v = await ask({ title: "Resolve report", fields: [{ name: "note", label: "What was done? (required)", type: "textarea", max: 300 }], ok: "Mark resolved", submit: async (y) => { const z = await rpc("admin.reportResolve", { id: x.id, note: y.note }); return z.ok ? null : z.error; } });
        if (v) pageAdmin();
      } }, "Resolve") : ""] })))));
  }

  async function adminAnnouncements(fill, failed) {
    const r = await rpc("admin.annList"); if (!r.ok) return failed(r);
    const edit = (a) => async () => {
      const v = await ask({ title: a ? "Edit announcement" : "New announcement", wide: true, ok: a ? "Save changes" : "Publish",
        fields: [{ name: "title", label: "Title", max: 120, value: a ? a.title : "" }, { name: "body", label: "Description", type: "textarea", max: 2000, value: a ? a.body : "" },
          { name: "priority", label: "Priority", type: "select", value: a ? a.priority : "normal", options: [["low", "Low"], ["normal", "Normal"], ["high", "Important"], ["urgent", "Urgent"]] },
          { name: "audience", label: "Who can see it", type: "select", value: a ? a.audience : "all", options: [["all", "Everyone"], ["members", "Members only (not administrators)"], ["staff", "Administrators only"]] },
          { name: "hours", label: "How long it stays up", type: "select", value: a ? "keep" : "0", options: [...(a ? [["keep", a.expiresAt ? "Keep current end time (" + fmtDate(a.expiresAt) + ")" : "Keep: until removed"]] : []), ["0", "Until removed"], ["24", "Temporary: 24 hours"], ["72", "Temporary: 3 days"], ["168", "Temporary: 7 days"]] },
          { name: "pinned", label: "Pin to the top of Home for everyone who can see it", type: "checkbox", value: a ? a.pinned : false }],
        submit: async (x) => { const y = await rpc("admin.annSave", { id: a && a.id, title: x.title, body: x.body, priority: x.priority, audience: x.audience, pinned: x.pinned, hours: x.hours === "keep" ? 0 : Number(x.hours), keepExpiry: x.hours === "keep" }); return y.ok ? null : y.error; } });
      if (v) { toast(a ? "Announcement updated" : "Announcement published"); pageAdmin(); }
    };
    fill(h("div", { class: "btn-row" }, h("button", { class: "btn", onclick: edit(null) }, "New announcement")),
      r.announcements.length ? r.announcements.map((a) => h("div", {}, annCard(a), h("div", { class: "btn-row", style: "margin-top:8px" },
        a.expiresAt && a.expiresAt < Date.now() ? h("span", { class: "chip" }, "Expired") : null,
        h("button", { class: "btn small ghost", onclick: edit(a) }, "Edit"),
        h("button", { class: "btn small ghost", onclick: async () => { if (!(await confirmBox("Delete announcement?", a.title, "Delete", true))) return; const y = await rpc("admin.annDelete", { id: a.id }); if (!y.ok) oops(y); pageAdmin(); } }, "Delete"))))
        : emptyNote("bell", "No announcements yet", "Publish one to show it to people in the Announcements section."));
  }

  let convoQuery = "";
  async function adminMessages(fill, failed) {
    const r = await rpc("admin.convos", { query: convoQuery }); if (!r.ok) return failed(r);
    const picked = new Set();
    const search = h("input", { placeholder: "Find a conversation by participant", value: convoQuery, maxLength: 40 });
    search.addEventListener("keydown", (e) => { if (e.key === "Enter") { convoQuery = search.value; pageAdmin(); } });
    const mode = () => [{ name: "mode", label: "How to clear", type: "select", value: "hide", options: [["hide", "Remove from chats (a stored copy is kept in the database)"], ["delete", "Permanently delete the stored data"]] },
      { name: "reason", label: "Reason (required, recorded in the audit log)", type: "textarea", max: 300 }];
    fill(h("div", { class: "card" }, h("h3", {}, "Clear messages from conversations"),
      h("p", { class: "muted small" }, "You can see who is in each conversation and how many messages it has, but not what was written. Select one or more conversations to clear."),
      h("div", { class: "form-row" }, search, h("button", { class: "btn ghost", onclick: () => { convoQuery = search.value; pageAdmin(); } }, "Search")),
      h("div", { style: "margin-top:10px" }, r.convos.map((c) => h("label", { class: "check" }, h("input", { type: "checkbox", onchange: (e) => { e.target.checked ? picked.add(c.id) : picked.delete(c.id); } }),
        h("div", { style: "flex:1;min-width:0" }, h("div", {}, c.label), h("div", { class: "muted small" }, `${c.messages} messages` + (c.last ? " · last activity " + fmtDate(c.last) : "")))))),
      h("button", { class: "btn danger", style: "margin-top:12px", onclick: async () => {
        if (!picked.size) return toast("Select at least one conversation", "", { bad: true });
        const labels = r.convos.filter((c) => picked.has(c.id));
        const total = labels.reduce((n, c) => n + c.messages, 0);
        const v = await ask({ title: `Clear ${picked.size} conversation${picked.size > 1 ? "s" : ""}?`, danger: true, ok: "Clear messages",
          text: `This affects ${total} message${total === 1 ? "" : "s"} in:\n• ${labels.map((c) => c.label).join("\n• ")}\n\nEveryone in these conversations will see them emptied.`, fields: mode(),
          submit: async (x) => { const y = await rpc("admin.clear", { scope: "convos", convos: [...picked], mode: x.mode, reason: x.reason }); if (!y.ok) return y.error; toast("Messages cleared", `${y.count} messages affected.`); return null; } });
        if (v) pageAdmin();
      } }, "Clear selected conversations")),
    h("div", { class: "card danger-zone" }, h("h3", {}, "Clear every message on the platform"),
      h("p", { class: "muted small" }, "Removes all messages from the group chat and from every private conversation. Accounts and conversations themselves are kept. Use only when absolutely necessary."),
      h("button", { class: "btn danger", onclick: async () => {
        const total = r.convos.reduce((n, c) => n + c.messages, 0);
        const first = await ask({ title: "Clear ALL messages?", danger: true, ok: "Continue", text: `Step 1 of 2. This affects every conversation on the platform (at least ${total} messages in the list shown). It cannot be undone if you choose permanent deletion.`, fields: mode() });
        if (!first) return;
        if (first.reason.trim().length < 3) return toast("A reason is required", "", { bad: true });
        const second = await ask({ title: "Final confirmation", danger: true, ok: "Clear all messages", text: `Step 2 of 2. To confirm, type CLEAR ALL MESSAGES and enter your password.\n\nMode: ${first.mode === "delete" ? "permanent deletion" : "removed from chats, stored copy kept"}.`,
          fields: [{ name: "confirm", label: "Type CLEAR ALL MESSAGES", max: 40 }, { name: "password", label: "Your password", type: "password", autocomplete: "current-password", max: 100 }],
          submit: async (x) => { const y = await rpc("admin.clear", { scope: "all", mode: first.mode, reason: first.reason, confirm: x.confirm, password: x.password }); if (!y.ok) return y.error; toast("All messages cleared", `${y.count} messages affected.`); return null; } });
        if (second) pageAdmin();
      } }, "Clear all platform messages…")));
  }
})();
