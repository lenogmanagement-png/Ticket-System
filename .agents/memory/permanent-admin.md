# Permanent Admin: Adam Fabian Evaritus

The user explicitly instructed on 2026-10-12 that Adam Fabian Evaritus must remain
an Admin permanently and must never be demoted to an ordinary user. Preserve this
policy in future work unless the user explicitly changes that instruction.

The verified workspace account is ID 13, created_at `2026-10-06 06:27:43`.
Use that preserved identity, not a name match, to avoid granting protection to
an unrelated person. Name/email profile updates must not remove protection.

`src/protectedAdmin.js` defines the identity; account-management routes and UI
block demotion, deactivation and account removal. `schema/protected-admin.sql`
provides explicit PostgreSQL guards. Preserve these controls and historical IDs
during maintenance/migration. Never silently replace this account or seed a new
ordinary-user account for Adam. Verify role/access and protection after changes.

Database guards were installed and verified in the accessible PostgreSQL database
on 2026-10-12. Demotion, rejection, soft deletion, identity replacement and direct
deletion were rejected; all existing user records remained unchanged. Startup and
SQLite import/initialization validation also reject a matching historical account
with downgraded access. All 36 tests passed, including restart/profile-change tests.

Scope: the accessible workspace database. Production identity/deployment remains
unverified; do not describe the workspace change as a verified production change.
