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
| close         | ticket owner, admin      | Done → Closed (admin may close from any state) |
| reopen        | personnel, admin         | Done/Closed → In Progress       |

## Roles

- **user** — submits tickets, sees and closes only their own.
- **personnel** — sees all tickets, acknowledges/starts/completes them.
- **admin** — everything personnel can do, plus closing any ticket and managing user roles.

New sign-ups are always created as **user**. An admin promotes accounts to
personnel/admin from the "Manage users" panel.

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
  seed.js              demo accounts
public/                frontend (index.html, css, js)
```

## API summary

| Method | Path                         | Notes                               |
|--------|------------------------------|-------------------------------------|
| POST   | /api/auth/register           | creates a `user` account            |
| POST   | /api/auth/login              |                                     |
| POST   | /api/auth/logout             |                                     |
| GET    | /api/auth/me                 | current session user                |
| GET    | /api/tickets?status=         | scoped by role; optional status filter |
| GET    | /api/tickets/:id             |                                     |
| POST   | /api/tickets                 | `{ title, description }`             |
| POST   | /api/tickets/:id/:action     | action ∈ acknowledge/start/complete/close/reopen |
| GET    | /api/users                   | admin only                          |
| PATCH  | /api/users/:id/role          | admin only; `{ role }`              |
