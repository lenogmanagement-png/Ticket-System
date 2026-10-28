Request Register direct ticket navigation — Development only

CLICKABLE REGISTER ROWS: PASS
DIRECT TICKET NAVIGATION: PASS
FULL TICKET DETAILS: PASS
BACK NAVIGATION: PASS
ACCESS PERMISSIONS: PASS
EXISTING TICKETING DATA: PRESERVED
READY TO REPUBLISH: NO

Implemented behavior

- Clicking a ticket number, title, or other row space opens the exact database ID. Rows support Enter/Space, visible keyboard focus, pointer cursor, and theme-based hover styling.
- Staff open All Tickets; regular Users retain their existing My Requests access. No roles or authentication/session settings were changed by this implementation.
- Links use /?view=tickets&ticket=47 (or view=mine for regular Users). Refresh resolves the same ID through the existing protected detail endpoint, independently of queue search, status, category, sorting, and pagination.
- The selected view reuses renderTicket, including its existing attachment, workflow, completion, resolution, comment, and history interfaces. History and comments open automatically.
- Back to Request Register and browser Back/Forward reuse browser history without reloading the page. Return state includes the signed-in user ID, register search/filter/page, focused row, page scroll, and horizontal register scroll. The history state also survives refreshing the selected ticket in the same browser tab. A separately opened direct link has no prior register context and returns to the dashboard defaults.
- Repeated activation is ignored after navigation begins. Request sequencing prevents outdated ticket/list responses from replacing the active selection.
- Invalid links and unavailable/unauthorized IDs display clear errors. Existing backend checks govern detail, comment, activity, and attachment access, including the existing Admin-only retained-record policy.

Scope and preservation

This implementation changes public/js/app.js, public/index.html, and public/css/styles.css, and adds test/request-register-navigation.test.js and this report. The workspace already had other uncommitted changes, including authentication/session work; those were preserved. No database, schema, record, attachment, authentication configuration, CAPA code, or UAUC code was changed for this task. Tests use temporary isolated databases and compare complete ticket/event/comment/attachment snapshots before and after read/navigation scenarios. No production database was queried or changed. No publish, deployment, or Republish action was performed.

Validation

Focused command:
node scripts/run-isolated-tests.js test/request-register-navigation.test.js test/request-register-order.test.js test/ticket-resolution.test.js test/ticket-attachments.test.js test/ticket-deletion.test.js test/ticket-status-filter.test.js test/ticket-number-order.test.js test/background-ticket-continuity.test.js

Focused result: 16 tests passed, 0 failed, 0 skipped (Chromium browser checks executed). JavaScript syntax validation and git diff --check also passed.

Coverage includes New, Acknowledged, In Progress, Done, and Closed tickets; saved descriptions up to 17,000 characters; attachments, saved comments/activity/resolution; register search/filter/page restoration; ticket filter bypass; browser refresh; direct URLs; Enter/Space activation; repeated activation; browser Back/Forward; unauthenticated and unauthorized API access; removed/missing/invalid tickets; preserved business records; and existing ordering, pagination, workflow context, draft, attachment, and retention behavior. Selected ticket layout is checked at 1440, 390, and 320 pixels in light and dark themes.

Two additional broader tests fail identically with this change and with the pre-change app.js/index.html/styles.css restored in a temporary baseline copy:

- test/ticketing-layout.test.js:36 expects Manage Users before the CAPA/UAUC navigation groups; the current module registry places it after those groups.
- test/ticketing-theme.test.js:57 times out clicking the hidden dashboard sidebar link after its navigation helper toggles the sidebar.

These existing failures prevent a clean broader regression result. They were not repaired as part of this focused navigation change. READY TO REPUBLISH remains NO pending their resolution and normal release validation.
