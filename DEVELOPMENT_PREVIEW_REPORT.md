# Ticketing Development Preview configuration and verification

The local Preview startup is corrected and isolated from production. **Real LOS
development sign-in remains blocked until a separate development client is
registered and its credentials are supplied.** The actual Preview now presents
registration instructions instead of automatically entering a rejected production
OIDC flow. It does not grant unauthenticated access to the Ticketing interface.
Nothing was published and no production settings or business records were changed.

## Confirmed root cause

The running Preview used the production issuer and production client
`sys_mUacQLKEZ_-WfXLl`, with no explicit callback override. The existing callback
resolver correctly derives a development callback from the Preview hostname.
That produced this combination:

- Issuer: `https://lenog-operating-system.replit.app/api`
- Client: the existing production Ticketing client
- Callback: `https://bbc80bf9-4fe9-4041-9f5d-72ce300bed29-00-o6poojdbij8a.sisko.replit.dev/api/auth/lenog/callback`

A public authorization-entry check reproduced HTTP **400** and the exact message:
“This sign-in request did not come from a system registered with Lenog.” The same
client and otherwise valid OIDC parameters with the published callback returned
HTTP **303**, continuing to Portal authorization. This confirms a client/callback
registration mismatch, rather than a styling error, missing frontend or blocked
application port. The validation checks did not exchange a code, send a client
secret, create a Portal registration or authenticate a real user.

The published callback remains unchanged:
`https://lenogticketingsys.replit.app/api/auth/lenog/callback`.

## Startup and storage findings

Port **5000**, its external port-80 mapping and the actual `.replit.dev` hostname
were already reachable. The old Start App command ran the ordinary server with
inherited production-style SSO settings and PostgreSQL configuration. Its
`DATABASE_URL` was inherited without independent proof that its target was safe
for destructive development testing; no such safety assumption is made now.
The extra historical port mappings were not the cause and were left unchanged.

Start App now runs `exec node scripts/start-development.js`, and `npm run dev`
runs the same launcher. It imports the existing server directly, so the main Node
process continues to own normal shutdown handling. The public Replit origin uses
port 5000 internally. Local loopback development/tests may use an explicitly
configured loopback port.

The launcher:

- Refuses published/production runtimes.
- Reads only `DEV_SSO_ISSUER`, `DEV_SSO_CLIENT_ID` and `DEV_SSO_CLIENT_SECRET` for
  development OIDC. It refuses an inherited production client ID/secret and never
  falls back to production credentials.
- Pins the callback to `DEV_APP_ORIGIN`, or the platform's `REPLIT_DEV_DOMAIN` when
  no override is provided. It never derives the canonical development callback
  from an arbitrary browser Host header and rejects the known published Ticketing
  origin as a development origin.
- Uses only `data/development/ticketing.db`, a separate SQLite database supported
  by the existing application. Production PostgreSQL connections, database paths,
  identity settings, session secrets, backup targets and TLS-disable overrides
  are removed from the application environment.
- Generates a private random development session key, stored in the ignored
  development directory with owner-only permissions and retained across restarts.
  It creates no demo accounts, passwords or automatic administrator grants.
- Keeps all existing API permissions and OIDC state, nonce, PKCE and identity
  validation. Missing/incomplete development credentials leave protected APIs
  unauthenticated and show a public configuration screen containing no secrets.
- Keeps development storage and its key out of Git and publishing. The existing
  `.replitignore` already excludes `data/`.

Development SQLite mirrors the application API and UI, not the PostgreSQL storage
engine or production records. Production-specific persistence and crash/redeploy
behavior remains covered by the isolated PostgreSQL release tests. Use a full
browser tab for Preview authentication: this change does not weaken the existing
framing policy or SameSite cookie policy to make an embedded editor frame bypass
LOS/browser restrictions.

## Frontend and functional parity

There is no alternate authenticated development frontend. Once properly signed
in, the launcher serves the existing `public/index.html`, app code, sidebar,
dashboard, forms, navigation, attachment UI, CSS, Inter font and theme code.
No production frontend components, spacing, CSS or typography were redesigned.

Public asset downloads from the **actual Replit Preview and actual published
Ticketing origin** were byte-for-byte identical for:

- `/css/styles.css`
- `/js/shell.js`
- `/js/theme.js`
- `/js/app.js`
- `/fonts/InterVariable.woff2`

The actual Preview was browser-tested at **1440 × 900** and **390 × 900**. Its
configuration screen was corrected to wrap the long callback URL on mobile; the
final check found no horizontal overflow or JavaScript errors. Screenshots and
asset hashes are in `generated-artifacts/development-preview/`.

The registered development fixture uses the real launcher, real application and
OIDC client with a temporary signed mock issuer. It verifies the authenticated
interface, responsive widths, theme switching, ticket submission, PNG upload,
comments, administrator acknowledgement/start/completion/closure/reopening,
ordinary-user denial of administrator APIs, dashboard totals and persistence after
workflow restart. Its throwaway local TLS certificate is trusted through a
fixture CA; the development launcher does not disable TLS verification.

**Remaining visual verification:** an authenticated actual-LOS Preview versus
Live screenshot comparison cannot be completed before the development registration
and authorized test accounts exist. Public asset equality establishes code/style
parity, not proof of a real LOS account's role-specific dashboard or live data.
Development data and locally assigned test roles will intentionally differ from
production data and roles.

## Required LOS registration

A LOS administrator must create a **separate development/staging application** in
the separate Portal project. Prefer the development/staging Portal environment.
If a development client must be created in the production Portal registry, that
production-setting change requires the user's approval and was not performed.
Do not append development callbacks to the working production client or rotate
its secret as a workaround.

| Registration field | Exact development value |
| --- | --- |
| Suggested system name | Ticketing Development Preview |
| Login start or launch URL | `https://bbc80bf9-4fe9-4041-9f5d-72ce300bed29-00-o6poojdbij8a.sisko.replit.dev/api/auth/lenog/login` |
| Registered redirect URI | `https://bbc80bf9-4fe9-4041-9f5d-72ce300bed29-00-o6poojdbij8a.sisko.replit.dev/api/auth/lenog/callback` |
| Allowed origin, if the Portal registration requires one | `https://bbc80bf9-4fe9-4041-9f5d-72ce300bed29-00-o6poojdbij8a.sisko.replit.dev` |
| Client ID and secret | Newly issued development client credentials, distinct from production |
| Flow | Authorization code with S256 PKCE; preserve the Portal's supported client authentication |
| Scopes | `openid email profile`; the existing client adds `los:systems` only when advertised |
| Accounts and grants | Explicitly authorized development test accounts with a grant to this development system |

Use exact URLs, without wildcard origins or redirects. The application performs
code exchange and UserInfo calls server-side; no new browser CORS exception is
needed simply to make this integration work. Do not guess additional Clerk or
Portal allowlists: change them only if that Portal's documented configuration
requires it. If the workspace hostname changes, register that new exact callback
or pin an administrator-approved stable staging origin.

## Actions required from the user

1. Obtain the separate registration above from the LOS development/staging
   administrator. Its issuer must be the exact issuer returned by that environment's
   OIDC discovery; old handover development URLs are not assumed current.
2. Add these **development** Replit Secrets, without changing the existing
   production `SSO_*`, database or session settings:

   ```text
   DEV_SSO_ISSUER=<exact development or approved staging issuer>
   DEV_SSO_CLIENT_ID=<separate development client ID>
   DEV_SSO_CLIENT_SECRET=<separate development client secret>
   ```

   `DEV_APP_ORIGIN` is optional when using the current `REPLIT_DEV_DOMAIN`. The
   `.env.development.example` file documents these names and is not automatically
   loaded. Do not paste secrets into reports, Git or browser code.
3. Restart **Start App**, open Preview in a full tab and sign in with a granted
   development LOS account. Assign staff/admin test roles only through authorized
   administration of the isolated development database; no role is copied or
   automatically elevated from a production account.
4. Complete actual-LOS acceptance: sign-in, reauthorization, Switch System grants
   and same-viewport role-matched screenshots versus Live. Do not use live tickets
   for development mutations.

## Test results

- `npm run test:release`: **68 passed, 0 failed, 0 skipped**. This includes the
  new development tests and existing authentication, permissions, attachments,
  persistence, PostgreSQL, navigation, browser and theme suites.
- Focused development/isolation run: **4 passed, 0 failed, 0 skipped**.
- Actual public Preview: HTTP 200 setup screen; protected ticket API HTTP 401;
  no automatic production Portal navigation; no JavaScript errors; mobile overflow
  false after the configuration-text correction.
- Actual Preview restart: same private session key; `/healthz` HTTP 200; ticket API
  still HTTP 401 before development registration.
- Registered development fixture: authenticated ticket, comment, attachment and
  session persist after restarting the exact development launcher. User/admin
  authorization and ticket lifecycle assertions pass.
- Production `.replit` deployment section is byte-for-byte unchanged from HEAD.
  The production startup script, callback resolver, OIDC configuration, database
  settings and permissions are unchanged. `git diff --check` passed.

Evidence:

- `generated-artifacts/development-preview/registration-matrix.json`
- `generated-artifacts/development-preview/actual-preview-browser.json`
- `generated-artifacts/development-preview/actual-preview-desktop.png`
- `generated-artifacts/development-preview/actual-preview-mobile.png`
- `generated-artifacts/development-preview/los-unregistered-callback.png`
- `generated-artifacts/development-preview/development-tests.tap`
- `generated-artifacts/development-preview/release-tests.tap`
