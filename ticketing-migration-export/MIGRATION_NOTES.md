# Migration Notes — Improvement Ticketing System → Company Portal

Exported 2026-10-06. This folder is a **read-only reference copy**. The running Ticketing System
was not modified. The files in `app/` are copies of the working tree at export time, including six
modified files and one new test that weren't committed yet. Every copy is byte-identical to the
original except the redactions listed below (see `MANIFEST.sha256`).
Git snapshot of the unredacted state: tag `pre-migration-20261006` / branch `backup/pre-migration-20261006`.

## 0. Decisions made (2026-10-06)

- **Identity:** the migrated ticketing module uses **Company Portal's existing user accounts and
  authentication**. The Ticketing System must **not** keep its own login, registration, user store,
  password hashing, session store or account-approval flow after migration.
- **Secrets / demo data:** the hard-coded fallback session secret (formerly in `server.js`) and the
  demo account passwords (formerly in `src/seed.js` and `README.md`) must **not** be reused anywhere.
- **Database technology:** to be decided after inspecting Company Portal.

### Redactions in this export

| File | Change |
|---|---|
| `app/src/seed.js` | **Removed** (it created demo accounts with hard-coded passwords). `package.json` still has a `seed` script pointing at it; drop that script during the migration. |
| `app/server.js` | The hard-coded fallback in the `secret:` line was removed and marked `[EXPORT REDACTION]`. |
| `app/README.md` | Demo account table and `npm run seed` step removed and marked `[EXPORT REDACTION]`. |

No `.env`, database files or data, `node_modules`, logs, build output or password hashes are included.
The tests in `app/test/` contain only throwaway fixture strings (`test-password`,
`isolated-test-secret`, `test-secret`). Each test creates its own temporary database, so these
values are not real credentials.

### Reference-only files: do NOT port

These files make up ticketing's own login and user system, which the Portal replaces. They're
included only so you can see what behaviour has to be mapped:

| File / part | Replaced by |
|---|---|
| `app/src/routes/auth.js` (register, login, logout, me, portal-entrance check) | Portal login/logout and its "current user" endpoint |
| `app/src/sessionStore.js` (`sessions` table, `connect.sid` cookie) | Portal session |
| Session setup + `req.user` loader in `app/server.js` | Portal session middleware, which must provide `req.user = {id, name, email, role}` (role mapped, see §4) |
| `app/src/routes/users.js` (approve/reject, role change, soft delete) | Portal user administration. At most, keep a way for Portal admins to assign ticketing roles. |
| `users` and `sessions` tables | Portal user table; ticketing foreign keys point at Portal user IDs |
| Login/register forms, User/Admin entrance tabs, logout, "Manage users" view in `public/` | Portal shell/navigation |
| `app/test/session-persistence.test.js` | Obsolete (tests ticketing's own sessions) |
| `bcryptjs`, `express-session` packages | Not needed by the ticketing module |

## 1. What's in this folder

```
ticketing-migration-export/
├── MIGRATION_NOTES.md        ← this file
├── DEPENDENCIES.md           ← packages, runtime, env var names
├── MANIFEST.sha256           ← checksums of every exported file (+ redaction note)
├── database/
│   ├── schema.sql            ← live schema (after auto-migrations), no data
│   └── schema.json           ← columns, FKs, row counts at export time
└── app/                      ← copy of the application, original layout
    ├── server.js             ← Express entry point
    ├── package.json, package-lock.json
    ├── .replit, .gitignore, README.md
    ├── src/
    │   ├── db.js             ← connection + schema + migrations + backfill
    │   ├── sessionStore.js   ← SQLite express-session store + cookie options  (REFERENCE ONLY)
    │   ├── middleware.js     ← requireAuth / requireRole
    │   ├── workflow.js       ← ticket state machine, role rules, enum lists
    │   ├── ticketUpload.js   ← image upload validation (multer)
    │   │                       (seed.js excluded: demo passwords)
    │   └── routes/
    │       ├── auth.js       ← register / login / logout / me  (REFERENCE ONLY)
    │       ├── tickets.js    ← ticket list/detail/create/actions/export/history/attachment
    │       ├── dashboard.js  ← stats + form options
    │       └── users.js      ← admin account management  (REFERENCE ONLY)
    ├── public/
    │   ├── index.html        ← single-page app shell (all views)
    │   ├── submitted.html    ← post-submit confirmation page
    │   ├── js/app.js         ← all SPA logic
    │   ├── js/submitted.js   ← confirmation page logic
    │   └── css/styles.css    ← entire stylesheet
    └── test/                 ← node:test integration tests
```

**Not exported (by design):** `node_modules/`, `.git/`, `.cache/`, `.config/`, `.local/`, `.upm/`,
`.agents/`, `.claude/`, `backups/`, `data/` (the live database, which holds password hashes and
session rows), and any `.env` (none exists). No logs or build output exist.

The app has no TypeScript, no shared type/schema package, no component library and no image/font
assets. The closest things to "shared types" are the enum lists in `src/workflow.js` and the
CHECK constraints in `database/schema.sql`.

## 2. Architecture

```
Browser (vanilla JS SPA)  ──fetch /api/*──▶  Express 4 (server.js)
  public/index.html                          ├─ express.json()
  public/js/app.js                           ├─ express-session (SqliteSessionStore)
  public/submitted.html                      ├─ req.user loader (global middleware)
                                             ├─ /api/auth       routes/auth.js
                                             ├─ /api/tickets    routes/tickets.js ─ workflow.js, ticketUpload.js
                                             ├─ /api/users      routes/users.js   (admin only)
                                             ├─ /api/dashboard  routes/dashboard.js
                                             ├─ express.static(public/)  at "/"
                                             └─ /api/* → JSON 404
                                                     │
                                                     ▼
                                        better-sqlite3 → data/ticketing.db (WAL)
```

- Single process, synchronous SQLite. Every module imports the one `db` instance from `src/db.js`.
- **Importing `src/db.js` has side effects.** It creates `data/`, creates the tables if they're
  missing, adds missing columns (`ALTER TABLE`), and backfills `ticket_events` and completion
  fields. `src/sessionStore.js` creates the `sessions` table when imported.
- There's no server-side rendering. The HTML is static, and all content is rendered client-side from JSON.

## 3. Request flow and authentication (current behaviour; replaced by Portal auth, see §0)

1. `express-session` reads the `connect.sid` cookie and loads the session row from the `sessions` table.
2. The global middleware in `server.js` loads `req.user = {id, name, email, role}` when
   `req.session.userId` is set, but only for users with `status = 'active' AND deleted_at IS NULL`.
   Otherwise it destroys the session and clears the cookie.
   **`requireRole()` and `ticketUpload.js` read `req.user.role`, so this middleware must be ported with them.**
3. Route guards: `requireAuth` (any logged-in user), `requireRole('admin')` (the whole `/api/users` router).

Auth details (`src/routes/auth.js`):
- Register: name/email/password, password at least 6 characters, email lower-cased. Always creates
  `role='user', status='pending'` and doesn't log the user in.
- Login: bcrypt compare, then a status check (`pending` → 403, `rejected` → 403), then the **portal
  check**. The body field `portal` is `'user'` or `'admin'`. `user` accounts can't use the admin portal,
  `admin` accounts can't use the user portal, and `personnel` can use either.
  Then `session.regenerate()` (protection against session fixation) and `session.userId = id`.
- Logout: destroys the session row and clears the cookie.
- `GET /me`: returns the current user, or 401 (and clears a stale cookie).

Session cookie (`src/sessionStore.js`): name `connect.sid`, `httpOnly`, `sameSite: 'lax'`,
`secure: 'auto'`, `maxAge` 30 days, `path: '/'`. Expired rows are pruned at startup and every hour.

## 4. Roles and permissions

Roles are stored in `users.role` (CHECK constraint). `personnel` is shown in the UI as **"Management"**
(`ROLE_LABELS` in `workflow.js`).

| Capability | user | personnel (Management) | admin |
|---|---|---|---|
| Self-register | ✅ (becomes pending user) | — | — |
| Submit ticket | ✅ + optional image | ✅ (no image) | ✅ (no image) |
| View tickets / history / attachment | own only | all | all |
| acknowledge / start / complete / reopen | ❌ | ❌ (403 view-only) | ✅ |
| close | own ticket, only when `Done` | ❌ | any non-Closed ticket |
| Dashboard / CSV export | own data only | all | all |
| Manage users (approve, reject, role, delete) | ❌ | ❌ | ✅ |

Admin safety rules (`routes/users.js`): an admin can't change their own status or delete their own
account, and the system won't demote, deactivate or delete the **last active admin**. Deletion is a
soft delete (`deleted_at`). The row and email are kept so ticket ownership and history still resolve.

Where the permission logic lives (all of it must move together):
- `src/workflow.js` → `TRANSITIONS`, `canTransition()`, `availableActions()` (the API returns
  `ticket.actions`, and the frontend shows only those buttons)
- `src/routes/tickets.js` → `personnel` block on actions, owner-only visibility for `user`, `?mine=1`
- `src/routes/dashboard.js` → `user` scoped to own tickets
- `src/ticketUpload.js` → only `user` may attach
- `public/js/app.js` → `navFor(role)`: which tabs each role sees (UI only; the server enforces the rules)

## 5. Ticket lifecycle

```
New ─acknowledge▶ Acknowledged ─start▶ In Progress ─complete▶ Done ─close▶ Closed
                                   ▲                         │            │
                                   └──────── reopen ─────────┴────────────┘
```
- `acknowledge` auto-assigns the ticket to the acting admin if it's unassigned.
- `complete` sets `completed_at`, `completed_by` and `resolution_note` (from the optional `{note}`).
- An admin `close` of a ticket that was never completed also stamps the completion fields.
- `reopen` clears the completion fields. The history stays in `ticket_events`.
- Every action, including `submit`, writes a row to `ticket_events` (append-only).

Enumerations (`src/workflow.js`), also served by `GET /api/dashboard/options`:
- Statuses: New, Acknowledged, In Progress, Done, Closed
- Priorities: Low, Medium, High
- Departments: HR, Finance, Sales, Procurement, Project, Operation, Others
- Categories: 15 values (System Failure … Others). **Existing data uses retired categories**
  (`General`, `Facilities`), which list filters deliberately still accept.

## 6. API reference

| Method | Path | Guard | Notes |
|---|---|---|---|
| POST | `/api/auth/register` | public | → 201 `{pending:true}` |
| POST | `/api/auth/login` | public | `{email, password, portal}` → `{user}` |
| POST | `/api/auth/logout` | — | |
| GET | `/api/auth/me` | — | `{user}` or 401 |
| GET | `/api/tickets` | auth | query: `status, category, q, from, to (YYYY-MM-DD), mine=1` |
| GET | `/api/tickets/export.csv` | auth | same filters; UTF-8 BOM; protected against formula injection |
| GET | `/api/tickets/:id` | auth + visibility | ticket includes `actions[]` and `attachment` |
| GET | `/api/tickets/:id/history` | auth + visibility | `{events}` |
| GET | `/api/tickets/:id/attachment` | auth + visibility | image bytes; `no-store`, `nosniff` |
| POST | `/api/tickets` | auth | JSON or multipart (`attachment` field, 1 file, ≤5 MB, JPEG/PNG with file-signature check) |
| POST | `/api/tickets/:id/:action` | auth, not personnel | `acknowledge/start/complete/close/reopen`, optional `{note}` |
| GET | `/api/dashboard` | auth | totals, byStatus, byCategory, weekly (12 wks), byAssignee, register |
| GET | `/api/dashboard/options` | auth | enum lists |
| GET | `/api/users` | admin | non-deleted users incl. status and reviewer |
| PATCH | `/api/users/:id/status` | admin | `{status: 'active' \| 'rejected'}` |
| PATCH | `/api/users/:id/role` | admin | `{role}` |
| DELETE | `/api/users/:id` | admin | soft delete |

After migration, the `/api/auth/*` and `/api/users/*` endpoints are **not** carried over. The
Portal provides them. Only `/api/tickets/*` and `/api/dashboard/*` move.

Errors are always `{ error: "<message>" }`, with status codes 400/401/403/404/409/413/500.

## 7. Database

See `database/schema.sql` (exact live DDL) and `database/schema.json`.

| Table | Purpose | Migrate? |
|---|---|---|
| `users` | accounts, roles, approval status, soft delete | Map onto Portal users (see §9) |
| `tickets` | tickets | **Yes** |
| `ticket_events` | audit log | **Yes** |
| `ticket_attachments` | one image per ticket, stored as a BLOB | **Yes** (empty at export) |
| `sessions` | login sessions | **No** (temporary) |

User foreign keys that must be remapped if user IDs change:
`tickets.created_by`, `tickets.assigned_to`, `tickets.completed_by`, `ticket_events.actor_id`,
`users.reviewed_by`.

Dates are stored as TEXT `YYYY-MM-DD HH:MM:SS` in **UTC** (`datetime('now')`). The dashboard uses
SQLite date functions (`julianday`, `date(..., 'weekday 0', '-6 days')`, `'start of month'`),
which need rewriting for PostgreSQL.

Row counts at export: users 12 (7 soft-deleted), tickets 9, ticket_events 29,
ticket_attachments 0, sessions 9.

**Data export:** the data is intentionally not in this folder. A verified copy exists at
`backups/ticketing-pre-migration-20261006.db` in the source project. Always copy the database with
the app stopped, or use SQLite's backup API: the live `-wal` file holds recent writes.
**The published Cloud Run deployment has its own ephemeral database.** If real users have been
using the published URL, export that data separately.

## 8. Frontend

- `index.html` contains every view. `app.js` shows and hides them:
  - Auth view: User login / Admin login tabs, login form, register form
  - `#submit-view` (ticket form) · `#list-view` (My requests / All tickets / Tickets, with
    search and filters, action buttons, note box, history timeline, attachment link)
  - `#dashboard-view` (KPI tiles, weekly completions chart, status/category bars, workload,
    request register, job record at `/?view=dashboard&job=N`)
  - `#users-view` (pending / active / not-approved lists; approve, reject, role, delete with inline confirm)
- `submitted.html?id=N`: opened in a new tab after a user submits; it polls the ticket's progress.
- Keeping data fresh: `BroadcastChannel('ticketing')` syncs open tabs, plus polling every 20 seconds while the tab is visible.
- `api()` helper in `app.js` sends JSON or FormData and goes back to login on a 401.
- Cache-busting query strings on assets: `?v=20261005-ticket-media`.

**Hard-coded root paths** (these need changing if the app is mounted under a prefix such as `/tickets`):
`fetch('/api' + path)` in `app.js`; `fetch('/api/tickets/…')` and `location.replace('/')` in
`submitted.js`; `/css/styles.css` and `/js/*.js` in both HTML files; `/submitted.html?id=` and
`/?view=dashboard&job=` in `app.js`; `history.replaceState(null, '', '/')` in `app.js`.

**CSS:** design tokens are on `:root` (green/teal palette), and the class names are generic
(`.card`, `.tab`, `.nav`, `.container`, `.hidden`, `.kpis` …). They will clash with Portal styles
unless scoped (for example under a `.ticketing` wrapper class).

## 9. Integration decisions for Company Portal

1. **Identity: DECIDED, use the Portal's users and login** (see §0). Drop `routes/auth.js`,
   `sessionStore.js` and `routes/users.js`. Set `req.user` from the Portal's session. Map roles
   (`user` / `personnel` / `admin` → Portal roles or a ticketing-specific permission). Remap the user
   foreign keys listed in §7 to Portal user IDs, matching existing ticketing users to Portal users
   by email. Ticketing users with no Portal account (including soft-deleted ones) need a decision:
   create inactive Portal accounts for them, or point their history at a placeholder "former user".
   Never carry over `password_hash` values.
2. **Name collisions to check in the Portal:** tables `users`, `sessions`; routes `/api/auth/*`,
   `/api/users/*`, `/api/dashboard/*`; static `/index.html`, `/css/styles.css`, `/js/app.js`;
   cookie `connect.sid`; BroadcastChannel `ticketing`.
3. **Database engine: to be decided after inspecting the Portal.** If the Portal uses PostgreSQL/Drizzle/Prisma, port the schema (INTEGER
   AUTOINCREMENT → serial/identity, TEXT dates → timestamptz, BLOB → bytea or object storage) and
   the SQLite-specific SQL (`datetime('now')`, `julianday`, `IFNULL`, boolean `SUM(expr)`, `ON CONFLICT`).
   All DB access is synchronous `better-sqlite3`; an async driver means adding `async/await` throughout the routes.
4. **Migrations.** There's no migration tool. `src/db.js` handles schema changes at startup. Replace it
   with the Portal's migration mechanism, using `database/schema.sql` as the target state.
5. **Secrets.** The ticketing module needs no secret of its own; it relies on the Portal's session
   configuration. Don't reintroduce a hard-coded fallback secret.
6. **Seed data.** No demo accounts. `src/seed.js` was excluded and its passwords must not be reused.
7. **Tests.** `app/test/*.test.js` start the real `server.js` and log in through `/api/auth/login`,
   which won't exist after migration. Rewrite them to authenticate through the Portal (or inject
   `req.user` in a test harness). `ticket-attachments.test.js` is the most valuable to port
   (upload validation rules). `user-deletion.test.js` becomes the Portal's responsibility.
   `session-persistence.test.js` is obsolete.

## 10. Suggested migration order

1. Inspect Company Portal: its stack, database engine (§9.3), user table, roles and how sessions expose the current user.
2. Define the role mapping (§4) and the user-ID mapping by email (§9.1).
3. Port the schema for `tickets`, `ticket_events` and `ticket_attachments` only, with user foreign keys pointing at the Portal user table.
4. Port `workflow.js` and `ticketUpload.js` unchanged. They're pure logic.
5. Port `middleware.js`'s guards on top of the Portal's `req.user`. Don't port `auth.js`, `sessionStore.js` or `users.js`.
6. Port `routes/tickets.js` and `routes/dashboard.js`.
7. Port the frontend under a prefix: remove the login/register/Manage-users views and logout, use Portal navigation, fix the hard-coded paths and scope the CSS.
8. Migrate the data (remapping user IDs, no password hashes), check row counts against §7, and run the rewritten tests.
9. Keep the original Ticketing System running read-only until the Portal is verified.
