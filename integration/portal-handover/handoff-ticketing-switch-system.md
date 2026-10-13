# Ticketing System → LOS Switch System handover

Copy this entire guide, `ticketing-switch-system-config.json`, and
`ticketing-switch-system-preflight.mjs` into the Ticketing Replit project. They
contain no secrets and require no new dependencies. This is a documentation and
configuration handover; it does not authorize publishing, changing permissions,
or editing production registry records.

Verified against the current LOS Portal source and a SELECT-only workspace
registry inspection on **2026-10-13**. The baseline design is
`docs/switch-system-integration.md`; this guide includes the Ticketing-specific
contract so the receiving project need not have that document.

## 1. Verified configuration and unresolved live values

**The published LOS Portal URL is not available in this workspace. Do not use
the development hostname below for production.** The Portal feature exists in
the working tree; this session has not deployed it or verified its live version.

Exact development values, derived from `REPLIT_DOMAINS` with `OIDC_ISSUER` unset:

```text
LOS_PORTAL_URL=https://340ad219-fafd-4e42-a4cc-a78e35476277-00-3n1wjiwwyxbye.sisko.replit.dev
OIDC issuer=https://340ad219-fafd-4e42-a4cc-a78e35476277-00-3n1wjiwwyxbye.sisko.replit.dev/api
Discovery=https://340ad219-fafd-4e42-a4cc-a78e35476277-00-3n1wjiwwyxbye.sisko.replit.dev/api/.well-known/openid-configuration
Selector=https://340ad219-fafd-4e42-a4cc-a78e35476277-00-3n1wjiwwyxbye.sisko.replit.dev/switch-system
```

These are verified configuration derivations, not a claim that the development
server is currently running or accessible outside its private Replit environment.

The **only** workspace registry entry is:

| Field | Verified workspace value |
| --- | --- |
| Numeric registry ID | `3` |
| Display name | `ODOS` |
| OIDC client ID | `sys_tdZS1JGOLGBLfKjy` |
| Login-start URL | `https://1b1b3e4c-0da7-476d-99c0-d0d3d7f4f213-00-2ctt32ydy4mqt.sisko.replit.dev/api/auth/sso/start` |
| Registered callback | `https://1b1b3e4c-0da7-476d-99c0-d0d3d7f4f213-00-2ctt32ydy4mqt.sisko.replit.dev/api/auth/sso/callback` |

`3` is **not** a verified Ticketing or production system ID. ODOS's relationship
to OPS is unverified. This client's configuration must not be reused by Ticketing.

| Requested system | Workspace registry | Published registry ID/client ID |
| --- | --- | --- |
| Ticketing System | No matching entry | Unresolved |
| HRMS | No matching entry | Unresolved |
| HSE MS | No matching entry | Unresolved |
| PH | No matching entry | Unresolved |
| OPS | No verified mapping; ODOS exists separately | Unresolved |
| TMS | No matching entry | Unresolved |

The illustrative IDs `21` and `34` in the baseline guide are examples, not real
configuration. No live URL, numeric ID, callback URL, or client ID should be guessed.

## 2. Route ownership and URL rules

`P` below means the verified root **Portal application URL**, with no trailing
slash. `I` means Ticketing's exact existing **OIDC issuer**, ending in `/api` with
no trailing slash. Normally `I = P + /api`, but preserve any verified custom-domain
configuration and confirm both addresses reach the same LOS deployment. Do not
change an issuer to make it match a guessed Portal URL.

| Full route | Owner | Caller and actual behavior |
| --- | --- | --- |
| `P/switch-system` | Portal React frontend | Browser opens the standalone selector after Portal authentication. |
| `P/switch-system/<numeric-id>` | Portal React frontend | Browser validates account/session, calls the launch API, then uses `window.location.replace` to navigate to the approved registered login-start URL. |
| `P/api/navigation/systems` | Portal Express backend | Portal's own authenticated frontend; returns a JSON array of current granted destinations. |
| `P/api/navigation/systems/<numeric-id>/launch` | Portal Express backend | Portal's own authenticated frontend; returns JSON `{ "redirectTo": "<registered-login-start-url>" }`. It is **not** an HTTP redirect. |
| `I/.well-known/openid-configuration` | Portal Express backend | Public discovery document; use its exact endpoints in Ticketing's OIDC client. |
| `I/oidc/authorize` | Portal Express backend | OIDC protocol entry; GET or POST, validates client/callback, then redirects the browser to Portal `/authorize`. |
| `P/authorize` | Portal React frontend | Continues OIDC with the existing Clerk browser session; signs in first when required. |
| `P/api/oidc/authorize/approve` | Portal Express backend | Portal's same-origin frontend POST; checks Clerk identity and target grant, then issues a code. Ticketing does not call this directly. |
| `I/oidc/token` | Portal Express backend | Ticketing backend exchanges the code using its existing client authentication and PKCE verifier. |
| `I/oidc/userinfo` | Portal Express backend | Ticketing backend calls GET or POST with its LOS access token; optional navigation catalog requires `los:systems`. |
| `I/sso/jwks.json` | Portal Express backend | OIDC client's verification keys; retain existing library/discovery behavior. |
| `<Ticketing origin>/api/los/systems` | Ticketing backend; proposed integration endpoint | Authenticated local proxy for the optional catalog. This route is **not implemented in LOS**. Reuse an equivalent local endpoint if Ticketing already has one. |
| Ticketing's existing login-start and callback routes | Ticketing project | Exact paths must be read from its existing source/configuration and live registry; they are not known in the Portal workspace. |

Do not append `/api` to `LOS_PORTAL_URL`, call `/api/switch-system`, link the browser
to a JSON launch API, or redirect to `/app` to switch systems. Use a normal
top-level anchor or browser navigation for the cross-origin Portal link, not a
Ticketing SPA router link that treats it as a local route.

Frontend evidence: `artifacts/lenog/src/App.tsx`,
`src/pages/switch-system.tsx`, `src/components/account-layout.tsx`.
Backend evidence: `artifacts/api-server/src/app.ts` mounts `/api`,
`src/routes/index.ts` mounts the navigation router, and
`src/routes/system-navigation.ts` implements the JSON routes.

The current Express application has **no SPA static-file server or catch-all
HTML handler**. Vite builds the frontend under
`artifacts/lenog/dist/public`; the platform deployment router must serve it and
handle frontend deep links. `.replit` declares an application router/autoscale
deployment, but this checkout does not establish the published frontend/API
routing rules. Existing return routes and API URLs use the application root;
verify root mounting before live testing rather than inventing a subpath setup.

## 3. Fill the configuration from authoritative sources

In Ticketing, reuse existing issuer, client ID, client secret, and exact callback
configuration. Keep current environment variable names for its existing OIDC
client. `LOS_PORTAL_URL` is the proposed new **nonsecret** application base URL;
reuse an existing equivalent trusted setting if one already exists.

Obtain these values before live integration:

| Required information | Authoritative retrieval |
| --- | --- |
| Published `LOS_PORTAL_URL` | Portal owner's current Replit published/custom-domain URL that serves the Portal frontend. Confirm `/switch-system` can load directly on it. |
| Exact OIDC issuer | Ticketing's existing OIDC configuration and **published** Portal → Superadmin → Systems → Connection Details. Confirm discovery's `issuer` matches character for character. |
| Ticketing numeric registry ID | Read-only published `systems` lookup by Ticketing's existing client ID; or the authenticated catalog's `current_system_id` after successful opt-in userinfo. |
| Ticketing OIDC client ID | Existing Ticketing server configuration; compare to the published registry. Client IDs are nonsecret. |
| Ticketing login-start URL | Existing published registry `launch_url`; compare to Ticketing's actual route. |
| Ticketing callback URL | Existing Ticketing `redirect_uri`; confirm exact membership in published registry `redirect_uris`. |
| Destination numeric IDs/names | Fresh live userinfo `authorized_systems`; for an operator inventory, use the published registry lookup below. Do not hardcode a six-system list. |
| Ticketing client secret | Reuse its existing Replit Secret **in place**. Never paste it into this guide, the manifest, chat, logs, or a browser bundle. |

An authorized operator may run this **read-only** query against the published
Portal database, using the existing trusted SQL connection. It selects only
nonsecret registration metadata, with no account or permission exports:

```sql
BEGIN READ ONLY;
SELECT id, name, client_id, launch_url, redirect_uris
FROM systems
ORDER BY id;
ROLLBACK;
```

Find Ticketing by its existing exact client ID and verified project URL, not by
assuming a display name. If missing or mismatched, report the issue to the owner;
do not add/recreate a client, rotate a secret, grant access, or replace production
registrations. Development IDs and records do not establish production values.

Fill the `production` object of `ticketing-switch-system-config.json` with the
verified nonsecret values. `null` means unresolved, not a default. The complete
native dropdown requires all six Ticketing configuration fields for handover
verification. Target IDs are supplied dynamically; a separate static target-ID
setting is unnecessary. The minimum selector link needs only a verified Portal
URL; this package's selector-only preflight also requests the issuer to check
deployment/environment consistency.

Run the copied dependency-free helper in the receiving project:

```sh
node ticketing-switch-system-preflight.mjs production
node ticketing-switch-system-preflight.mjs production --check-remote
```

If using only the central-selector integration:

```sh
node ticketing-switch-system-preflight.mjs production --selector-only
node ticketing-switch-system-preflight.mjs production --selector-only --check-remote
```

The helper defaults to the adjacent JSON file; a custom filename can be supplied
as an additional argument. It makes no HTTP requests unless `--check-remote` is
present. Remote checks perform credential-free GETs, do not follow redirects,
and do not execute frontend JavaScript. They check discovery including the new
scope, deep-link HTML delivery, and the navigation API's unauthenticated JSON
401/no-store response. They cannot verify account access, registry IDs, updated
frontend assets, or a browser OIDC round trip. A private Replit access gate is a
deployment restriction to resolve, not a reason to disable LOS authentication.
The selector-only check probes the specific checked-switch page only if a numeric
Ticketing registry ID has also been supplied; it never substitutes a guessed ID.

## 4. Authentication contract

Three distinct identities must remain separate:

- `systems.id`: positive numeric registry ID used in switch URLs and
  `current_system_id`; maximum `2147483647`.
- `systems.client_id`: `sys_...` string identifying the individual OIDC client.
  It is used at authorization/token endpoints, not in switch page URLs.
- OIDC `sub`: LOS user identity from a validated token. Associate it with its
  exact issuer and the existing local Ticketing user/session, not a query/email
  supplied by the browser.

Portal navigation APIs require an authenticated **Clerk Portal session and a
registered LOS account**. An OIDC access token or Ticketing cookie does not replace
that session. The Portal checks the selected destination's current `system_access`
grant and registered HTTPS URL; there is no superadmin bypass. Listings and launch
responses are `no-store`; unavailable/unauthorized/unsafe destinations return 403,
malformed IDs 400, missing session 401, and unexpected server failures 500.

Userinfo instead accepts the user's LOS **access token**, whose audience is the
issuer's `/oidc/userinfo` endpoint and type is `at+jwt`. LOS verifies ES256
signature, issuer, audience, expiry, and required claims, then checks that the
source client and account still exist and that the source grant remains active.
An invalid/expired/revoked token returns JSON `{ "error": "invalid_token" }`
with HTTP 401 and `WWW-Authenticate: Bearer error="invalid_token"`. The current
handler also uses this response for caught data-source failures: do not assume
every userinfo 401 is merely expiry or retry indefinitely.

Each destination must start its own fresh authorization-code transaction and
complete its own callback. Existing state, nonce, S256 PKCE, exact redirect URI,
client authentication, and ID token signature/issuer/audience/expiry checks remain
mandatory. Do not forward Ticketing tokens, client secrets, or cookies to another
system, share cookies across Replit domains, or broaden Portal CORS. Portal code
continues to enforce cross-site write restrictions on authorization approval.

Successful LOS authentication does not grant a local admin role. Preserve
Ticketing's existing account linking, local permissions, disabled/rejected-user
decisions, password sign-in, and local-session rules. Identity validation uses
the existing OIDC library; do not replace it with manual JWT decoding.

## 5. Optional catalog response: exact wire structure

In Ticketing's existing login-start handler, optionally request:

```text
openid email profile los:systems
```

Only the opt-in scope adds navigation fields to **userinfo**. It does not add
navigation or roles to the ID token, or grant access to another system. Existing
clients can keep their current scopes. Tokens issued before opt-in need a new
authorization transaction to obtain that scope; changing an environment setting
does not change already-issued tokens.

Use the discovered userinfo endpoint from the Ticketing **backend** with an
Authorization bearer header. The response shape is:

```ts
type LosUserinfo = {
  sub: string;
  email?: string;          // only with email scope
  email_verified?: true;  // only with email scope
  name?: string;           // only with profile scope
  authorized_systems?: Array<{
    id: number;           // registry ID, not client ID
    name: string;         // actual registered name
    launchUrl: string;    // actual registered HTTPS login-start address
  }>;
  current_system_id?: number; // source OIDC client's registry ID
};
```

Both navigation fields appear only with `los:systems`. `authorized_systems` is
computed from current grants, ordered by registered name, and can be empty. It
includes the source when its URL is safe and its grant exists. Unsafe URLs are
omitted without rewriting the database. No client ID, secret, callback allowlist,
user roster, or role is included in catalog entries. No numeric example in this
guide should be used as a live ID.

Validate userinfo's `sub` matches the verified ID-token subject associated with
this local session and its pinned issuer. Validate each row's fields; never use
the catalog as a module permission grant. Mark/disable the entry whose `id`
equals `current_system_id`. Prefer a checked Portal switch URL over a cached
`launchUrl` for every selectable destination.

## 6. Exact Ticketing integration work

Ticketing's files and framework are not available here. Inspect its existing
switcher, OIDC start/callback handlers, and session middleware to locate the
touchpoints below; do not invent filenames or rebuild the completed switcher.

### A. Minimum integration, independent of catalog tokens

Connect the existing **Switch System** control to the trusted configured URL:

```js
const selectorUrl = new URL("/switch-system", LOS_PORTAL_URL).href;
// Use <a href={selectorUrl}>Switch System</a> or top-level browser navigation.
```

This opens the central selector directly. It works without requesting the new
scope or storing an additional token. The active LOS browser session supplies
authentication. An expired LOS session triggers sign-in, preserving the switch
route as the return destination. Ticketing's local session alone cannot silently
create a LOS browser session.

### B. Connect Ticketing's existing native dropdown

1. Add `los:systems` to its existing OIDC request scopes. Preserve the issuer,
   client credentials, registered callback, state, nonce, and PKCE implementation.
2. In its validated callback, retain the access token and expiry in a protected
   server-side session/token store tied to that issuer/subject and local session.
   Use the returned `expires_in` of 600 seconds and token-exchange time. If safe
   storage is not already available, use A until it is designed in Ticketing.
3. Implement or reuse a local authenticated `GET /api/los/systems` proxy with
   Ticketing's existing session and disabled-user checks. The browser calls only
   this same-origin endpoint; the backend calls LOS userinfo. Never take a token,
   user ID, email, issuer, or userinfo URL from the browser request.
4. Verify subject/issuer binding and catalog shape. Return only
   `{ authorized_systems, current_system_id }`, with `Cache-Control: no-store`.
   Do not return the access token, ID token, email, or full userinfo response to
   the switcher. If a session/token/scope is missing, return a documented local
   error that the component handles by offering A. This local proxy contract is
   Ticketing-side work; it is not a claim about an existing Ticketing endpoint.
5. Replace only the existing switcher's catalog loader and destination links.
   Fetch on every opening, hide old entries during loading/failure/expiry or
   identity change, render registered names, and exclude/disable the current ID.
   Build each link with the catalog's numeric ID:

```js
function checkedSwitchUrl(portalUrl, id) {
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    throw new Error("Invalid LOS system registry ID");
  }
  return new URL(`/switch-system/${id}`, portalUrl).href;
}
```

The configured Portal URL is trusted server configuration, not a URL taken from
a query, arbitrary Host header, or token. Expose only this nonsecret setting and
the catalog to the browser. Do not use a target's client ID or hardcoded example
number as `id`. Returning through the checked Portal page means the latest grant
and launch URL are verified again when clicked.

### C. Token expiry and secure reauthorization

LOS tokens last **600 seconds**. Codes last **60 seconds**, are single-use, and
require S256 PKCE. LOS currently has **no refresh-token grant**. Never extend a
token's acceptance window or substitute an ID token for a userinfo access token.

On missing/expired tokens, userinfo failure, or absent catalog claims, clear the
menu and offer A. A selected known ID can still use its checked Portal page,
which independently rechecks access; no stale catalog grants permission.

If restoring the native dropdown, re-enter Ticketing's existing login-start flow
in a top-level navigation. If that handler redirects already-authenticated local
users straight to the dashboard, add an explicit reauthorization mode within
Ticketing. Use fresh state/nonce/PKCE, bind the transaction to the initiating
local session, and retain only a validated local return path. Do not guess a
route or parameter name: define it in Ticketing after inspecting its handler.

During token renewal, require the same issuer/subject as the initiating Ticketing
session. A different LOS user must go through an explicit local account-switch
flow; never attach that user's token to another person's session. Preserve the
existing local session deadline. `prompt=none` can return `login_required`; offer
a deliberate continue/sign-in action instead of a redirect loop. Source grant
removal returns `access_denied` at authorization and must remain blocked. Limit
reauthorization retries and handle service failures without showing stale data.

Preserve the existing one-day maximum for LOS-created module sessions. A catalog
token renewal must not convert it to unlimited sliding access. Removing LOS grants
does not automatically terminate previously established module sessions; this
feature does not implement global logout or immediate module-session revocation.

### D. Ticketing as a destination

Verify Ticketing's registered login-start route actually starts LOS authorization
when opened from another system, including when a local Ticketing session already
exists. If it short-circuits that flow, fix only the required Ticketing route logic
after inspection. Preserve local disabled-account and permission checks. Complete
callback validation with the existing OIDC library and establish/rotate the local
session through its current login infrastructure. Do not silently preserve a
session for a different user than the freshly authenticated LOS identity.

## 7. What must be deployed before live testing

This handover performs **no publishing**. When deployment is separately authorized:

1. **LOS backend:** deploy the navigation router/loader, optional userinfo scope
   and catalog claims, discovery update, and access-token verifier. Preserve
   existing environment secrets, issuer, signing keys, registry, and grants.
   There is no new database migration for this feature; existing application
   schema requirements still apply. Do not run a data-copy or registry reseed.
2. **LOS frontend:** deploy the rebuilt React app containing the new routes,
   page, and shared dropdown. Publishing only the backend will not create the
   frontend switch pages; publishing only the frontend will not create the APIs.
3. **LOS published router:** serve the updated frontend on direct requests to
   both switch paths; route `/api/*` to Express, including the existing Clerk
   proxy. Do not let a SPA fallback turn API requests into HTML 200 responses.
   Loading an old `index.html` for every path does not prove the new routes exist
   in its JavaScript bundle. Verify the actual signed-in switch UI in a browser.
4. **Ticketing:** deploy the existing control's integration plus the verified
   `LOS_PORTAL_URL`; for B/C deploy the scope, callback token storage, local
   catalog proxy, and reauthorization handling together. Reauthenticate test
   sessions to obtain newly scoped tokens. Reuse existing credentials in place.
5. **Targets:** verify each existing target login-start/callback already performs
   the required LOS OIDC flow. If corrections or return switchers are needed,
   those belong in HRMS, HSE MS, PH, OPS, or TMS and need their project access
   and separate deployment. Working existing OIDC destinations do not need a
   new registration merely to become reachable from the central selector.

The Portal files currently contain the implementation; the live revision and
route availability are unverified. Deployment commands/hosting rules for Ticketing
cannot be specified from this workspace. Use its existing project workflow.

## 8. Tests and acceptance criteria

Portal checks previously passed: **11 security tests**, **8 Chromium fixture
scenarios**, full typecheck/build, and whitespace checks. Fixture tests do not
authenticate through real Clerk or validate Ticketing's source/callback/hosting.
The Portal build emitted nonfatal source-map and bundle-size warnings.

To rerun in the LOS workspace, not blindly in Ticketing's different repository:

```sh
pnpm run test:system-navigation
pnpm run test:system-navigation-ui
pnpm run typecheck
PORT=5000 BASE_PATH=/ pnpm run build
```

In Ticketing's existing test framework, test the local proxy with a mocked LOS
userinfo response: unauthenticated/disabled local session, missing/expired token,
subject mismatch, absent scope, source denial, service errors, unsafe/malformed
catalogs, and no credential leakage. Test reauthorization with fresh state/nonce/
PKCE, validated local return paths, unchanged local expiry/permissions, and a
different LOS identity. Test the existing dropdown's loading/error/empty states.

After the relevant deployments and verified live configuration, use already
authorized test users; do not change production grants just to run the checks:

- Direct browser load of `/switch-system` and a catalog-provided checked ID works,
  including on refresh. Requests hit the frontend, then the authenticated APIs.
- Ticketing → each granted destination → Ticketing uses the current LOS browser
  session without visiting `/app` or asking for a password while LOS is active.
- A user with a narrower grant set sees only those systems. Users without a
  selected grant stay denied, including after a menu has loaded. Exercise grant
  removal only in a controlled test environment under separate authorization.
- After ten minutes, Ticketing hides stale catalog data and offers the central
  selector or performs controlled reauthorization. An expired LOS session requires
  sign-in and returns to the switch route; no infinite redirect loop occurs.
- Existing destination sessions, disabled users, and identity mismatch remain
  governed by the target's local rules. Browser Back does not repeatedly bounce
  through the checked switch page.
- Existing Ticketing password sign-in, LOS sign-in, local roles, and old clients
  without `los:systems` continue working. No secret/token appears in browser
  storage, navigation URLs, console output, or logs.

## 9. Remaining requirements and stop conditions

Live configuration is **not complete** until the owner supplies or an authorized
operator verifies the published Portal URL, exact issuer, Ticketing numeric ID,
existing client ID, login-start URL, and callback. These are explicitly `null` in
the manifest. This project cannot identify Ticketing's source filenames, framework,
safe session token storage, or current deployment commands without its source.

The full six-system published registry and current frontend/API deployment router
also remain unverified. The native catalog provides runtime IDs when configured;
it must not be replaced by invented static entries. If the published registry or
Ticketing source conflicts with this guide, report the concrete mismatch and
preserve the working integration while it is resolved. No live testing or
deployment recommendation can be completed from development values alone.
