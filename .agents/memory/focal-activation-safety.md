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
