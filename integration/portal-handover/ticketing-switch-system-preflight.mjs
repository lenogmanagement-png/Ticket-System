#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Standalone, dependency-free, read-only check. Never reads Replit Secrets,
// connects to databases, sends credentials, follows redirects, or publishes.
const args = process.argv.slice(2);
const selected = args.find(arg => arg === "production" || arg === "development") || "production";
const selectorOnly = args.includes("--selector-only");
const checkRemote = args.includes("--check-remote");
const configPath = args.find(arg => !arg.startsWith("--") && arg !== "production" && arg !== "development") ||
  fileURLToPath(new URL("./ticketing-switch-system-config.json", import.meta.url));

function httpsUrl(value, field, { root = false, issuer = false, allowQuery = false } = {}) {
  if (typeof value !== "string" || !value) throw new Error(`${selected}.${field} is unresolved. Obtain it using the handover guide; do not substitute development values.`);
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || (!allowQuery && url.search) ||
      /[\u0000-\u0020\u007f]/.test(value)) throw new Error(`${selected}.${field} must be a trusted HTTPS URL without credentials, query, fragment, or whitespace.`);
  if (root && url.pathname !== "/") throw new Error(`${selected}.${field} must be the root Portal application URL, without /api or /switch-system.`);
  if (issuer && (url.pathname !== "/api" || value.endsWith("/"))) throw new Error(`${selected}.${field} must match the existing LOS issuer ending in /api, with no trailing slash. Report any other value rather than changing an existing integration.`);
  return url;
}

async function remote(url) {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10000), headers: { Accept: "application/json, text/html" } });
  return response;
}

try {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const settings = config[selected];
  if (!settings) throw new Error(`Missing ${selected} configuration.`);
  const required = selectorOnly ? ["portalUrl", "oidcIssuer"] : [
    "portalUrl", "oidcIssuer", "ticketingRegistryId", "ticketingOidcClientId", "ticketingLoginStartUrl", "ticketingRedirectUri",
  ];
  const missing = required.filter(key => settings[key] === null || settings[key] === undefined || settings[key] === "");
  if (missing.length) throw new Error(`Unresolved ${selected} configuration: ${missing.join(", ")}. See handoff-ticketing-switch-system.md section 3.`);
  const portal = httpsUrl(settings.portalUrl, "portalUrl", { root: true }).origin;
  httpsUrl(settings.oidcIssuer, "oidcIssuer", { issuer: true });
  if (!selectorOnly) {
    if (!Number.isInteger(settings.ticketingRegistryId) || settings.ticketingRegistryId < 1 || settings.ticketingRegistryId > 2147483647) throw new Error("Ticketing registry ID must be the verified positive PostgreSQL integer ID.");
    if (typeof settings.ticketingOidcClientId !== "string" || !settings.ticketingOidcClientId.startsWith("sys_")) throw new Error("Use the exact existing Ticketing client ID, not its numeric registry ID.");
    httpsUrl(settings.ticketingLoginStartUrl, "ticketingLoginStartUrl", { allowQuery: true });
    // Registered callbacks may legitimately have a query; preserve exact text.
    const callback = new URL(settings.ticketingRedirectUri);
    if (callback.protocol !== "https:" || callback.username || callback.password || callback.hash || /[\u0000-\u0020\u007f]/.test(settings.ticketingRedirectUri)) throw new Error("Ticketing callback must be its exact existing registered HTTPS URL.");
  }
  console.log(`Configuration shape checked for ${selected}; values still require registry/operator verification.`);
  console.log(`LOS_PORTAL_URL=${portal}`);
  console.log(`Selector: ${portal}/switch-system`);
  console.log(`Discovery: ${settings.oidcIssuer}/.well-known/openid-configuration`);
  if (checkRemote) {
    const discovery = await remote(`${settings.oidcIssuer}/.well-known/openid-configuration`);
    if (discovery.status !== 200 || !discovery.headers.get("content-type")?.includes("application/json")) throw new Error(`Discovery is not JSON 200 (status ${discovery.status}); check deployment routing or Replit access gates.`);
    const metadata = await discovery.json();
    if (metadata.issuer !== settings.oidcIssuer) throw new Error("Discovery issuer differs from the pinned existing issuer; stop and resolve the environment mismatch.");
    if (!metadata.scopes_supported?.includes("los:systems")) throw new Error("Discovery does not advertise los:systems; the new Portal backend is not verified deployed.");
    for (const [key, suffix] of Object.entries({ authorization_endpoint: "/oidc/authorize", token_endpoint: "/oidc/token", userinfo_endpoint: "/oidc/userinfo", jwks_uri: "/sso/jwks.json" })) {
      if (metadata[key] !== `${settings.oidcIssuer}${suffix}`) throw new Error(`Unexpected ${key}; compare with the actual Portal deployment instead of guessing.`);
    }
    const pageRoutes = ["/switch-system"];
    if (Number.isInteger(settings.ticketingRegistryId) && settings.ticketingRegistryId > 0) {
      pageRoutes.push(`/switch-system/${settings.ticketingRegistryId}`);
    }
    for (const route of pageRoutes) {
      const page = await remote(`${portal}${route}`);
      if (page.status !== 200 || !page.headers.get("content-type")?.includes("text/html")) throw new Error(`Frontend deep link ${route} is not HTML 200 (status ${page.status}); verify SPA routing.`);
      // Read only the HTML; JavaScript is not executed and HTML 200 does not
      // prove that the returned SPA assets contain the new switch component.
      await page.body?.cancel();
    }
    const api = await remote(`${portal}/api/navigation/systems`);
    if (api.status !== 401 || api.headers.get("cache-control") !== "no-store" || !api.headers.get("content-type")?.includes("application/json")) throw new Error(`Unauthenticated navigation API did not return JSON 401/no-store (status ${api.status}); verify backend routing or access gates.`);
    const error = await api.json();
    if (typeof error.error !== "string") throw new Error("Unexpected navigation API error payload.");
    console.log("Public discovery, SPA delivery, and unauthenticated API boundary checked. No authenticated request was made.");
    console.log("HTML delivery does not prove updated frontend assets, Ticketing identity/registry IDs, access grants, or a working OIDC round trip; complete the browser checks in the guide.");
  }
} catch (error) {
  // Do not dump request headers, environment variables, or arbitrary server bodies.
  const message = error instanceof SyntaxError ? "Invalid JSON; configuration or response contents were not printed." :
    error instanceof Error ? error.message : "Unable to complete checks";
  console.error(`Preflight stopped: ${message}`);
  process.exitCode = 1;
}
