# Improvement Ticketing System

A small web app where users submit improvement inquiries/requests as tickets, and
personnel/admins move them through a lifecycle.

## Lifecycle

```
New ──acknowledge──▶ Acknowledged ──start──▶ In Progress ──complete──▶ Done ──close──▶ Closed
```

| Action        | Who can do it            | From → To                       |
|---------------|--------------------------|---------------------------------|
| submit        | any logged-in user       | → New                           |
| acknowledge   | personnel, admin         | New → Acknowledged (auto-assigns to that person) |
| start         | personnel, admin         | Acknowledged → In Progress      |
| complete      | personnel, admin         | In Progress → Done              |
| close         | ticket owner (user), personnel, admin | Done → Closed (admin may close from any state) |
| reopen        | personnel, admin         | Done/Closed → In Progress       |

## Record keeping & dashboard

Everything users and staff enter is stored in SQLite and surfaced on the **Dashboard** tab.

- **Ticket details** — title, description, department (HR, Finance, Sales, Procurement, Project, Operation, Others), category, priority. (Older tickets may also carry a free-text location.)
- **Image attachment** — User accounts may optionally attach one JPEG (`.jpg`/`.jpeg`) or PNG (`.png`) image, up to 5 MB (5,242,880 bytes), when submitting a new ticket. Staff cannot upload images. The server checks size, extension, MIME type, and file signatures. Images are stored with the ticket in SQLite and available to its owner and staff through the ticket list and confirmation page.
- **Completion record** — when a job is marked done, the app stores *when* it was
  completed, *who* completed it, and an optional **resolution note** ("what was done").
- **Activity log** (`ticket_events`) — an append-only history of every submit /
  acknowledge / start / complete / close / reopen, with who did it, when, and any note.
  Open it per ticket with the **History** button.
- **Dashboard** — KPI tiles (open, awaiting acknowledgement, completed, completed
  this month, average time to complete), jobs completed per week, tickets by status
  and category, staff workload, and a searchable **Request register** listing every
  request (filter All / Open / Completed) with its status, handler, completion and note.
- **CSV export** — download all (or the currently filtered) tickets for Excel/Sheets.

**New tabs after key moments**

- When a user submits a ticket, a new tab opens with a confirmation page
  (`/submitted.html?id=N`): "Your inquiry is in the system", the reference number,
  everything they entered, and a progress tracker that refreshes itself.
- When personnel/admin mark a job done (or close it), a new tab opens on the dashboard
  (`/?view=dashboard&job=N`) with that job's full record and activity log on top and
  the job highlighted in the completed jobs log.
- Open dashboards and ticket lists update live: other tabs in the same browser refresh
  immediately, and every open dashboard/ticket list re-checks the server every 20 seconds.
- If the browser blocks the new tab, a notice with a link appears instead.

Users see dashboard numbers for their own tickets only; personnel and admins see everything.

Existing databases are upgraded automatically on startup: new columns are added and
older tickets get a backfilled "submitted" event. Tickets that were already Done/Closed
get their last-updated time as the completion time.

## Roles and login

The available entrances are:

| Entrance        | Who                       | Lands on        | Tabs                                                     |
|-----------------|---------------------------|-----------------|----------------------------------------------------------|
| **Lenog SSO**  | `user`                    | Submit a ticket | Submit a ticket · My requests                            |
| **Lenog SSO** or **staff recovery login** | `personnel` (Management) | Dashboard | Dashboard · All tickets · Submit a ticket · My requests |
| **Lenog SSO** or **staff recovery login** | `admin` | Tickets | Tickets · Dashboard · Manage users · Submit a ticket · My requests |

LENOG Portal LOS is the default entrance for every role. Opening Ticketing or a
ticket confirmation page first tries to reuse the user's existing portal session
without a login prompt. If LOS requires sign-in or consent, Ticketing automatically
retries once through the portal's own interactive authorization flow. Existing Clerk
sessions are reused there. Error returns show a retry screen rather than starting a
redirect loop, and retries preserve the requested page or ticket confirmation.

Existing and future LOS users receive an active Ticketing identity automatically
on their first successful SSO visit, with no Ticketing registration, password, or
approval request. The local record exists to retain ticket ownership, audit history,
and module permissions; the permanent identity is the LOS issuer and subject id.
Existing staff can still use the collapsed recovery login (`/?login=admin`).
Existing accounts, password hashes, roles, and explicit access revocations remain
intact. Staff roles are managed under **Manage users** and are not inferred from
untrusted portal profile fields.

The top-bar **Home** link returns to Lenog without ending the ticketing session.
It opens `/app` on the configured `SSO_ISSUER` host, the Lenog page containing
the company systems. Set `LENOG_HOME_URL` only to override this destination.

### Account approval

Separate Ticketing registration is retired: `/api/auth/register` returns HTTP 410
and directs clients to LENOG SSO. Existing pending accounts remain available for
review and become active when linked through verified LENOG access.
Admins see a red count on the **Manage users** tab; the *Pending approval* list there has
**Approve** / **Reject** buttons. Rejected accounts move to *Not approved* and can still be
approved later. Who approved/rejected an account and when is recorded. Accounts that existed
before this feature stay active.

Every admin can delete active, pending, or rejected accounts from **Manage users**
by clicking Delete, then Confirm deletion inside the account row. The confirmation
also works in embedded previews where browser popups are blocked. Admins cannot delete their own account or the
last active admin. Deleted accounts disappear from user management and lose login
and existing-session access. Account records and their email addresses remain reserved
to preserve ticket ownership, completion records, and activity history.

- **user** — submits tickets, sees and closes only their own.
- **personnel** (shown as **Management**) — sees all tickets, their history and the dashboard
  (and can export CSV), can submit tickets and comment, and can acknowledge, start,
  complete, close completed tickets, and reopen tickets. Cannot manage accounts or delete tickets.
- **admin** — acknowledges / marks in progress / marks completed / reopens any ticket,
  closes any ticket, and manages/approves accounts.

New LOS identities are always created as **user**. An admin promotes accounts to
personnel/admin from the "Manage users" panel.

### Lenog single sign-on

LENOG LOS (OpenID Connect) is the primary identity provider. Existing staff
password login remains available only as a recovery entrance in the interface.
The Lenog home-page tile opens `/api/auth/lenog/login`, and Lenog redirects back to
`/api/auth/lenog/callback`. Set `SSO_ISSUER`, `SSO_CLIENT_ID` and `SSO_CLIENT_SECRET` in
Replit Secrets. The callback URL defaults to the current domain's `/api/auth/lenog/callback`
(set `SSO_REDIRECT_URI` to override); it must be registered in Lenog exactly.

- Accounts are linked by Lenog's permanent user id (`sso_identities`), or by a verified email the first time. An unverified email cannot claim an existing local account.
- Lenog access counts as approval: a new person gets an active **user** account, and a
  pending sign-up is approved. Rejected or deleted accounts stay blocked. Roles are never
  raised by Lenog; staff sign in with the role they already have.
- Lenog sessions end at most 24 hours after sign-in. Expired Portal access tokens
  require fresh SSO; browser API failures automatically start silent authorization
  and return to the requested view or confirmation page. No Ticketing password is
  requested. There is no refresh-token grant because the current LOS discovery
  advertises only authorization-code grants. Logout is local only.
- Name, verified email, department, and Portal user ID are synchronized on SSO
  sign-in. The stable identity is issuer + `sub`. Optional `user_id` and
  `department` claims come from the verified ID token or subject-checked UserInfo.
  Set `SSO_USER_ID_CLAIM` / `SSO_DEPARTMENT_CLAIM` if LOS uses other claim names.
  Missing optional profile fields retain existing values; email collisions never
  transfer ownership or elevated roles. Known departments prefill the submit form.
- Active API sessions revalidate UserInfo every five minutes. Changed profiles
  update locally; rejected/revoked Portal tokens end the Ticketing session.
  Provider outages return HTTP 503 without deleting users or sessions. Access
  tokens remain encrypted in the SQLite session store and never reach the frontend.
- Direct module access requests `prompt=none` to reuse an authenticated portal
  session, including the Portal tile's `/api/auth/lenog/login` entrance. Use
  `silent=0` only for an interactive retry. Interactive sign-in takes place at LOS when needed. Successful login
  returns to the requested Ticketing page. Return destinations cannot leave the app.
  Pending authorization attempts expire after ten minutes. Auth responses are not cached.

LOS must allow every registered portal user to authorize this OIDC client and show
the Ticketing tile to every such user. Register each development/production callback
URL exactly and pre-authorize this module if users must never see a consent screen.
Those settings live in the LOS project; this repository contains only Ticketing.
Automatic provisioning happens on first module access, so it needs no bulk import
or copy of the LOS password database. Revocation checks depend on LOS returning
401/403 for revoked tokens at UserInfo; immediate global logout requires a LOS
back-channel logout integration, which the current provider does not advertise.

### Required checks in the separate LENOG Portal Replit

The Portal backend and database are not in this repository. Ticketing changes alone
cannot change its Clerk account mapping, system-access grants, registered clients,
or callback allowlist. Its public frontend uses Clerk sign-in, `GET /api/me`, and
`GET /api/account/systems`; an Open link requires `hasAccess` and `launchUrl`.
It exposes system grants through `PUT /api/admin/systems/:id/access` and
authorization through `POST /api/oidc/authorize/approve`.

Verify or implement the following in the Portal project:

1. Set Ticketing's `launchUrl` to
   `https://<ticketing-host>/api/auth/lenog/login`. Ensure every authorized existing
   account has the Ticketing system grant, and automatically grant authorized future
   accounts when provisioned. Preserve deliberate revocations. A portal role alone
   must not be confused with a system-access grant.
2. Register each exact callback:
   `https://<ticketing-host>/api/auth/lenog/callback`, including the development
   callback if that environment is used. Match the same `clientId` and secret as
   Ticketing's `SSO_CLIENT_ID` and `SSO_CLIENT_SECRET`. Pin `SSO_REDIRECT_URI` in
   each Ticketing environment when it has a canonical public host. Never use the
   internal publishing-probe or loopback host as the production callback.
3. Make the authorize/approve handler recognize the existing Clerk session and
   its registered portal user. Accept authorization only for that user's granted
   system. Honor `prompt=none`: return a standards-compliant `login_required` or
   `consent_required` callback when necessary; preserve state and use the registered
   redirect URI. Pre-authorize Ticketing if consent must never be shown.
4. Issue a stable `sub`, a real email, and boolean `email_verified: true` after actual
   verification. Supply profile claims in the ID token or subject-matched UserInfo.
   Do not fabricate email verification to bypass linking protection. Optional
   `department` and `user_id` claims improve profile synchronization; their absence
   does not prevent sign-in. Portal `superadmin`/`sysadmin` roles do not automatically
   elevate Ticketing roles; new accounts are always `user`.
5. Ensure UserInfo rejects expired/revoked authorization with HTTP 401/403 and checks
   current system access. Confirm bearer tokens belong to the same subject as the
   verified ID token. Return a valid `expires_in` with token responses.
6. Test in a real browser: signed-in ordinary portal user → Ticketing tile → automatic
   first provisioning → submit → My requests → personnel acknowledge/start/complete
   → owner close → confirmation link. Repeat for an existing admin and after token
   expiry. An embedded cross-site preview may restrict Clerk cookies; test the
   published top-level URLs as well.

Local rejected/deleted accounts remain blocked even with a valid portal login.
Their emails and history remain reserved. Investigate such accounts individually;
this implementation does not mass-reactivate them or overwrite historical owners.
Legacy emails differing only by capitalization are refused as ambiguous rather than
silently choosing an account. Existing IDs, password hashes, roles, and tickets are retained.

`npm test` runs against temporary databases and a local mock OIDC provider; it does
not authenticate against production Clerk or mutate the workspace database. This
covers secure linking, role preservation, silent/interactive fallback, expiry and
revocation, ticket ownership, staff lifecycle actions, comments, and existing regressions.

### Ticket comments

Every authenticated role can create tickets/inquiries, track their own requests,
view lifecycle updates, and exchange comments. Open **Comments** on a ticket to
read or post messages. Requesters only access their own tickets; Management and
admins can respond across tickets they are permitted to view. Comments are plain
text, up to 5,000 characters, with author and time, and are also recorded in the
activity history. Open threads refresh without clearing a typed draft. Adding a
comment does not change ticket status. Existing attachment and lifecycle permissions
remain intact.

## Tech

- **Backend:** Node.js + Express
- **Database:** SQLite (via `better-sqlite3`) — file at `data/ticketing.db`
- **Auth:** session cookies (`express-session`) with a SQLite-backed session store; passwords hashed with `bcryptjs`
- **Frontend:** vanilla HTML/CSS/JS in `public/`

## Running

```bash
npm install
npm run seed     # creates demo accounts (first run only)
npm start        # http://localhost:5000
```

Set `PORT` and `SESSION_SECRET` via environment variables in production.

### Replit publishing

The deployment runs `node server.js` on `0.0.0.0`, using the deployment's
`PORT` or port 5000. Start App uses port 5000 for Preview. Neither command
runs the demo seed or replaces existing data.

Replit probes `/` during publishing. It must return HTTP 200 without an HTTP
redirect to LENOG: an internal health-check callback URL is not a registered
SSO callback and LENOG rejects it with HTTP 400. The landing page starts SSO
in the browser instead, preserving automatic Portal sign-in. `/healthz` also
returns HTTP 200 without starting SSO or creating a session.

### Demo accounts (from `npm run seed`)

| Role      | Email                   | Password      |
|-----------|-------------------------|---------------|
| admin     | admin@example.com       | admin123      |
| personnel | personnel@example.com   | personnel123  |
| user      | user@example.com        | user123       |

> Change these before any real deployment.

## Project layout

```
server.js              Express app, session + route wiring
src/
  db.js                SQLite connection + schema
  sessionStore.js      SQLite-backed express-session store
  workflow.js          Ticket state machine + permission rules
  middleware.js        requireAuth / requireRole guards
  routes/
    auth.js            register / login / logout / me
    tickets.js         CRUD + lifecycle transitions
    users.js           admin user/role management
    dashboard.js       dashboard stats + form options
  seed.js              demo accounts
public/                frontend (index.html, submitted.html confirmation page, css, js)
```

## API summary

| Method | Path                         | Notes                               |
|--------|------------------------------|-------------------------------------|
| POST   | /api/auth/register           | HTTP 410; identities come from LENOG Portal LOS |
| POST   | /api/auth/login              | `{ email, password, portal: 'user' \| 'admin' }` |
| POST   | /api/auth/logout             |                                     |
| GET    | /api/auth/me                 | current session user                |
| GET    | /api/tickets                 | scoped by role; filters `status`, `category`, `q`, `from`, `to` |
| GET    | /api/tickets/export.csv      | same filters; CSV download          |
| GET    | /api/tickets/:id             |                                     |
| GET    | /api/tickets/:id/history     | activity log for one ticket         |
| GET    | /api/tickets/:id/comments    | private requester/staff discussion |
| POST   | /api/tickets/:id/comments    | `{ body }`; 1–5000 characters; follows ticket visibility |
| GET    | /api/tickets/:id/attachment  | authenticated image access, scoped to ticket visibility |
| POST   | /api/tickets                 | JSON or multipart fields `title`, `description`, `department`, `category`, `priority`; optional `attachment` for User accounts only |
| POST   | /api/tickets/:id/:action     | action ∈ acknowledge/start/complete/close/reopen; optional `{ note }` |
| GET    | /api/dashboard               | aggregated stats + completed jobs log |
| GET    | /api/dashboard/options       | categories / priorities / statuses  |
| GET    | /api/users                   | admin only; includes `status`       |
| PATCH  | /api/users/:id/status        | admin only; `{ status: 'active' \| 'rejected' }` |
| PATCH  | /api/users/:id/role          | admin only; `{ role }`              |
| DELETE | /api/users/:id               | admin only; removes account access, retains ticket history |
