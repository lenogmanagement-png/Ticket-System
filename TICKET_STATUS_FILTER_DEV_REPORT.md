# Tickets “All statuses” DEV fix

Date: 2026-10-20

## Investigation and root cause

The frontend previously requested one API page per refresh. The API defaults to 50 tickets, ordered by last update and ID. Therefore, when the most recent 50 records are New, the initial All statuses view contains only New tickets; historical acknowledged, completed and closed records require navigating to later pages. The previous code did provide pagination controls, but did not retrieve the full queue for All statuses.

This mechanism was reproduced using isolated fixtures containing 105 recent New tickets and older tickets in every supported status. Both the default first page and the maximum 100-row first page contain only New tickets, while later pages contain the historical statuses.

The backend already correctly omits its status predicate for an absent or empty status parameter. Its removal predicate checks only explicit admin_delete history events, not completion/closure. There is no default age cutoff. The status dropdown, lifecycle definition, SQLite constraint and PostgreSQL schema support New, Acknowledged, In Progress, Done and Closed. Resolved is not a stored ticket status in this application; completion uses Done. No status conversions were introduced.

The existing DEV preview database contains no tickets. The separate legacy workspace database contains nine historical tickets (four Closed, three Done and two In Progress); it was inspected read-only and was not imported or changed. Production was not accessed, so this investigation does not establish which records or application version are present there.

## Changes

- public/js/app.js: All statuses starts at page 1, requests bounded 100-row API pages and collects every matching page before rendering. The existing pagination/count component reports the complete queue on one page. Individual status filters retain normal pagination.
- Every page uses the same search, category, ownership and Include removed tickets parameters. Existing API permissions and removal rules remain authoritative.
- Each response checks the existing request sequence, user and view before applying results, including responses from subsequent pages. A late All statuses response cannot replace a newer individual filter.
- No backend query, lifecycle, schema, record, ticket action, comment, attachment, history or styling changes.

## Verification

Command:

```sh
node scripts/run-isolated-tests.js test/ticket-status-filter.test.js test/background-ticket-continuity.test.js test/hardening-and-retention.test.js test/ticket-deletion.test.js test/ticket-attachments.test.js test/browser-e2e.test.js
```

Result: 7 passed, 0 failed, 0 skipped.

New API and Chromium tests cover:

- Every supported status in All statuses, including older Acknowledged and Closed tickets behind more than 100 recent New tickets.
- Individual filters returning only their selected status, with existing pagination.
- Removed tickets hidden by default and included only with the Admin checkbox; non-admin include_removed requests remain forbidden.
- User ownership scope and Management/Admin visibility.
- Search and category filtering alongside All statuses.
- Unpaginated CSV retaining historical statuses and excluding removed records by default.
- Switching filters while a later All statuses page is pending.
- Exact before/after equality of ticket, event, comment and attachment rows in the new filter fixtures.

Existing regression tests also passed for lifecycle actions, sign-in, comments, attachments, history, retained removal, restart persistence and open comment draft continuity. JavaScript syntax and git diff whitespace checks passed. The running DEV preview serves the updated JavaScript.

All automated tests use temporary isolated databases and sanitized test environments. No existing database was deleted, reset, migrated or populated. No production configuration or deployment was changed, and nothing was published.

All statuses now renders the entire matching queue, so its request count and browser rendering cost grow with the number of tickets. Individual filters continue using bounded pages. These tests validate DEV behavior, not the published production system.

DEV fix ready for review.
