---
name: Managed workflow state
description: Diagnose cases where a Replit workflow reports failure while the app server continues responding.
---

When a Replit-managed workflow is marked failed but the app remains reachable, compare the workflow logs and process state with requests to the configured port and development URL. For `EADDRINUSE`, verify there is a live listener before killing anything; a transient overlapping start may release the port before the next check. If the correct host and port return HTTP 200 and the workflow has no new crash output across restarts, treat it as a workflow lifecycle or forwarding issue rather than continuing to change application code.

**Why:** Repeated restarts in this project left the Node server running as a detached process while the managed workflow showed failed; one later `EADDRINUSE` disappeared before the listener check, and restarting only after confirming the port was free restored service.

**How to apply:** Check whether the listener is still alive and whether the Replit preview URL responds before restarting. If the app is healthy but workflow state remains failed, avoid repeated restarts; report the verified facts and escalate the platform-side issue.