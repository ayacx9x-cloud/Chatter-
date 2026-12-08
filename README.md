# Chat Site

A real-time chat website. Everyone who opens it signs in with a username and password, then can talk in the
group chat ("Everyone") or privately with any other person. Built with Node.js, Express, Socket.IO and PostgreSQL.

## Features
- Username + password accounts (first sign-in creates the account)
- One group chat with everyone, plus private one-to-one chats
- Messages and accounts are saved in a database
- Save any person under your own name for them ("Save as…" in a private chat); only you see it
- Reply to a message, delete a message for everyone (your own) or just for you, and clear a chat for yourself
- "Seen" / "Not seen" on your messages in private chats
- An "about" line for each person, shown in private chats
- Online/offline dots, unread badges, typing indicator
- Works on phones and desktops

## Files
- `server.js` – the chat server
- `store.js` – saves users and messages (PostgreSQL, or a local `data.json` file if no database is set)
- `public/index.html` – the web page
- `render.yaml`, `package.json` – deployment settings

## 1. Put it on GitHub
Create a new repository and upload every file in this folder. Keep `index.html` inside the `public` folder.
Do not upload `node_modules` or `data.json`.

## 2. Create a database (this is what keeps chats saved)
Render's free web services wipe their local files on every restart, so chats must live in a database.

- Easiest for the long term: create a free PostgreSQL database at a provider such as Neon (neon.tech)
  and copy its **connection string** (it starts with `postgres://` or `postgresql://`).
- Or use Render: **New > Postgres > Free**, then copy the **Internal Database URL**.
  Note: Render's free databases expire 30 days after creation unless upgraded.

## 3. Deploy on Render
1. **New > Web Service**, connect your GitHub repository.
2. Runtime **Node**, Build Command `npm install`, Start Command `npm start`, Instance type **Free**.
3. Under **Environment**, add a variable named `DATABASE_URL` and paste the connection string from step 2.
4. Create the service. Render gives you a link like `https://your-name.onrender.com` to share.

The tables are created automatically the first time the server starts.
In the Render logs you should see `storage: postgres`. If it says `storage: file`, `DATABASE_URL` is missing
and chats will be lost on restart.

## Run on your computer
```
npm install
npm start
```
Open http://localhost:3000 (without `DATABASE_URL`, data is saved to `data.json`).

## Good to know
- There is no "forgot password" feature. A forgotten password means that username can't be recovered.
- On Render's free plan the server sleeps after 15 minutes without visitors; the next visit takes about a minute.
