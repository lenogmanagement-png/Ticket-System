# Ticketing session and page continuity investigation

Status: local implementation; not published. Production settings, Portal settings,
workspace/production ticket data and attachments have not been changed.

## Confirmed cause and evidence

Ticketing's existing `public/js/app.js` polls every 20 seconds. Before fetching
view data it calls `/api/auth/me`. On a 401, `refreshSessionRole()` called
`resumePortalLogin()`, which used `location.replace()` to navigate the entire
working tab through LOS. Other ticket API 401s took the same path. The confirmation
page (`submitted.js`) also navigated its entire tab on a 401.

Server-side, `refreshPortalSession()` ends authorization on access-token expiry,
invalid/revoked UserInfo authorization, mismatched identity or the absolute
one-day session deadline. This is correct security behavior. The bug was treating
that failure as authorization to discard the current document immediately.

The resulting document replacement lost in-memory searches, filters, pagination,
open comments/history, scroll position, unsaved text and selected files. The
current view was not reliably represented in the URL either: `showView()` cleared
the query for non-dashboard views. A return to the default view was therefore an
expected consequence of the automatic authentication redirect.

A second, independent reset path was list reconstruction. The periodic timer
avoided some open panels, but BroadcastChannel and visibility-change refreshes
could still replace the list while a note or history panel was open. Role changes
also re-entered the app using the original bootstrap view and cleared attachments.

Unauthenticated read-only GETs confirmed the published Ticketing JavaScript still
contains this exact poll-to-redirect behavior. Evidence, public release identity
and source hashes are in
`generated-artifacts/session-continuity/published-readonly-evidence.json`.

## Timing and scope of the finding

No fixed 120- or 180-second reload was found in Ticketing. Its poll is 20 seconds,
Portal profile validation is five minutes, the documented LOS token life is
600 seconds, and the module session has a one-day absolute maximum. A rejected
session causes navigation on the next relevant poll; these intervals do not by
themselves prove the reported 2–3-minute cadence.

The Portal's live OIDC discovery advertises only `authorization_code`, with no
refresh-token grant. Its currently published main JavaScript bundle has no literal
`location.reload()` call; the observed `location.replace()` sites implement OIDC
completion and deliberate system launching. This public/minified bundle inspection
cannot exclude other runtime behavior, Clerk scripts, backend session invalidation,
or deployment restarts. The separate Portal repository, authenticated production
browser session, token issuance/rejection logs and Replit deployment event history
are unavailable in this workspace. Consequently the upstream reason for session
failure every 2–3 minutes remains unverified. The Ticketing response to such a
failure was reproduced and fixed locally.

Ticketing is a plain JavaScript application, not React. Its lifecycle consists of
one bootstrap, native event handlers, a BroadcastChannel and periodic fetches;
there is no React effect/remount loop here. Replit configuration launches Node
directly and contains no timed restart, browser reload hook or development HMR.
Database-backed session storage and a stable configured session secret already
support process restarts; changing their policies was unnecessary.

## Implementation

- Active-workspace 401s now pause protected requests and show a sign-in notice.
  They never automatically navigate the working tab. Unauthenticated initial
  entry still follows the established LOS sign-in flow.
- The explicit Continue sign-in action opens LOS in a separate window. A successful
  callback returns to `/auth-resumed.html` and closes that window. The original
  tab revalidates `/auth/me` using its existing timer or visibility event and
  resumes only for the same local account. Popup blocking, cancellation and login
  errors retain the workspace and permit an explicit retry. No iframe, third-party
  cookie workaround, token storage in the browser, or invented refresh grant is used.
- On server-side expiry/rejection, a regenerated, unauthenticated session can
  retain a short-lived identity-only reauthorization binding. It contains no bearer
  token and cannot satisfy any API authorization guard. Within the original
  module deadline, the callback must match issuer, subject and local account,
  uses the existing OIDC state/nonce/PKCE checks, rotates the session ID and retains
  the original deadline. Expired pending transactions are rejected. After absolute
  expiry, a new explicit authentication is required; old authorization is not extended.
- Background `/auth/me` requests no longer delete pending OIDC or recovery cookies,
  allowing a user to finish interactive sign-in while the working tab remains open.
- Timer, visibility and cross-tab refreshes share nondestructive ticket updates.
  Unchanged cards retain their DOM; open comments, notes and history retain their
  elements. Status badges update without replacing those panels. Incoming records
  are appended without reordering the record being read. Existing displayed cards
  that leave the server's current page are retained until an explicit list reload;
  further operations always require current server authorization.
- Dashboard/table updates and changed ticket-card rendering preserve viewport and
  horizontal table scroll. Confirmation updates avoid rendering unchanged data.
- Navigation uses existing client-side buttons and records the current view in the
  URL. Returning between views no longer resets pagination. A role refresh retains
  the current allowed view, form contents and selected attachment.
- Ticket submission and comments remain in the document during recoverable auth
  transitions. Comment drafts also survive explicit list reconstruction in memory.
  A beforeunload guard warns before leaving with drafts or a selected attachment.
  Mutations are never replayed automatically after authentication recovery; users
  review and retry them. Existing ticket-submission idempotency remains in place.
- No ticket schema, record, attachment, database backend, permission rule, production
  session duration, deployment command or live setting was changed. An existing
  deployment-readiness test expectation was updated to match the already-present
  LOS_PORTAL_URL in `.replit`; `.replit` itself is unchanged.

## Validation

Completed on 2026-10-16:

- `npm test`: **63 passed, 0 failed, 0 skipped** (76.131 seconds). This includes
  the new API/browser regressions and existing PostgreSQL, OIDC, authorization,
  persistence, attachment, ticket workflow, deletion and UI checks.
- Extended Chromium test: **passed**, with **905.619 seconds (15 minutes 5 seconds)**
  of measured observation and **zero main-document navigation requests**.
  The complete test, including setup/cleanup, took 915.607 seconds.
- Browser assertions retained the document marker, ticket history, comment draft,
  submission draft, selected PNG, search, status/category filters, page two and
  scroll across real polling, forced expiry, sign-in-window recovery and a backend
  restart. After the real ten-minute token expiry it remained idle without resetting;
  a read-only fixture check confirmed zero authorized sessions and one token-free
  identity-only recovery session. The final sign-in recovery, cancelled reload,
  and dashboard search/pagination/horizontal-scroll assertions also passed.
- `git diff --check` and JavaScript syntax checks passed.

Evidence:

- `generated-artifacts/session-continuity/regression-tests.tap`
- `generated-artifacts/session-continuity/15-minute-browser.tap`
- `generated-artifacts/session-continuity/natural-expiry-check.json`
- `generated-artifacts/session-continuity/local-source.json`

The browser results use an isolated local issuer and database. They do not claim
an authenticated 15-minute production/Clerk acceptance test.

Commands:

```sh
npm test
TICKETING_SOAK_SECONDS=900 node scripts/run-isolated-tests.js test/session-continuity-browser.test.js
```

All fixtures use temporary isolated databases and mock OIDC providers. TLS relaxation
is limited to the test process for the throwaway local issuer certificate. No real
LOS credentials or production ticket mutations are used.

The new API regression checks real OIDC/PKCE exchange and signed session cookies,
expired API denial, pending-login polling, account-switch rejection, discarded
expired tokens, and the unchanged absolute session deadline. Existing tests cover
invalid state/nonce/issuer/token claims, a bounded silent-to-interactive fallback,
revocation, local permissions, persistence and attachments.

The new Chromium regression counts document navigation requests and verifies a
unique in-page marker, real 20-second polling, search, status/category filters,
page two, open ticket history, unsaved comment, unsaved submission, selected PNG,
scroll, expired-token recovery, a backend restart and a cancelled reload. It also
checks dashboard search/pagination/table scroll. The standard suite uses a short
run; the explicit command above requires at least 900 real elapsed seconds.

## Remaining LOS Portal integration work

No Portal change is necessary to stop Ticketing's working-tab resets with the
current authorization-code-only integration. Interactive reauthorization is
intentionally explicit because no supported refresh grant is advertised.

To establish why the reported production session fails after 2–3 minutes, inspect
these in the separate Portal Replit project before changing any policy:

1. Correlate the failing `/api/auth/me` request with Ticketing's server-side OIDC
   validation failure and Portal `/api/oidc/userinfo` response. Log reason codes,
   request IDs and expiry/deadline timestamps, never bearer tokens or identity data.
2. Compare actual `expires_in`, access-token `exp`, server time and token exchange
   timestamp; check source-system grants, token audience/issuer checks, Clerk
   session validity, revocation and multi-instance signing/session-key consistency.
3. Correlate Replit deployment/restart events and confirm a stable Ticketing
   SESSION_SECRET/shared persistent session database across instances. Do not
   increase token TTL or bypass UserInfo/session validation to mask errors.
4. Inspect Portal authentication providers, authorization/switch-system effects,
   fetch interceptors and any embedding host for token-renewal-triggered top-level
   navigation. Refresh identity/query state without relaunching an active module.
5. If fully automatic background renewal is required, design and approve a supported
   server-side refresh-token grant with rotation/revocation and the same absolute
   module deadline, then integrate it with Ticketing. Alternatively the Portal may
   formally support a tightly scoped silent authorization channel; its current
   Clerk/authorize and framing behavior must be verified first. Do not frame LOS,
   enable wildcards, copy Clerk credentials or assume refresh-token support.
6. After approval to deploy this local fix, run a real authenticated, 15-minute
   published Portal-to-Ticketing acceptance test, including idle expiry and sign-in
   window recovery. The local mock test does not certify live Clerk/popup policies.

Limitations: unsaved work stays in memory, with an unload warning; it is not a
crash-proof disk backup. Browser crashes, forced tab termination and forced parent
replacement cannot be guaranteed to preserve selected File inputs. Production
publishing and any Portal/configuration changes require the user's approval.
