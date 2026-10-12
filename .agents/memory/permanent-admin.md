# Permanent Admin: Adam Fabian Evaritus

The user explicitly instructed on 2026-10-12 that Adam Fabian Evaritus must remain
an Admin permanently and must never be demoted to an ordinary user. Preserve this
policy in future work unless the user explicitly changes that instruction.

The verified workspace account is ID 13, created_at `2026-10-06 06:27:43`.
Use that preserved identity, not a name match, to avoid granting protection to
an unrelated person. Name/email profile updates must not remove protection.

The earlier local-ID-only change did not resolve the user's published Admin access.
The exact LOS identity linked to this account was verified in `sso_identities`:
issuer `https://lenog-operating-system.replit.app/api`, subject
`user_3K58Dr8rEHV7aIose6d56SAXPew`; the linked account email was `adam@lenog.com.my`.
`src/protectedAdmin.js` now also pins that issuer/subject. Verified OIDC login and
UserInfo synchronization restore Admin/active access to that identity across
different database IDs, including a database with no admins. Account-management
routes protect both the preserved local account and this linked Portal identity.
Other users, matching names/emails alone, or provider role claims cannot bootstrap
Admin access. The frontend rechecks the session role to update stale navigation.

`src/protectedAdmin.js` defines the identity; account-management routes and UI
block demotion, deactivation and account removal. `schema/protected-admin.sql`
provides explicit PostgreSQL guards. Preserve these controls and historical IDs
during maintenance/migration. Never silently replace this account or seed a new
ordinary-user account for Adam. Verify role/access and protection after changes.

Database guards were installed and verified in the accessible PostgreSQL database
on 2026-10-12. Demotion, rejection, soft deletion, identity replacement and direct
deletion were rejected; all existing user records remained unchanged. SQLite
import/initialization validation rejects a matching historical account with
downgraded access. Startup allows an already-linked pinned owner to reach SSO
recovery without granting privileges or changing database records at startup.
All 40 tests passed after the recovery update, including zero-admin OIDC bootstrap,
ticket acknowledgment/start/completion, restored owner access, demotion blocking,
same-name impersonation denial, role refresh, and restart/profile-change tests.

The published `/versionz` was reachable and matched the earlier committed code,
but not the prepared recovery update. Replit was available as an uninstalled
plugin, not a connected hosting capability. The live database and real owner login
remain unverified. Activation requires publishing the update and a fresh verified
LOS sign-in. Do not tell the user the published account is fixed until verified.

Scope: the accessible workspace database. Production identity/deployment remains
unverified; do not describe the workspace change as a verified production change.
