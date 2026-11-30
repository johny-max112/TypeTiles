# Offline Solo development mode

Offline Solo is an explicit, single-computer mode. It binds the backend to loopback and uses SQLite for local student accounts and solo gameplay.

Configure the backend process with:

```text
APP_MODE=offline-solo
DATABASE_PROVIDER=sqlite
DATABASE_PATH=C:\TypeTilesData\offline-solo.db
OFFLINE_JWT_SECRET=<a unique random secret of at least 32 characters>
PORT=3001
```

Configure the Vite process separately:

```text
VITE_APP_MODE=offline-solo
VITE_API_URL=http://127.0.0.1:3001/api
```

Open the frontend at `http://127.0.0.1:5173` (start Vite with `--host 127.0.0.1`) so the frontend and API use the same loopback hostname and the browser sends its session cookie. In production mode, configure `CLIENT_URL` to the exact HTTP loopback frontend origin. The frontend rejects non-loopback API URLs or a hostname mismatch, checks the backend's application-mode response header, and the offline backend does not start the classroom WebSocket server. Google Fonts load only in online builds; Offline Solo uses the existing system-font fallbacks. Keep the offline JWT secret private and different from `JWT_SECRET`.

The backend rejects Offline Solo startup unless the provider is explicitly SQLite, the database path is an absolute file path, and the offline JWT secret is strong. Resend, email verification, and password-reset secrets are not required in this mode. Changing `APP_MODE` back to `online` restores the existing online authentication path; account type and JWT secrets keep offline accounts and sessions isolated.

## SQLite schema migration

On startup, SQLite adds `users.account_type` with existing rows classified as `online`. It then rebuilds `users` inside a transaction when necessary to make `email` nullable, copies all supported user columns and IDs, restores foreign-key enforcement, and runs `PRAGMA foreign_key_check`. A failed migration stops backend startup instead of using a partially migrated database. Local registration stores a SQL `NULL` email, assigns the `offline` account type and Student role, and creates the user's stats and onboarding rows. PostgreSQL schema and migrations are not changed.

The existing solo match creation, result submission, and history endpoints are used unchanged and continue to associate match rows with the authenticated local user ID.

## Windows desktop build

From the repository root on Windows, run `npm ci`, `npm ci --prefix server`, then `npm run desktop:dist`. The desktop build compiles the Offline Solo frontend and backend, stages only production server dependencies, bundles the matching Node runtime for SQLite compatibility, and creates the NSIS installer under `release`. Installed player data and the stable offline JWT secret are stored in Electron's user-data directory and are not removed by uninstall.
