---
name: Managed workflow state
description: Diagnose cases where a Replit workflow reports failure while the app server continues responding.
---

When a Replit-managed workflow is marked failed but the app remains reachable, compare the workflow logs and process state with requests to the configured port and development URL. If the correct host and port return HTTP 200 and the workflow has no new crash output across restarts, treat it as a workflow lifecycle or forwarding issue rather than continuing to change application code.

**Why:** Repeated restarts in this project left the Node server running as a detached process while the managed workflow showed failed; retrying then caused port conflicts without addressing the status mismatch.

**How to apply:** Check whether the listener is still alive and whether the Replit preview URL responds before restarting. Avoid repeated restarts once the app is healthy but workflow state remains failed; report the verified facts and escalate the platform-side issue.