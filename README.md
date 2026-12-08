# Chatter

A private messaging platform: real-name accounts with unique usernames, a group chat, private two-person
conversations, multilingual name moderation and a full administrator dashboard.
Built with Node.js, Express, Socket.IO and PostgreSQL.

## Files
- `server.js` – the server: accounts, conversations, permissions, administration
- `db.js` – database tables and constraints (created and upgraded automatically on start)
- `moderation.js` – the name filter (usernames and display names) and the chat check (sexual words and comments only)
- `public/index.html`, `public/app.css`, `public/app.js` – the web app

## Settings (environment variables on Render)
| Name | Needed | What it is |
|---|---|---|
| `DATABASE_URL` | Yes | PostgreSQL connection string (for example from Neon). The site will not start without it. |
| `ADMIN_USERNAME` | Yes, to get an admin | Username(s) that become **Super Administrator**, separated by commas. Example: `ayaan` |
| `GIPHY_API_KEY` | Optional | Turns on GIF search inside the GIF button. Without it, people can still upload GIF files. |
| `SESSION_SECRET` | Optional | Any long random text. If missing, one is derived from the database URL. |

**To make yourself the administrator:** create your account on the site first, then add `ADMIN_USERNAME`
with your username on Render (Environment tab) and save. The service restarts and your account becomes
Super Administrator. From then on you can promote other people inside the Admin Dashboard.

## What it does
**Accounts**
- Register with first name, last name, a unique username and a password. The real name is what others see.
- Usernames are unique in the database (primary key), not case-sensitive, and look-alikes are refused
  (`Ayaan`, `ayaan`, `aya.an`, `4yaan`-style tricks). The form checks availability while you type.
- Passwords are stored hashed (scrypt). Changing your password signs out other devices.

**Name moderation** (usernames and display names only)
- Works across English, Hindi (Devanagari and Hinglish), Urdu, Punjabi, Bengali, Tamil, Telugu, Marathi,
  Gujarati, Malayalam, Kannada, Arabic, Spanish, French, German and more.
- Sees through numbers, symbols, spaces, dots and repeated letters used to disguise a word.
- Real names that only *contain* a blocked sequence (Harshit, Dikshit, Nazia, Gandhi...) are allowed.
- Names that are offensive in one language but real names in another are allowed and sent to administrators for review.
- Administrators can add their own blocked or allowed words, and test any name, from the dashboard.
- It is a rule-based filter, so it will not catch everything. The review queue and reports cover the rest.

**Chat messages**
- Swearing, insults and slang are allowed. Only sexual words and comments are stopped: the message is not sent and the sender is told why.

**Photos, stickers and GIFs**
- Photos (JPEG, PNG, WebP) are shrunk in the browser and stored in the database. Animated GIF files up to 2.5 MB can be uploaded.
- A built-in sticker set (large emoji).
- Optional GIF search: add a free GIPHY API key as the `GIPHY_API_KEY` environment variable. Results are limited to a PG rating.
- Pictures follow the same privacy rules as messages: only people in the conversation can load them.
- Pictures are not scanned automatically. Use Report and Block for unwanted pictures.

**Private conversations**
- Exactly two people. To chat with someone you send them a friend request (they accept or decline), or send a private link.
- Links are unguessable, single-use, can expire (1 hour, 24 hours, 7 days) and can be revoked.
- Every request is checked on the server: only the two participants can read, send, pin or clear.
- Replies, delete for me / for everyone, pinned messages, sent / delivered / seen, typing, unread counts.
- Archive (kept under Archived Chats, nothing deleted; archived chats stay quiet but show an unread count).
- Block (they cannot message or invite you or see you online, and are not told), report a user.

**Administration** (roles: Super Administrator, Moderator, Support Administrator)
- Dashboard with live statistics and charts, user search and profiles.
- Warning, temporary restriction, temporary suspension, permanent ban. Each needs a reason and is recorded.
- Name review queue, user reports, announcements (priority, audience, pinned, temporary).
- Clear messages from chosen conversations or the whole platform, with confirmations. Administrators see who
  is in a conversation and how many messages, never the content.
- Audit log of every administrator action.
- Opening the dashboard asks for the password again; access locks after 30 minutes.

| | Support | Moderator | Super |
|---|---|---|---|
| View statistics, users, reports, audit log | ✓ | ✓ | ✓ |
| Review names, resolve reports, warn, restrict, suspend | | ✓ | ✓ |
| Ban / unban, manage roles, announcements, clear messages, filter words | | | ✓ |

## Deploy
1. Upload all files to your GitHub repository (keep the `public` folder).
2. On Render: build command `npm install`, start command `npm start`.
3. Set `DATABASE_URL` and `ADMIN_USERNAME` under Environment.
4. Deploy. The database upgrades itself; existing accounts, chats and messages are kept.

## Good to know
- Profile pictures are coloured initials; there is no photo upload.
- "Verified" is a badge an administrator gives after checking a name. No identity documents are collected.
- There is no "forgot password". A Super Administrator cannot reset passwords either.
- People who registered before this update are asked for their real first and last name the next time they open the site.
- On Render's free plan the server sleeps after 15 minutes without visitors.
