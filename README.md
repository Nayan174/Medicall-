# MediCall - Medicine Reminder (v1.1, hardened)

Express API + vanilla JS/Tailwind frontend, JSON-file storage, English / Marathi / Hindi.

## Run
```bash
npm install
ADMIN_PASSWORD='choose-a-strong-one' npm start   # http://localhost:5000
```
If `ADMIN_PASSWORD` is unset, a random one is printed to the server log on startup.

## Accounts
- Patients: register in the app, or use **Instant Patient Demo Login** (disable with `ENABLE_DEMO=false`).
- Admin: `ADMIN_EMAIL` / `ADMIN_PASSWORD` environment variables. There are no default credentials.

## Deploy (Render / Railway)
Build `npm install`, start `npm start`, health check `/api/health`. `render.yaml` generates the admin password and session secret; read the password in the Render dashboard.

## Important limitations
- **Storage:** data lives in `data/db.json`. Free hosts have ephemeral disks, so data resets on redeploy. Attach a persistent disk and set `DATA_DIR`, or move to a real database.
- **Alarms** run in the browser tab. They will not ring if the tab is closed or the phone is locked. Reliable reminders need Web Push / a service worker or a native app.
- Run a single instance (the JSON store is not multi-process safe).
