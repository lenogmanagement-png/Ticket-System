# LENOG Ticketing System

Node.js 20 / Express 4 with a vanilla HTML/CSS/JavaScript frontend. Production uses a persistent PostgreSQL database for accounts, tickets, history, comments, images, identity links and sessions. SQLite is retained for historical recovery and isolated fixtures.

## Current rollout status

The repository contains a prepared preservation release, `durable-ticket-retention-v1`. It has not been deployed to production. Start App runs the isolated Development Preview using `scripts/start-development.js` and `data/development/ticketing.db`; publishing uses PostgreSQL. The restored workspace dataset is not a verified production backup. Published JavaScript fingerprints match earlier published commits, including `4e3d8e2`; this does not establish the deployed backend commit or database identity.

The actual published database, deployed backend version, real external backup destination/schedule and real Portal browser login must be verified through the hosting/provider accounts. Workspace records are not proof of production recovery. See [PERSISTENCE_RUNBOOK.txt](PERSISTENCE_RUNBOOK.txt).

## Ticket retention

Historical tickets remain in the live queue under their original owners and statuses. Tickets do not expire or disappear on completion or closure. Closing a ticket retains its database row, history, comments, image and dashboard entry. An administrator can explicitly remove a ticket after confirming and giving a reason. Removal records an `admin_delete` event and hides the ticket from the active dashboard; all original database rows remain intact. Administrators can use “Include removed tickets” or a direct ticket URL to inspect retained records and history. Other roles cannot remove tickets or access removed records. The managed runtime rejects destructive SQL against retained records. Custom databases additionally use database triggers and a restricted web role. Database administrators still require appropriate operational controls and backups.

Submitting a ticket commits the ticket, initial event, optional image and submission receipt in one transaction. The frontend sends an `Idempotency-Key` and retains it for an unchanged retry, so a lost response does not create a second ticket. The same key with different details returns 409. Other API clients should also supply a unique key for each submission.

Process restarts and replacement application filesystems use the same persistent database. Startup never creates production tables, imports data, seeds accounts or clears tickets. It validates the required schema and requires permanent logged PostgreSQL tables without falling back to a local database. Unlogged tables fail startup because they can lose records after a database crash. Custom databases also require the matching launch marker; Replit-managed databases do not.

## Roles and workflow

Adam Fabian Evaritus's preserved account (ID 13, created `2026-10-06 06:27:43`)
is a permanent active Admin by user instruction. His exact verified LOS issuer
and subject are pinned in `src/protectedAdmin.js`: successful LOS sign-in restores
his active Admin access even when production uses another local account ID or has
no active administrators. Display names, email alone and Portal role claims do
not grant this exception. Account-management APIs reject
demotion, rejection and removal, even by another Admin; the interface labels the
account Permanent Admin and disables role/removal controls. Protection follows
the preserved account identity through Portal name/email changes and restarts.
Open pages recheck their signed-in role every 20 seconds and when returning to the
tab, so an existing User interface updates after an account promotion.
`schema/protected-admin.sql` installs additional PostgreSQL update/delete/truncate
guards explicitly, after verifying that identity; it is not a startup migration.
Keep this policy during future maintenance and preserve its triggers in database
backups/restores. Workspace protection does not establish production deployment.

| Capability | User | Management (`personnel`) | Admin |
|---|---|---|---|
| Submit a ticket | Yes, optional image | Yes | Yes |
| View dashboard, tickets, history, comments and CSV | Own tickets | All tickets | All tickets |
| Acknowledge, start, complete, reopen | No | Yes | Yes |
| Close | Own Done ticket | Done tickets | Any non-closed ticket |
| Manage account access and roles | No | No | Yes |
| Permanently delete tickets | No | No | No |
| Remove from active dashboard, retaining records | No | No | Confirmed action with reason |

New → Acknowledged → In Progress → Done → Closed. Acknowledgment assigns an unassigned ticket to the acting staff member. Completion records the handler, date and resolution note. Reopening clears current completion fields and retains previous history. User removal soft-deletes access while preserving ownership references. Last-admin safeguards remain enforced.

## Authentication and Portal integration

### Development Admin password login

`adam@lenog.com.my` is the existing active Development Admin (`admin` in the database) in the isolated Preview database. Its password is reusable, not a one-time login credential. Open the **Development Preview** at `/?login=admin` and enter that email and your existing password under **Existing staff recovery login**. Bookmark that Preview URL; `&view=users`, `&view=tickets`, or another permitted view can preserve your destination. This login does not depend on LOS availability or registration. LOS sign-in remains available through its existing button.

Start App / `npm run dev` preserves `data/development/ticketing.db` and `.session-secret` in that directory. It never invokes account provisioning, password setup/reset, or seed commands. Passwords use bcrypt (cost 12 for this account). Password sessions and their HttpOnly cookies persist for up to 30 days, including across server restarts with the same database/key. Logout only destroys the session. After expiry, Continue sign-in opens a password login window for Preview password sessions; signing in with the same credentials resumes the original page and its unsaved work. A full reload of the bookmarked Admin URL keeps the selected view but does not preserve unsaved form inputs.

Use Start App to manage Preview rather than running a second `npm run dev` or
`npm run dev:capa` alongside it. The managed workflow uses `--managed`: if a
duplicate development launcher from this exact workspace occupies the port, it
gracefully replaces that process. It verifies both the listening socket and
launcher path, never stops another application or workspace, and never force-kills
a process. Manual launches refuse an occupied port with an actionable message.
Start App selects standalone native CAPA with `--capa-native --capa-postgres`.
CAPA uses the Replit Editor's app-scoped managed Development `DATABASE_URL`
through a separate pool; Ticketing, accounts, sessions and attachments continue
using the existing SQLite database. The launcher rejects a conflicting manual URL
and deployment runtimes. The prepared additive PostgreSQL schema was explicitly
installed after a verified Development backup; startup only validates tables.
`npm run dev:capa:native` remains the manual SQLite-native mode. The existing
simulator remains available separately through `npm run dev:capa`; simulator
fixtures are never imported into native tables. Native CAPA rejects production.
Existing identities are mapped by SSO issuer/subject, or an unambiguous existing
email for accounts without SSO links. Unmapped/ambiguous accounts fail closed;
roles and eligible responsible personnel come from current SQLite accounts.
No accounts or credentials are copied or created in PostgreSQL.
CAPA PostgreSQL uses its own pool and explicit `CAPA_DATABASE_URL` (the existing
`TICKETING_DEV_CAPA_DATABASE_URL` alias is also supported). It never falls back to
Ticketing connection settings, including when Ticketing itself uses PostgreSQL.
Conflicting CAPA URLs are rejected. Production CAPA remains disconnected before
processing DEV flags or URLs; its eventual activation requires separate approval.
`node scripts/install-development-capa-postgres.js` prints a no-connection plan.
Execution additionally requires DEV runtime flags, `--execute --scope development`,
`--target-id <fingerprint> --isolation-confirmed`, and a verified
`--backup-file <path> --backup-sha256 <checksum>`. A fingerprint alone does not
establish DEV isolation. Never run this installer against an uncertain target.
See [CAPA_POSTGRES_DEV_REPORT.txt](CAPA_POSTGRES_DEV_REPORT.txt) for the completed
binding check, native database verification and remaining production activation work.

If you forget the password, run this from your **authenticated Replit Shell** in the project root:

```sh
node scripts/development-account.js --reset-password
```

Enter and confirm a unique password of at least 8 characters and at most 72 UTF-8 bytes. This minimum applies only to the Development Preview account tools. Input is hidden; do not pass passwords as command arguments, environment variables, or chat messages. The tool changes only the password hash of the existing active Development Admin and revokes that account's sessions. It preserves its ID, role, status and records; it cannot recreate or reactivate an account. It refuses production runtimes and only opens the fixed, existing isolated development database, ignoring production connection settings. No public password-reset endpoint is added. Sign in again using the same email and your new password.

`--set-password` remains strictly one-time initial setup. An unused setup marker matching the account's current hash means setup has not been consumed in that database copy; use setup to establish your password, or the owner reset command to recover it. Neither command runs automatically. Do not rerun account creation to recover access.

Keep the entire ignored `data/development/` directory across code updates and workspace moves. Restart persistence is not protection against deleting this directory or replacing the workspace filesystem. Back up the development database using SQLite's backup facilities and retain the session key securely if existing sessions must survive a restore. Do not copy development data or its key into production; do not commit these files. Production retains its separate PostgreSQL connection, credentials, session secret and LOS OIDC configuration.

### LOS authentication

LENOG OIDC is the primary entrance. Authorization code exchange uses PKCE, state, nonce and ID-token validation. First-time matching to an existing account requires a verified email; subsequent identity is issuer + subject. New Portal users become ordinary Users; Portal roles do not elevate local roles. Adam's pinned LOS identity is the explicit permanent-Admin recovery exception. Other rejected/deleted accounts remain blocked.

Portal access tokens are encrypted in server-side sessions. UserInfo revalidation occurs approximately every five minutes during API use. Portal sessions expire with the access token or after 24 hours, followed by fresh SSO. Transient Portal outages deny the affected request with 503. Local logout does not log out the Portal.

Password recovery is restricted to active Admin and Management accounts regardless of the caller's `portal` field. Shared database throttle buckets limit attempts per IP and per IP/account for 15 minutes, including across server restarts/instances. Recovery sessions last up to 30 days.

Browser POST/PATCH/PUT/DELETE requests reject cross-site Fetch Metadata and mismatched Origin headers. Server clients without browser headers remain supported. APIs enforce roles and ownership independently of the interface.

Account changes recheck active Admin authorization after acquiring the database lock, so a queued request cannot use access that was revoked while waiting. Logout reports a storage failure rather than claiming the session was revoked. Pending OIDC login state expires after ten minutes; completed Portal sessions retain their one-day cap. OIDC failure logs contain error codes/names rather than complete provider responses.

The Content Security Policy blocks inline scripts and event handlers. Automatic Portal navigation uses an external script, and confirmation printing uses an event listener. Ticket, account and job-record views ignore responses from previous sign-in/role objects. Confirmation pages report network outages and retry through their existing polling loop.

Portal settings must register these exact values:

- Launch URL: `https://lenogticketingsys.replit.app/api/auth/lenog/login`
- Callback: `https://lenogticketingsys.replit.app/api/auth/lenog/callback`
- Ticketing issuer: the registered published LENOG OIDC issuer.
- Client ID/secret: the same registered client in Ticketing and LOS.

The separate Portal must provide system grants and stable subject/profile claims, reuse its Clerk session, honor silent authorization and reject revoked access at UserInfo. These settings are not controlled by this repository.

## Configuration

| Variable | Purpose |
|---|---|
| `DATABASE_BACKEND=postgres` | Both Preview and published start commands select PostgreSQL |
| `DATABASE_URL` | Replit-supplied database connection for the current environment, including managed production |
| `LENOG_DATABASE_URL` | Optional explicit custom database target; enables the custom launch/role/TLS safeguards |
| `LENOG_LAUNCH_ID` | Required only with a custom production target; not needed for Replit-managed publishing |
| `NODE_ENV=production` | Enables production launch, callback and credential checks |
| `SESSION_SECRET` | Strong persistent session-signing/token-encryption secret |
| `SSO_ISSUER`, `SSO_CLIENT_ID`, `SSO_CLIENT_SECRET` | LENOG OIDC configuration |
| `SSO_REDIRECT_URI` | Exact canonical callback; defaults to the published callback in production |
| `LENOG_HOME_URL` | Optional Portal Home destination; otherwise issuer `/app` |
| `SSO_USER_ID_CLAIM`, `SSO_DEPARTMENT_CLAIM` | Optional profile claim overrides |
| `PORT` | Hosting-provided port, default 5000 |

Replit-managed connections retain the platform-supplied connection/TLS configuration. Custom remote production PostgreSQL requires `sslmode=verify-full`, a trusted provider certificate and a restricted non-owner web role. Use owner credentials only for explicit custom maintenance. [schema/runtime-grants.sql](schema/runtime-grants.sql) gives example custom app/backup grants.

`DATABASE_PATH` and `SQLITE_STORAGE_MODE` are legacy SQLite settings, not PostgreSQL durability controls. Changing a Replit deployment type or setting a mode string does not establish persistent SQLite storage.

## Startup and diagnostics

### Replit-managed publishing (default)

1. Enable/use the managed production database in Publishing. Replit supplies its
   production `DATABASE_URL`; no custom connection or launch ID is needed.
2. Apply schema changes to development with `npm run db:push`. Publishing
   synchronizes the production schema. Never run schema changes at app startup
   or in the production build command.
3. Keep production `SESSION_SECRET` and the existing SSO settings stable.
4. Publish and verify `/`, `/healthz` and Portal sign-in. `npm run check:launch`
   checks the connected environment; running it in Preview does not certify live
   production records.

Publishing schema is not approval to overwrite production data. Do not choose
the Publishing overwrite/copy-data option unless the source dataset has been
verified and approved. The restored development dataset remains workspace-only;
this release does not transfer it into production or replace live records.

The custom database launch/backup/restore procedures below are optional. They
are not prerequisites for the default managed publishing path.

- `npm start`: PostgreSQL; development uses the development target.
- `.replit` Preview: PostgreSQL on port 5000.
- Publishing: `env NODE_ENV=production DATABASE_BACKEND=postgres node server.js`.
- `/`: quick HTTP 200 sign-in shell without external OIDC discovery.
- `/livez`: process liveness.
- `/healthz`: database health, 503 during an outage.
- `/versionz`: release name and source SHA-256, with no secrets/database address.
- `npm run check:storage`: inspect the configured database schema/storage.
- `npm run check:launch`: production marker, safeguards, restricted role and recent verified backup.
- `npm run check:deployment -- https://lenogticketingsys.replit.app`: unauthenticated transport/SSO-start checks; may create a pending SSO session and does not prove real-user login.

SIGTERM/SIGINT drain HTTP requests before closing connections. No destructive maintenance runs at startup.

## Preservation tools

`npm run db:init:preserved` prints an offline target fingerprint. Execution requires a matching target, source checksum and source scope. It copies users, tickets, events, comments, attachments, identity links, existing submission receipts and allocated IDs into a NEW EMPTY PostgreSQL database, validates exact rows, and commits atomically. Sessions are not transferred. The older `db:init:fresh` alias invokes the same preserving tool; accounts-only initialization has been removed.

`npm run db:upgrade:preserved` prepares an additive upgrade of an existing compatible PostgreSQL database. Execution requires a verified pre-upgrade backup/checksum and matching target fingerprint. It locks application tables, installs operational schema and safeguards, verifies exact before/after row hashes and rolls back on incompatibility or unexpected changes. It never resets tables or changes business rows. Partial/conflicting safeguard installations require review.

Never treat a workspace snapshot as a verified production snapshot. Reconcile actual production data before choosing an import source. The SQLite insert-only recovery script and PostgreSQL comparison tool remain available for separately reviewed recovery work. Development schema/import/seed commands must never target production.

## Backups and restore drills

Run `ops/backup-job.sh` hourly on an independent scheduler with Node dependencies and PostgreSQL 16+ client tools compatible with the server. It must survive web Autoscale sleeping and republishing. Use a separate backup role with read access and permission to record `backup_runs`.

Worker variables: `LENOG_DATABASE_URL`, `LENOG_LAUNCH_ID`, `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, optional `BACKUP_S3_ENDPOINT`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, and `BACKUP_ENCRYPTION_KEY` (64 hex characters). `BACKUP_INTERVAL_MINUTES` applies only to the separate continuous worker.

The worker exports a consistent PostgreSQL snapshot, records table counts from that snapshot, creates a custom archive, validates its table of contents, encrypts with AES-256-GCM, uploads a unique object and verifies downloaded SHA-256. Only verified successes enter `backup_runs`. It never deletes old archives. Configure provider-side versioning/retention, and keep the recovery key independently available.

Run `ops/backup-monitor.sh` from a separate monitor every 15 minutes. A missing/older-than-two-hour backup exits nonzero; configure the scheduler's failure alert destination. Hourly backups have an approximately one-hour recovery point objective while healthy, not a zero-loss guarantee. Provider point-in-time recovery can reduce that interval.

`npm run backup:restore-drill` prints a drill fingerprint without connecting. Execution requires `RESTORE_DATABASE_URL`, matching `RESTORE_TARGET_ID`, `BACKUP_OBJECT_KEY` and worker storage/key settings, plus `--execute`. It refuses the source/workspace target and nonempty databases, verifies/downloads/decrypts the archive, restores atomically into the separate drill database and checks every table count against the saved snapshot. The copied launch marker intentionally does not match the drill target; never publish a drill as production.

## API and validation

`/api/auth`: register returns 410; login is staff recovery; logout and me manage local sessions.
`/api/auth/lenog`: login, callback and Portal Home.
`/api/tickets`: submit/list, CSV export, detail, history, comments, image and lifecycle actions. `DELETE /api/tickets/:id` requires an Admin, JSON `{ "confirm": true, "reason": "Duplicate inquiry" }`, and a currently active ticket. Unconfirmed deletion returns 409. Confirmed removal retains all rows and records the actor/reason/time in history. Subsequent comments and lifecycle updates are rejected. Admin list/CSV requests can include `include_removed=1`; other roles receive 403 for that option. Admin detail/history/comment/image reads remain available after removal. A retry of a removed ticket's submission key cannot recreate it.
`/api/users`: admin list, status/role changes and removal of account access.
`/api/dashboard`: scoped totals, charts, workload and request register; `/options` supplies classification options.

Ticket list pagination: `page`, `limit` (default 50, maximum 100), with descending numerical ticket-number ordering and total/page metadata. The Tickets page collects all matching pages for All statuses; individual statuses remain paginated. Dashboard register: `register_page`, `register_filter=all|open|completed`, `register_q`, and `limit`. Pages beyond the filtered result set are clamped to its last page; an empty result returns page 1. The browser follows the returned page and ignores outdated concurrent filter responses. Totals/charts cover all scoped active records, not just the current page. CSV exports all matching tickets without pagination.

Titles: 1–200 characters. Descriptions: 1–20000. Comments/resolution notes: maximum 5000. IDs, dates, query values and body types are validated. One optional JPEG/PNG up to 5 MB is available to User submissions; extension, MIME type and signatures are checked. Files are private database records; this does not constitute full image decoding or antivirus scanning.

## Validation

`npm test` strips inherited database, identity, session, backup and restore configuration before launching tests. Integration fixtures supply temporary databases and mock OIDC providers. Coverage includes ownership, staff recovery restrictions/throttling, validation, origin checks, pagination, concurrent retry deduplication, failed-write rollback, historical records, retention, application restarts, abrupt PostgreSQL crash recovery, replacement filesystems, encrypted backups and separate-database restoration.

`npm run test:browser` uses Playwright with an already installed Chromium executable (`TEST_CHROMIUM_PATH`, or `chromium` on PATH). It drives mock LOS sign-in, image submission, printing, comments, status updates, dashboards, simulated 25-hour session expiry and reauthentication, restart persistence, and Admin removal through the shipped interface. It does not download a browser. Install dev dependencies for this test.

`npm run test:release` requires both Chromium and PostgreSQL tools; it fails if either is unavailable instead of accepting skipped coverage. Ordinary `npm test` may skip those tests when tools are absent. Run the release check before publishing. The 24-hour boundary tests use fixture timestamps and session age; they do not claim to have waited a literal day. See [SYSTEM_AUDIT_20261013.txt](SYSTEM_AUDIT_20261013.txt) for the current results and remaining live verification.

Real Replit publishing, real external storage/scheduling and normal-user Portal login require separate live verification. Local passing tests do not establish that the published application uses this release.

## Project structure

`server.js`: HTTP/session/security wiring.
`src/runtimeDb.js`, `src/db.js`: production PostgreSQL and isolated/legacy SQLite.
`src/routes/`: authentication, SSO, tickets, account management and dashboard.
`src/workflow.js`: lifecycle and role rules.
`src/requestValidation.js`, `src/requestSecurity.js`: request controls.
`src/sessionStore.js`, `src/portalToken.js`: database sessions/encrypted Portal tokens.
`schema/`: base schema, retention/audit safeguards and role grants.
`scripts/`, `ops/`: offline preservation, backup, restore and monitoring.
`public/`: responsive frontend, confirmation page, polling and tab updates.
`test/`: isolated verification; `backups/`: preserved local artifacts excluded from publication.
`ticketing-migration-export/`: historical reference, excluded from publishing.

Session continuity: active Ticketing pages retain their work when authorization
expires and offer sign-in in a separate window. Protected API access remains
blocked until LOS reauthentication succeeds; no refresh-token grant is assumed.
See [SESSION_CONTINUITY_REPORT.md](SESSION_CONTINUITY_REPORT.md) for investigation,
security boundaries, verification and the separate Portal acceptance requirements.
Run the extended isolated browser check with
`TICKETING_SOAK_SECONDS=900 node scripts/run-isolated-tests.js test/session-continuity-browser.test.js`.

Development Preview uses **Start App** or `npm run dev`, with a separate registered
LOS development client supplied through `DEV_SSO_ISSUER`, `DEV_SSO_CLIENT_ID` and
`DEV_SSO_CLIENT_SECRET`. It uses an isolated database and session key under
`data/development/`. Missing credentials show registration instructions and do not
grant ticket access. See [DEVELOPMENT_PREVIEW_REPORT.md](DEVELOPMENT_PREVIEW_REPORT.md)
for exact registration URLs, isolation, restart verification and test results.
The production publishing command and existing production Secrets remain unchanged.

## System categories and focal routing (prepared development release)

For the verified production Isaac account ID 10, use
`TICKET58_PRODUCTION_ACTIVATION_RUNBOOK.txt`. The prepared
`schema/tms-system-category-routing.sql` bundles the existing base and focal-scope
migrations into one guarded transaction. Do not also execute the source migrations
separately. `ops/tms-ticket58-grants-preview.sql` is read-only and generates native
SQL Console-compatible grants after the actual database roles are verified.
Production execution remains blocked until identity, schema, privileges and
backup/restore evidence are reviewed and explicit authorization is provided.

Tickets now require a **System Category**, independently of the existing issue
category. Except for the Project Hub identity rule below, the backend routes to an
active configured primary focal, then an active backup, otherwise the administrator queue. General IT initially uses OEBT Admin;
other unconfigured systems use Admin Triage. Historical tickets retain their
original fields and assignments without an inferred system category.

Administrators use **Ticketing Management → System Categories** to maintain
categories, directory mappings and configuration history. **All Tickets** includes
system/administrator-queue filters and explicit reassignment with a reason.
**Assigned to Me** gives focal persons scoped ticket handling without a role
promotion. **Notifications** provides the in-app inbox and assignment/status
preferences. Existing Management permissions and workflows remain supported.

Existing SQLite Preview upgrades are explicit:
`node scripts/install-system-categories-development.js --execute` backs up and
verifies only `data/development/ticketing.db` before the additive migration.
Production PostgreSQL migration is prepared in
`schema/system-categories-postgres.sql`; it has **not** been applied to production.
After explicit approval, apply it before enabling category routing and new
submissions; custom restricted roles also need the new `schema/runtime-grants.sql`
grants. An older core schema can now boot for existing ticket workflows while
routing-dependent endpoints report setup required. Restart after installing the
migration. Startup does not migrate existing databases.
Never copy Preview data over production. New API submissions must include
`system_category_id` from `/api/system-categories`; caller-supplied assignment
fields are rejected. See `TMS_SYSTEM_CATEGORY_ROUTING_DEV_REPORT.txt` for test
results, file changes, configuration needs and the deployment review.


Deployment health: `/` and `/index.html` serve a public document before sessions
or Portal checks; the HTTP listener opens before database/CAPA initialization.
`/healthz` returns 503 until core schema/security validation completes, then checks
database availability. An unapplied routing migration is reported separately as
`system_category_routing: setup_required`; it does not stop access to existing
tickets. See `TMS_DEPLOYMENT_HEALTH_FIX_REPORT.txt` for verification and limits.

## Ticketing System Focal scope (development implementation)

System Categories remains the single system-to-focal mapping. New Project Hub
requests route to the saved primary, configured by the existing active account
with exact email `isaac@lenog.com.my`; no account is created. The saved primary ID
must match the unique active, undeleted account with that email. A missing,
inactive, ambiguous or mismatched account/mapping sends new Project Hub tickets
to Admin Triage, even if another backup or fallback queue is configured. The
preview, submission confirmation and assignment audit explain the issue; retry
receipts retain the same warning. Other systems retain their backup behavior.
This routing guard does not change existing category rows or historical tickets.
Ticketing System
Focals see all tickets in their mapped systems in **Assigned to Me**, including
historical tickets assigned to another handler. Isaac is restricted to Project
Hub in ticket views, APIs, searches, CSV, notifications, dashboards and PDFs.
Historical ticket assignments are preserved. Unclassified historical records
remain visible to existing authorized oversight, without inferred classification.

The additive `users.ticketing_scope` field separates Ticketing permission from
shared account roles. Initial setup retains existing non-Isaac Admin oversight as
OEBT Super Admin, explicitly marks Isaac as System Focal, and scopes ordinary
mapped focals. Assigning a new focal persists its scope; removing the mapping or
promoting its shared role does not grant Super Admin. Existing explicit Super
Admins retain oversight when also configured as a focal. Account roles for CAPA,
UAUC and shared administration stay unchanged. Existing unscoped Management
behavior is retained. There is no new category-management module or role approval
workflow. Common editing shows Category and Primary Focal; additional settings
remain available in the existing editor.

Production still requires explicit review/approval: apply the reviewed base
`schema/system-categories-postgres.sql` if missing, then
`schema/tms-system-focal-scope.sql`, then applicable targeted grants from
`schema/system-categories-runtime-grants.sql`. The scope migration fails if the
existing active Isaac account is absent/ambiguous or no authorized OEBT Super
Admin remains. It never changes shared account roles or historical ticket rows.
Startup does not migrate existing databases; the pending setup warning continues
until the required schema is installed and the application is revalidated.
Do not deploy mixed scope-aware/older builds or roll back to a build that ignores
ticket scope. See `TMS_SYSTEM_FOCAL_SCOPE_DEV_REPORT.txt` for tests, current SQL
checksums, development configuration limits and production risks.

For read-only production verification, run `ops/tms-system-category-preflight.sql`
against the operator-verified Production database. If all required objects exist,
run `ops/tms-project-hub-readiness.sql` to inspect the exact account, mapping,
assignment references, oversight scopes and Ticket #58 without changing them.
Verify the database against Publishing's runtime connection and a known live
record first; Editor `DATABASE_URL` is not production evidence. Replit's supported
UI path is Tools → Replit Cloud → Database → database menu → Production, then
My Data → SQL console. Leave Enable Editing off. Compare Production Settings →
Connection string privately with Publishing → Adjust settings → Production app
secrets; this app prefers `LENOG_DATABASE_URL` when present, otherwise `DATABASE_URL`.
Do not share connection values. The native Replit Agent may also inspect its
production read replica, which can lag; this workspace session has no verified
production connector. Review existing `DATABASE_TARGET` runtime logs under
Tools → Replit Cloud → Monitoring → Logs without restarting the app.
Return only sanitized target-match confirmation, preflight results, Isaac's
account ID/status/scope, saved primary ID and authorized oversight findings.
No migration, permission change, data copy, restart or publish is authorized by
these inspection instructions.
Sources: [Replit database environments](https://docs.replit.com/features/data-and-storage/development-and-production),
[SQL console](https://docs.replit.com/features/data-and-storage/work-with-your-data),
[Monitoring](https://docs.replit.com/features/publishing/monitoring-a-deployment).

## Multi-system focal assignment (development update, 18 November 2026)

Use **User Management → Manage Users → active account → Ticketing systems**.
Choose Primary or Backup for one or several systems and **Save systems**. This
edits the same mappings used by **System Categories**; no extra role, queue,
configuration table or migration is introduced. Occupied slots must first be
reviewed in System Categories. Saves reject stale assignment forms and roll back
all changes on a conflict. Shared account roles and historical ticket assignments
remain unchanged. Existing explicit Ticketing Super Admins retain oversight;
removing all mappings from a scoped focal leaves them scoped with no system access.
Isaac's pre-existing Project Hub-only authorization remains enforced.

Focals use **My System Tickets**, or **Project Hub Tickets** for sole Project Hub
scope, with the existing status/search/system filters. The redundant Assigned to
Me sidebar entry is consolidated for focals; its bookmarks open the same system
list. Employees and existing global staff retain their existing menus. System
Categories remains available to authorized Ticketing Admins, and Notifications,
CAPA and UAUC navigation remains available according to existing permissions.
Within their scope, focals acknowledge, start, resolve, reopen, comment and close
(including early closure, as for Ticketing Admins). There is no separate ticket
approval transition in the current workflow; account approval remains Admin-only.

These development changes do not clear production readiness gates. Verify the
actual runtime database identity, complete compatible category/scope schema,
effective runtime grants, existing Isaac identity and authorized oversight,
current production backup/isolated restore, and maintenance/lock budget using the
existing read-only preflight/runbook. Live submission is not proven by local
fixtures or by a responding /livez. No production migration or publish is automatic.

For visual verification without changing existing Preview accounts, use the
separate synthetic demo: `node scripts/start-focal-demo.js`, then open the
forwarded Preview for port **5099**, path **/demo**. It uses a temporary SQLite
fixture, separate demo cookies and no Portal/database credentials. See
[TMS_FOCAL_INTERFACE_VERIFICATION.txt](TMS_FOCAL_INTERFACE_VERIFICATION.txt) for
assign/update/revoke steps and the verified stale-development-server finding.
The demo script is excluded from publishing and refuses production runtimes.

The normal **Start App** workflow is currently configured with `--focal-demo` for
this review. Open the normal Preview at **/demo** (port 5000) to test Project Hub
and HR on one synthetic focal. Existing Preview records remain disconnected and
unchanged. See [TMS_FOCAL_DEVELOPMENT_LAUNCH_REPORT.txt](TMS_FOCAL_DEVELOPMENT_LAUNCH_REPORT.txt)
for verification and the previous `--capa-v2` Development command. Production's
deployment command is unchanged.
