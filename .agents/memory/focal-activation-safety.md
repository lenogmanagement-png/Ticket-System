---
name: Focal activation safety
description: Preserve employee submission and historical classification while enabling system-specific authorization.
---

Keep the working emergency employee-submission path available until routing is
activated, and retain it when optional category configuration becomes unavailable.
That creation exception must never grant broader ticket-reading or processing
permissions; focal authorization must fail closed.

**Why:** The user confirmed live emergency submission works and explicitly required
that focal activation not disable it. Historical unclassified tickets must remain
unclassified with their existing handlers and histories.

**How to apply:** Base activation work on the emergency-compatible application,
not an old pre-fix release or an indiscriminate merge of development changes.
Use synthetic records for verification. Do not backfill or reassign historical
tickets, change shared account roles, or activate production without authorization.

Live Project Hub configuration may be named **Project Hub System** and have an
Admin-generated UUID rather than the seeded `project-hub` key. Do not rename its
saved identity or rewrite historical tickets to make it resemble seed data.

**Why:** Schema-only publishing deliberately does not seed configuration rows;
the user configured the live system through the Admin UI. Assuming seeded keys
caused a correctly assigned, eligible focal to be rejected as out of scope.

**How to apply:** Treat the approved live system label and existing primary/backup
mapping as meaningful configuration. Keep category recognition consistent between
authorization and assignment, retain Project Hub-only access, and verify UUID-keyed
categories with synthetic data before releasing related changes.
