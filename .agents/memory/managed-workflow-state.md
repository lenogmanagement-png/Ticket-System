---
name: Managed workflow state
description: Diagnose cases where a Replit workflow reports failure while the app server continues responding.
---

When a Replit-managed workflow is marked failed but the app remains reachable, compare the workflow logs and process ownership with requests to the configured port and development URL. HTTP 200 does not prove that the managed workflow owns the responding server. For `EADDRINUSE`, verify the live listener before stopping anything; a transient overlapping start may release the port before the next check.

**Why:** Repeated failures involved independent manual/background Preview processes, including a CAPA simulator, competing with Start App. Restarting the workflow did not stop those independently owned processes. Healthy responses from the duplicate masked the failed managed workflow, and manual cleanup alone allowed the problem to recur.

**How to apply:** Use the managed workflow for Preview, not an additional shell/background development server. Run temporary test servers in isolated workspaces on free ports. Identify the exact workspace/application owner before any graceful replacement; never broadly kill Node processes. If the correct managed process owns the listener and is healthy but workflow state still fails, investigate lifecycle/forwarding rather than repeatedly editing application or database code.

Browser runtime errors may also come from an already-open page running obsolete JavaScript, even after the server restarts.

**Why:** A CAPA navigation error recurred with the old script URL and old source line after corrected code was already served and browser regression tests passed.

**How to apply:** Compare the stack's script URL and failing statement with the currently served source before treating a repeated report as a new backend crash. Cache headers cannot replace code already executing in an open tab. Ask for a preview reload after saving work; do not force reloads that can discard unsaved drafts.