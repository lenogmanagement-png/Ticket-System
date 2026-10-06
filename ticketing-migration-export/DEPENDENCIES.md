# Dependencies — Improvement Ticketing System

Exported 2026-10-06 from the working tree of the Ticketing System Replit project
(last commit `ff0b408` + uncommitted session-persistence changes; snapshot tag `pre-migration-20261006`).

## Runtime

| Item | Requirement | Where it's declared |
|---|---|---|
| Node.js | 20.x (workspace runs v20.20.0) | `.replit` → `modules = ["nodejs-20"]` |
| Module system | ES modules (`import`/`export`) | `package.json` → `"type": "module"` |
| Package manager | npm (lockfile v3 included) | `app/package-lock.json` |
| Build step | None — no bundler, no transpiler, no `dist/` | — |

## npm packages (production)

| Package | Range in package.json | Installed version | Used in | Purpose |
|---|---|---|---|---|
| `express` | `^4.21.0` | 4.22.3 | `server.js`, `src/routes/*.js` | HTTP server, routing, static files |
| `express-session` | `^1.18.0` | 1.19.0 | `server.js`, `src/sessionStore.js` | Cookie sessions (custom SQLite store) |
| `better-sqlite3` | `^11.3.0` | 11.10.0 | `src/db.js`, `src/sessionStore.js` | SQLite driver (synchronous) |
| `bcryptjs` | `^2.4.3` | 2.4.3 | `src/routes/auth.js`, `src/seed.js` | Password hashing (cost 10) |
| `multer` | `^2.4.0` | 2.4.0 | `src/ticketUpload.js` | Multipart parsing for the ticket image attachment (memory storage) |

**Needed by the migrated ticketing module** (Portal login replaces ticketing's own; see MIGRATION_NOTES.md §0):

| Package | Still needed? |
|---|---|
| `express` | Yes (or the Portal's equivalent) |
| `multer` | Yes, for the ticket image upload |
| `better-sqlite3` | Only if the Portal database is SQLite (to be decided) |
| `express-session` | **No.** Use the Portal's session. |
| `bcryptjs` | **No.** It was only used by ticketing's own login and the excluded seed script. |

Notes:
- `better-sqlite3` is a **native addon**. It needs a prebuilt binary for the target Node version or a C/C++ toolchain to compile. Reinstall it in the target project; don't copy `node_modules`.
- The routes are written for **Express 4**. If Company Portal uses Express 5, review the path patterns (`/:id/:action`) and error handling.
- If Company Portal uses PostgreSQL instead of SQLite, `better-sqlite3` gets replaced, and all queries in `src/` need porting (see MIGRATION_NOTES.md §9).

## npm packages (development)

None. Tests use the built-in `node:test` runner (`npm test` → `node --test test/*.test.js`).

## Frontend dependencies

None. The frontend is plain HTML/CSS/JS with no CDN scripts, web fonts or external stylesheets.
Browser APIs used: `fetch`, `FormData`, `BroadcastChannel`, `URLSearchParams`, `history.replaceState`, `window.open`.

## Environment variables (names only)

| Name | Required | Used in | Purpose |
|---|---|---|---|
| `SESSION_SECRET` | Only in the old app | `server.js` | Signed ticketing's own session cookie. **Not needed after migration:** the Portal's session configuration takes over. The hard-coded fallback that used to be in `server.js` was redacted from this export and must not be reused. |
| `PORT` | No | `server.js` | HTTP listen port. Defaults to 5000. The Portal's own value applies. |

No other environment variables are read. There is no `.env` file in the project, and none was exported.

## External services / integrations

None. No email, SMS, OAuth/SSO, payment, storage bucket, analytics or third-party API.
All state (users, tickets, audit log, image attachments, sessions) lives in one local SQLite file, `data/ticketing.db`, which is **not** included in this export.

## Replit platform configuration

From `app/.replit` (for reference only; merge it into the Portal's `.replit`, don't copy it over):
- Run workflow `Start App`: `npm start`, waits for port 5000, webview output.
- Port mappings: 5000→80 (the app); 5055→3000 and 5056→3001 (not used by the app code).
- Deployment: `deploymentTarget = "cloudrun"`, `run = "npm start"`. The deployment filesystem is ephemeral, so a SQLite file written there doesn't persist reliably.
- `app.set('trust proxy', 1)` in `server.js` is needed behind Replit's HTTPS proxy so Secure cookies are issued.
