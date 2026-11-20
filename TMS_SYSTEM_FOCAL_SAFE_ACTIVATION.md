# System Focal activation — integrated with emergency submission

## Scope and current status

Prepared on `feature/tms-system-focal-safe-activation`, based on the isolated
`release/tms-emergency-submission` release. The emergency release is unchanged.
Do not replace the working live application with an older pre-emergency build.

The user reports that live employee submission works and live Ticket #65 was
submitted successfully. No production checks or writes were repeated here.
Verification for this feature uses disposable synthetic databases and sessions.

The application changes:

- Keep the emergency six-column insert and Admin Triage response when routing
  schema is absent.
- Also permit emergency submission when no active category exists, or optional
  category configuration becomes inaccessible after startup.
- Only explicitly recognized optional-configuration errors enable fallback.
  Core database failures are errors, not false submission successes.
- Scope focal reads and lifecycle actions to configured systems. An unrelated
  staff account, or the requester alone, cannot authorize a classified ticket.
- Preserve existing Ticketing Admin oversight and audited reassignment. Classified
  tickets may be reassigned to an authorized focal or Ticketing Admin, not an
  unrelated account.
- Reuse the existing Primary/Backup category editor and tested multi-system
  mapping logic. One account may occupy slots for several systems. Removing a
  legacy staff focal's final slot does not restore global staff ticket access.
- Leave shared `users.role`, credentials, historical tickets, attachments,
  events, CAPA and UAUC unchanged.

There is no separate `approve` transition in the existing ticket lifecycle.
Authorized focals use acknowledge, start/progress, complete and close, with the
existing status rules. No new status or database status constraint is introduced.

## Database activation required: YES

### Schema plan approved; production execution NOT authorized

The user approved the reviewed 22 additive schema-only statements for finalizing
development preparation and the publishing plan only. That approval does not
authorize applying SQL to production, running another migration, publishing,
republishing, restarting production, or changing secrets or permissions.

Approved release branch: `feature/tms-system-focal-safe-activation`, based on
`release/tms-emergency-submission`. Keep the prepared workspace on this release;
do not merge unrelated development changes or deploy an older pre-emergency build.

The approved scope is four supporting tables, three added columns, their
constraints, and four named indexes. No category seed rows, account assignments,
historical ticket updates, shared role changes, data copying, ownership changes,
or grants are approved. Development preparation is already complete: do not rerun
it to finalize this plan.

Controlled deployment is pending a separate explicit authorization to Republish
this release and apply only the reviewed 22 statements through Replit Publishing.
Keep "Copy your development database to production database" unchecked. The user,
not an automatic job or startup hook, initiates Republish after authorization.
If the release or schema proposal changes, stop for review of the difference
rather than treating this approval as permission for additional changes.

Live System Category creation and Isaac/other focal assignments remain a separate
post-publish approval. No live account, Admin role/permission, assignment,
attachment, ticket history, CAPA or UAUC record was changed during preparation.
Historical Ticket #65 and other existing tickets must remain unchanged.

### Development-only preparation completed

The user authorized a development-only additive preparation and read-only
Publishing comparison. `schema/system-focal-development.sql` was applied only
through the explicitly development-targeted database operation. It creates the
required four tables, three columns and supporting constraints/indexes without
inserting categories, changing account mappings or backfilling tickets.

The resulting Publishing comparison proposed 22 additive statements and reported
no destructive operations, compatibility warnings or unrelated module changes.
The four new development tables were empty, existing development tickets had
no routing values, and existing development users retained the new scope's
`legacy` default. This evidence concerns development preparation, not a live
deployment or a new production-data inspection.

Production schema application and subsequent live focal configuration still
require separate explicit approval. No publish, production migration, production
restart, permissions change or secret change was performed. Review the generated
Publishing SQL before approving; do not execute the development file in production.

Use the prepared routing and scope definitions as the design reference:

- `schema/system-categories-postgres.sql`
- `schema/tms-system-focal-scope.sql`
- the canonical development schema in `schema/postgres.sql`

For the existing Replit-managed production database, these are **not instructions
to execute production SQL files**. Do not run the older direct-production migration
or backup instructions in historical runbooks. Do not add a startup/build migration.
Replit Publishing is the supported schema-application path.

Required additive structure:

- Nullable ticket system-category and routing-queue columns.
- `users.ticketing_scope`, defaulting to `legacy`, without changing `users.role`.
- System categories with Primary/Backup user references and fallback queue.
- Category configuration audit, notifications and notification preferences.
- Existing supporting keys, constraints and indexes from the prepared definitions.

Do not backfill a system category or handler onto Ticket #65 or other unclassified
historical tickets. New nullable routing columns leave their values unclassified.
Do not restore, import, overwrite or copy development rows into production.

## Controlled procedure — requires user authorization

1. **Keep live emergency submission running.** Retain the isolated emergency
   release as the application rollback target. Use the existing production
   recovery/restore-point controls; do not create in-app backup jobs or copies.

2. **Prepare the development schema only**, using the focused schema-only
   definition `schema/system-focal-development.sql` through an explicitly
   development-targeted operation. This preparation is completed as described
   above; it is not a request to rerun it. Do not use the historical seed-bearing
   scripts wholesale or assume base `CREATE TABLE IF NOT EXISTS` statements add
   columns to an existing users table. Never aim the development file at production. Avoid
   creating new custom owners, roles, functions or triggers for this activation.
   Keep managed objects owned by `neondb_owner`. Review the development-to-live
   diff for unrelated CAPA/UAUC or other development schema changes.

3. **Select this integrated feature branch in Replit.** Review its application
   diff against the working emergency branch; do not merge all of `main`.
   Open Publishing and review the generated schema changes. Proceed only with
   the separately authorized, reviewed additive routing/scope changes. Stop on
   destructive changes, renames, unrelated module changes or any data-copy option.
   Keep all production secrets and the database target unchanged.

4. **Republish only after separate production execution authorization.** The
   schema plan is approved, but that is not permission to publish or apply it.
   Once explicitly authorized, the user initiates Replit Publishing from the
   approved release workspace, with development-data copying unchecked; Publishing
   applies only the reviewed additive schema difference and deploys the release.
   No production migration,
   publish or secret operation has been performed by this task. Schema readiness
   alone does not establish that routing data has been configured. Empty or
   unavailable category configuration must continue to allow Admin Triage.

5. **Configure through the existing Admin UI**, not a production seed script:
   - Sign in as an existing authorized Ticketing Admin.
   - Open Ticketing Management → System Categories.
   - Edit Project Hub, or create it with the exact name **Project Hub** if it is
     absent. The application uses the canonical `project-hub` key for this name.
   - Select the existing **Isaac account ID 10** as Primary, after checking the
     directory identity; do not create, promote, reset or replace the account.
   - Choose an authorized distinct Backup if needed. Leave the fallback as
     Admin Triage. Save configuration.
   - Configure Primary/Backup users on the other systems as authorized. The
     existing Project Hub account retains its Project Hub-only scope; no
     unrelated systems are granted implicitly.
   - Existing shared roles stay unchanged; permission configuration is independent.
     Retain an active Ticketing Admin with overall oversight.

6. **Verify with authorized live use after publishing**, not by altering old
   tickets: the next legitimate Project Hub submission should route to ID 10;
   Isaac should process only Project Hub; unrelated accounts must be denied;
   Admin oversight must remain. Confirm Ticket #65 and existing records retain
   their prior classification, assignment, attachments and history. Any synthetic
   production ticket would be a retained record and needs separate approval.

## Failure handling

- Missing schema, no active categories, or recognized optional-configuration
  loss: employee creation uses the emergency Admin Triage path.
- Focal scope reads/actions fail closed during a configuration outage. The
  emergency creation exception does not grant general ticket access.
- Missing/incorrect Project Hub focal mapping routes safely to Admin Triage,
  with a configuration warning, rather than selecting an unrelated account.
- Invalid request fields, invalid selected categories, core database/network
  outages and attachment/audit/receipt write failures remain explicit errors.
- If the publishing schema diff includes unrelated/destructive changes, stop
  and isolate the diff; never disable safeguards to force publishing.

## Test evidence

The integrated regression coverage exercises existing synthetic user ID 10 with
its original Admin role; primary/backup and multi-system memberships; requester
and unrelated staff denial; Admin override; revoked memberships; empty and
missing optional category configuration; browser fallback; and unchanged
synthetic historical Ticket #65 and the other 999 historical fixture tickets.
Existing emergency, routing, scope, and Project Hub suites remain the baseline.
No production data or credentials are used by those fixtures.
