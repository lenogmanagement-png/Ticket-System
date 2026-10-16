# Ticketing System production readiness E2E report

Testing date: 16 October 2026. Candidate recommendation: **CONDITIONAL GO**,
subject to the live deployment and LOS acceptance conditions below. The full
30-minute isolated stability gate passed. Nothing has been published. Production
data, authentication configuration, database configuration and user permissions
remain unchanged.

## Results and environments

The final release suite passed **65 automated cases, 0 failed, 0 skipped** using
`npm run test:release`. Browser and PostgreSQL dependencies were required, so
missing dependencies could not silently skip those suites. The case inventory is
in `generated-artifacts/e2e-readiness-20261016/test-inventory.json`.

The extended four-user Chromium test passed **1,800.551 real seconds** of
observation. Final automated validation comprises **66 passing executions of 65
distinct cases**: 65 release-suite cases plus the extended rerun of the readiness
case. There were **0 final automated failures and 0 skips**. Adding ten independent
public HTTP probes gives **76 final validation checks: 75 passed, 1 failed,
0 skipped**. The failed probe is the published `/healthz` 404; it remains a live
acceptance condition. Real authenticated LOS acceptance was not executed and is
not counted as an automated pass or skip.

Baseline/development reruns are separate from these final-gate totals. Five
diagnostic assertions failed during development and were addressed: one confirmed
application issue and four new-harness assumptions. Their logs remain available;
none is an unresolved final automated failure.

| Validation | Environment | Result |
| --- | --- | --- |
| Baseline release suite | Temporary SQLite and PostgreSQL databases, mock OIDC issuer, Chromium | 63 passed, 0 failed, 0 skipped |
| Final release suite | Same isolated environments, including two new browser cases | 65 passed, 0 failed, 0 skipped |
| Corrective regressions | Filtered ticket update, session/navigation checks and four-user short run | 15 passed, 0 failed, 0 skipped |
| Extended active and idle browser session | Four isolated browser accounts, SQLite and mock LOS OIDC | Passed 1,800.551 seconds, 0 document navigations |
| Public production probes | Ten credential-free read-only GET requests | 9 passed; `/healthz` returned 404 |
| Real authenticated LOS and Clerk acceptance | Published LOS and Ticketing | Not executed; requires a designated isolated live test environment and authorized test accounts |

The public probes establish endpoint availability and unauthenticated denial only.
They do not establish successful real-user login, actual Clerk cookie/popup
behavior, production role grants, production persistence or deployment capacity.

## Functional and security coverage

| Area | Checks and evidence | Scope |
| --- | --- | --- |
| LOS login | Browser authorization code flow, real PKCE/state/nonce verification, discovery, signed ID-token and UserInfo validation, verified email linking, local role preservation | Mock issuer, real application OIDC client and callback; `lenog-sso`, `browser-e2e`, readiness browser tests |
| Session security | Tampered/unknown/expired cookies, bounded silent-to-interactive fallback, revoked access, wrong issuer/subject/nonce, pending-login polling, maximum session deadline and same-account reauthorization | Isolated API and browser tests; long run also observes natural ten-minute token expiry |
| Permissions | Owner versus unrelated user, anonymous requests, personnel versus administrator actions, protected administrator, account revocation and deletion | Server-side API denial assertions; browser navigation visibility is checked separately |
| Portal navigation and Switch System | Approved checked Portal routes, denied grants, revocation after menu render, stale/expired catalog, malformed entries, source-system grant removal, browser Back, mobile and themes | Mock LOS registry and module destinations; no grant bypass or cached direct destination launch |
| Ticket submission | Real browser form with JPEG preview and confirmation; PNG/API submissions; valid/invalid fields; concurrent repeated submissions and idempotent retries | Temporary test accounts and database only |
| Persistence | Tickets, comments, history and exact attachment bytes after refresh and application restart; PostgreSQL crash recovery; replacement application filesystem and backup/restore | Real temporary PostgreSQL cluster and replacement directory; simulates container redeployment, does not perform a Replit publish |
| Ticket lifecycle | Acknowledge, assign, start, complete, close and reopen; status and actor/timestamp history; resolution notes; invalid and unauthorized transitions | Browser workflow and direct API/SQL cross-checks |
| Administrator removal | Non-admin denial, explicit administrator confirmation and reason, removal from active results while retaining ticket/comment/attachment/history records | Isolated test records; existing retention semantics preserved |
| Attachments | JPEG and PNG upload, preview and byte-for-byte retrieval; exactly 5 MiB accepted, greater sizes rejected; PDF/SVG/unsupported/spoofed/mismatched/empty/multiple uploads rejected | Shared 5 × 1,024 × 1,024 byte limit; existing historical PDFs remain protected and retrievable |
| Dashboard | Totals cross-checked with SQL, owner-specific scope, open/completed filters, register search, pagination, workload and completion records | API, browser and database assertions |
| Search and sorting | Search/status/category filters, pagination, race protection against stale responses, current `updated_at DESC, id DESC` order compared with SQL | Tests existing sort behavior; no new sort UI introduced |
| Reading and unsaved work | Pinned ticket/history, text search, filters, page two, scroll, unsaved ticket text, selected PNG and comment draft; cancelled reload; background updates | Browser continuity tests; working document marker and actual document-navigation requests monitored |
| Shell and themes | Sidebar roles, collapse, mobile keyboard behavior, responsive layouts, persisted light/dark selection and printing | Existing theme/layout suites plus repeated long-run navigation and theme changes |
| Request/data security | Browser origin checks, local recovery throttling, user deletion authorization recheck, payload validation, XSS escaping, CSP, atomic failed writes, FK integrity and retained records | Isolated integration/regression suites, including intentional failure injection |

## Issues and corrective actions

### Open filtered ticket showed a stale status

Reproduced: a user opens comments on a ticket under the New filter; an administrator
acknowledges it. The list response no longer includes that ticket, so its retained
card still displayed New even though the database said Acknowledged.

Corrected only the background update path in `public/js/app.js`. When an open or
visible ticket leaves the returned filter/page, Ticketing fetches its current
record through the existing permission-checked ticket API and updates the retained
card. It preserves the editor and draft. Sequence, view and account checks still
reject late results. Authentication and authorization rules are unchanged.

`test/background-ticket-continuity.test.js` failed before the correction and passes
afterward. The 15 affected regression cases and the full 65-case release suite pass.
The original page-refresh fix was preserved.

### Published deployment differs from the tested candidate

The credential-free production `/versionz` check identifies published source
`c61e9714d53ceeac946197541aa1cc6df39a8c1228d201e9382a7a48e0e90b27`.
The published JavaScript still contains the old automatic session-failure redirect
path. The local fix has not been published, as requested.

The published `/healthz` returned **404**, while `/livez` and `/versionz` returned
200. Local production-mode and PostgreSQL tests verify the candidate's `/healthz`
returns 200 normally and 503 on database outage. Investigate the published artifact
or routing mismatch during approved deployment acceptance; no live configuration
or health-check workaround was applied.

### New harness corrections

Three initial new-harness setup attempts failed because of an incorrect preview selector,
an omitted required administrator-removal confirmation, and an invalid HTTP mock
catalog URL. The harness now uses the existing selector, explicitly tests the
409 confirmation guard before confirmed removal, and uses an HTTPS mock catalog.
A subsequent extended attempt stopped around natural token expiry: the administrator
was authenticated during validation but correctly received 401 when its token
expired before the next mutation. The harness now performs one explicit
reauthorization and retry at that boundary, and forces the scenario immediately
in its short regression run. The application still never replays mutations on its
own. That immediate expiry-boundary regression passes.

These four harness issues did not require changing application behavior. Together
with the confirmed pre-fix stale-status failure, they account for five resolved
diagnostic assertion failures. Initial failures are retained in the evidence
directory, separately from the final release-gate totals.

## Extended stability and performance results

**Passed: 30 minutes 0.551 seconds of measured observation**, with four simultaneous
browser users. The complete test, including setup and teardown, took 1,813.534
seconds. The reader stayed idle on one ticket while the other users remained
active.

| Measurement | Observed result |
| --- | --- |
| Working-document navigation or unexpected reset | 0 across all four original pages |
| Repeated concurrent new submissions | 176, plus 176 deduplicated retries |
| Reauthorization | 9 successful: 8 natural expiry recoveries and 1 forced action-boundary scenario |
| Session policy | Every recovery preserved its original module sign-in deadline |
| Application restart | 1 planned at 901.634 seconds; 0 unexpected exits/replacements |
| Restart data verification | Business-row digest unchanged and PNG bytes identical |
| JavaScript / unexpected console errors / failed browser requests | 0 / 0 / 0 |
| Instrumented helper API calls | 742; no 5xx responses or unexpected status assertions |
| Browser API timing observations | 1,332 |
| Dashboard versus SQL | Matched on every workload cycle |
| Database integrity / foreign keys | `ok` / no violations |
| Final retained records | 248 tickets, 89 comments, 431 events and 2 attachments; one ticket intentionally hidden through authorized retained removal |
| Memory samples | 32, including post-GC browser heap and server RSS |

Helper API latency was **10.70 ms median**, **164.64 ms p95**, **435.05 ms p99**
and **623.30 ms maximum**. Browser API observations had **21.92 ms p95** and
**159.86 ms maximum**. These include setup and parallel local-test traffic; they
are not a production latency SLA or a high-load capacity test.

Intentional helper API security/validation responses were 400 × 2, 401 × 1,
403 × 22, 404 × 1, 409 × 1 and 413 × 1. They verify guards and upload validation;
they are not unexplained application errors. Other responses were 200 × 378 and
201 × 336.

| Browser account | Initial retained JS heap | Final retained JS heap | Final minus initial DOM nodes |
| --- | --- | --- | --- |
| Reader | 2.61 MiB | 3.18 MiB | 18 |
| Author | 1.90 MiB | 2.40 MiB | 18 |
| Other author | 1.74 MiB | 2.39 MiB | 2,129 |
| Administrator | 1.65 MiB | 2.82 MiB | 2,475 |

The growing active dashboards render newly created records, so their DOM counts
are not comparable to an unchanged idle view. The reader's listener count stayed
238, its heap growth was about 0.57 MiB, and its DOM remained close to baseline.
All configured memory bounds passed. Server RSS before the planned restart was
96.72 MiB initially, 92.79 MiB at the last sample and 96.72 MiB maximum. After the
restart it warmed from 64.39 MiB to 86.01 MiB, with an 86.61 MiB maximum. No
unbounded growth was demonstrated during this finite workload; native browser
memory, longer durations and production load still require operational monitoring.

The test uses four distinct authenticated browser contexts: a reader remains on
one ticket with drafts and a selected image, two authors submit concurrently, and
an administrator acknowledges tickets, navigates/searches and alternates themes.
Each pair of new submissions is retried with the same idempotency keys. Dashboard
totals are repeatedly compared with SQL. Natural token expiration triggers explicit
sign-in-window recovery without navigating the working documents or extending the
original session deadlines. One planned backend restart at the midpoint checks
business-record digests and attachment bytes. The unchanged reader and all four
in-page markers are verified throughout.

Chromium post-GC retained heap, DOM nodes/documents/listeners and server RSS are
sampled. Every cycle checks the expected server process. API status/latency,
JavaScript/console errors and failed browser requests are recorded. Finite-run
memory bounds detect substantial retained growth; this is not a proof of leak
absence or a production throughput/capacity benchmark. Planned restart boundaries
must be considered when comparing server RSS.

## LOS dependencies and publication conditions

**CONDITIONAL GO** means the tested candidate can proceed to the user's deployment
approval and controlled acceptance process. It does not authorize publication or
certify the current published system. Full production GO requires:

1. After approval, deploy the reviewed candidate and verify its exact source hash,
   `/livez`, database-backed `/healthz`, session persistence and attachment retrieval.
2. Complete real LOS/Clerk login, logout/revocation, token expiry, same-account popup
   recovery and grant-restricted Switch System acceptance using designated test
   accounts/data. Do not mutate existing business records.
3. Investigate the original 2–3-minute authentication invalidation cadence in the
   separate Portal project using correlated request IDs, token expiry/issuance
   timestamps, UserInfo rejection codes, server clocks, Clerk session events and
   deployment/restart logs. Do not log tokens or relax session validation.
4. Confirm the existing persistent SESSION_SECRET, shared persistent database and
   registered issuer/client/callback are consistent across live instances. No
   settings need to be changed simply to run the local fix.

The published LOS discovery advertises only `authorization_code`. No refresh-token
grant was assumed, invented or enabled. Fully automatic background renewal would
need a supported, security-reviewed Portal capability; the current explicit
reauthorization keeps the working document alive. Separate Portal source,
authenticated logs and live test accounts are not available in this workspace.
The local 30-minute result cannot establish the upstream cause of the reported
production cadence.

## Tested source and execution evidence

Final candidate source hash: `dc25a84146ee9caeaa2c08e641f0676ee8fcd0a141417ae48607d84ca1cd3dda`.
The candidate source was unchanged throughout the completed stability run.

## Evidence and reproducibility

- `generated-artifacts/e2e-readiness-20261016/baseline.json`
- `generated-artifacts/e2e-readiness-20261016/final-source.json`
- `generated-artifacts/e2e-readiness-20261016/baseline-release.tap`
- `generated-artifacts/e2e-readiness-20261016/final-release.tap`
- `generated-artifacts/e2e-readiness-20261016/corrective-regressions.tap`
- `generated-artifacts/e2e-readiness-20261016/background-update-before-fix.tap`
- `generated-artifacts/e2e-readiness-20261016/test-inventory.json`
- `generated-artifacts/e2e-readiness-20261016/validation-summary.json`
- `generated-artifacts/e2e-readiness-20261016/public-readonly-checks.json`
- `generated-artifacts/e2e-readiness-20261016/30-minute-stability.tap`
- `generated-artifacts/e2e-readiness-20261016/stability-metrics.json`
- `generated-artifacts/e2e-readiness-20261016/stability-summary.json`
- `generated-artifacts/e2e-readiness-20261016/token-boundary-smoke.tap`
- `generated-artifacts/e2e-readiness-20261016/harness-token-boundary-attempt.tap`

```sh
npm run test:release
E2E_STABILITY_SECONDS=1800 E2E_STABILITY_REPORT=/absolute/path/to/stability-metrics.json node scripts/run-isolated-tests.js test/production-readiness-browser.test.js
```

The launcher strips inherited database, identity, session, backup and deployment
credentials. The long-run fixture creates temporary local storage and a mock OIDC
issuer. Test-only TLS relaxation accepts that issuer's throwaway certificate;
production verification is unchanged. PostgreSQL regression tests initialize and
remove separate temporary clusters/databases. No production migrations, resets,
backup restores, ticket removals, account changes or deployment writes were run.
