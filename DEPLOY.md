# Deploying the Sunset Drift server

## Run it on your computer
Install Node.js 18 or newer, then in this folder run `npm install` and `npm start`.
Open http://localhost:3000/health. You should see `"ok":true`.

## 1. GitHub
1. Sign in at github.com, click **+** > **New repository**, name it `sunset-drift-server`, click **Create repository**.
2. Click **uploading an existing file**.
3. Drag in `server.js`, `staff.js`, `staff.html`, `package.json` and `DEPLOY.md`, then **Commit changes**.

Never upload `node_modules` or `data` (it holds player profiles).

## 2. Render
1. Sign in at render.com with GitHub.
2. **New** > **Web Service**, then pick `sunset-drift-server`.
3. Language **Node**, Build command `npm install`, Start command `npm start`, plan **Free**.
4. Under **Environment Variables** add `OWNER_USERNAME` (your choice, lowercase) and `OWNER_PASSWORD`
   (12+ characters, used nowhere else). Without these, staff login stays off. Never put them in a file.
   Optional: Health Check Path `/health`.
5. **Deploy**, and wait for the service to show as live.
6. Copy the `https://....onrender.com` address and open it with `/health` on the end.

## 3. The game
In `index.html` set `const SERVER_URL = "https://YOUR-NAME.onrender.com";`
Zip it as `index.html`, upload to itch.io, tick **This file will be played in the browser**.

## Good to know
- The free plan sleeps after 15 idle minutes and takes about a minute to wake.
- Profiles and friends are saved to a local file. On the free plan that file is wiped on sleep,
  restart or redeploy. To keep it: use a paid instance, add a persistent disk, and set the
  `DATA_DIR` environment variable to the disk's mount path.
- Rooms live in memory, so a restart closes them. Run only one instance.
- Optional `ALLOWED_ORIGINS`: comma-separated list of web addresses allowed to connect (default: any).
- Scores and positions come from each player's browser, so the server cannot stop cheating.

## Staff
Dashboard: `https://YOUR-NAME.onrender.com/staff`. The owner creates admin and moderator accounts there.
- Moderator: reports, bans up to 7 days, lift temporary bans set by moderators.
- Admin: also permanent bans, spectating, moderation log.
- Owner: also manages staff accounts.

On the free plan, **bans, reports, logs and admin/moderator accounts are erased** when the server
sleeps, restarts or redeploys. The owner login survives. Use a persistent disk (`DATA_DIR`) before relying on bans.

Privacy: no raw IP addresses are stored. A banned player's network is kept as a keyed hash for up to
30 days, and only flags new profiles for review. Tell players about this in your rules.
