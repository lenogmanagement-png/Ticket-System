---
name: Publish readiness and SSO
description: Why automatic LENOG sign-in must not turn publishing readiness into an external OIDC request.
---

Keep the unauthenticated publishing readiness response fast and independent of the LENOG identity provider. Browser navigation can initiate automatic SSO after receiving a successful HTML response.

**Why:** Publishing followed the root route's HTTP redirects into OIDC. The resulting authorization request used an internal loopback callback origin and received errors, blocking promotion even though package installation, image creation, and application startup succeeded.

**How to apply:** When changing initial navigation, verify that an unauthenticated HTTP request to `/` with SSO configured returns 200 without a Location header or external identity-provider work. Separately verify that browser sign-in preserves the requested page.
