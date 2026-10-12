import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
const helpers = app.slice(0, app.indexOf('// Human-friendly label'));
const bootstrap = app.slice(app.indexOf('(async function init()'));
const submitted = readFileSync(new URL('../public/js/submitted.js', import.meta.url), 'utf8');
const loginUrl = '/api/auth/lenog/login?silent=1';

// Execute the shipped browser code with only DOM/network/navigation boundaries
// stubbed. No server, production credentials, or workspace database is involved.
function browser(path) {
  const initial = new URL(path, 'https://ticketing.example');
  const redirects = [];
  const nodes = new Map();
  const location = {
    href: initial.href, origin: initial.origin, pathname: initial.pathname,
    search: initial.search, replace: (target) => redirects.push(target),
  };
  const node = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, {
      classList: { add() {}, remove() {} }, innerHTML: '', textContent: '',
    });
    return nodes.get(selector);
  };
  const context = vm.createContext({
    URL, URLSearchParams, FormData, location, $: node,
    document: { querySelector: node, getElementById: (id) => node(`#${id}`) },
    history: { replaceState: (_state, _title, path) => {
      const next = new URL(path, location.origin);
      Object.assign(location, { href: next.href, pathname: next.pathname, search: next.search });
    } },
    urlParams: new URLSearchParams(initial.search), currentUser: null, currentView: null,
    showLoginView: () => { context.localLoginShown = true; },
    showAuthError: (message) => { context.authError = message; },
    SSO_ERRORS: { deleted: 'Account removed' },
    enterApp: (user) => { context.enteredUser = user; },
    setInterval: () => { context.pollingStarted = true; },
  });
  return { context, redirects, node };
}

test('expired API sessions automatically reuse Portal sign-in and preserve the current view', async () => {
  const { context, redirects } = browser('/?view=dashboard&job=7');
  context.currentUser = { id: 1 };
  context.currentView = 'dashboard';
  context.fetch = async () => ({ status: 401, ok: false, json: async () => ({ error: 'Not authenticated.', loginUrl }) });
  vm.runInContext(helpers, context);
  await assert.rejects(context.api('/tickets/7'), /Not authenticated/);
  await assert.rejects(context.api('/dashboard'), /Not authenticated/);
  assert.equal(redirects.length, 1, 'concurrent polling failures start only one browser navigation');
  const target = new URL(redirects[0], context.location.origin);
  assert.equal(target.pathname, '/api/auth/lenog/login');
  assert.equal(target.searchParams.get('silent'), '1');
  assert.equal(target.searchParams.get('returnTo'), '/?view=dashboard&job=7');
});

test('legacy login remains available when SSO is not configured', async () => {
  const { context, redirects } = browser('/');
  context.currentUser = { id: 1 };
  context.fetch = async () => ({ status: 401, ok: false, json: async () => ({ error: 'Not authenticated.' }) });
  vm.runInContext(helpers, context);
  await assert.rejects(context.api('/tickets'), /Not authenticated/);
  assert.equal(context.localLoginShown, true);
  assert.equal(redirects.length, 0);
});

const roleRefresh = app.slice(app.indexOf('let roleRefreshInFlight'), app.indexOf('function announceChange()'));
test('open pages refresh Admin navigation after promotion without a new login', async () => {
  const { context } = browser('/?view=dashboard');
  context.currentUser = { id: 13, role: 'user' };
  let enters = 0;
  context.enterApp = async user => { context.currentUser = user; enters++; };
  context.api = async path => {
    assert.equal(path, '/auth/me');
    return { user: { id: 13, role: 'admin' } };
  };
  vm.runInContext(roleRefresh, context);
  assert.equal(await context.refreshSessionRole(), true);
  assert.equal(context.currentUser.role, 'admin');
  assert.equal(enters, 1);
  assert.equal(await context.refreshSessionRole(), true);
  assert.equal(enters, 1, 'unchanged roles leave the current form and view intact');
});

test('role refresh shares concurrent requests and cannot restore a logged-out account', async () => {
  const { context } = browser('/');
  context.currentUser = { id: 13, role: 'user' };
  let resolve;
  let calls = 0;
  context.api = () => { calls++; return new Promise(done => { resolve = done; }); };
  context.enterApp = () => assert.fail('a late role response must not restore a logged-out account');
  vm.runInContext(roleRefresh, context);
  const first = context.refreshSessionRole();
  const second = context.refreshSessionRole();
  assert.equal(calls, 1);
  context.currentUser = null;
  resolve({ user: { id: 13, role: 'admin' } });
  assert.equal(await first, false);
  assert.equal(await second, false);
});

test('role refresh handles expired authentication and Portal outages', async () => {
  for (const status of [401, 503]) {
    const { context } = browser('/');
    context.currentUser = { id: 13, role: 'user' };
    let resumes = 0;
    context.resumePortalLogin = () => { resumes++; };
    context.api = async () => { throw Object.assign(new Error('Unavailable'), { status, loginUrl }); };
    vm.runInContext(roleRefresh, context);
    assert.equal(await context.refreshSessionRole(), false);
    assert.equal(resumes, status === 401 ? 1 : 0);
  }
});

test('ordinary users land on their own Dashboard while retaining submission and tracking tabs', () => {
  const start = app.indexOf('function navFor(role)');
  const end = app.indexOf('const VIEW_PANELS', start);
  const context = vm.createContext({});
  vm.runInContext(app.slice(start, end), context);
  assert.deepEqual(Array.from(context.navFor('user'), (item) => Array.from(item)),
    [['dashboard', 'Dashboard'], ['submit', 'Submit a ticket'], ['mine', 'My requests']]);
  assert.ok(!context.navFor('user').some(([view]) => view === 'users'));
});

test('bootstrap renews stale sessions but does not loop after SSO errors or override staff recovery', async () => {
  for (const [path, automatic] of [['/?view=mine', true], ['/?view=mine&sso_error=deleted', false], ['/?login=admin', false]]) {
    const { context, redirects, node } = browser(path);
    context.api = async () => { throw Object.assign(new Error('Not authenticated.'), { status: 401, loginUrl }); };
    vm.runInContext(helpers.slice(helpers.indexOf('let portalLoginStarted')), context);
    await vm.runInContext(bootstrap, context);
    assert.equal(redirects.length, automatic ? 1 : 0, path);
    const retry = new URL(node('#lenog-login').href, context.location.origin);
    assert.equal(retry.searchParams.get('silent'), '0');
    assert.equal(retry.searchParams.get('returnTo'), path.includes('view=mine') ? '/?view=mine' : '/');
    if (path.includes('sso_error')) {
      assert.equal(context.authError, 'Account removed');
      assert.equal(context.location.search, '?view=mine');
    }
    if (path.includes('login=admin')) assert.equal(node('#staff-login').open, true);
  }
});

test('bootstrap reports a Portal outage without triggering a fresh login', async () => {
  const { context, redirects } = browser('/');
  context.api = async () => { throw Object.assign(new Error('LENOG Portal is temporarily unavailable.'), { status: 503 }); };
  vm.runInContext(helpers.slice(helpers.indexOf('let portalLoginStarted')), context);
  await vm.runInContext(bootstrap, context);
  assert.equal(context.authError, 'LENOG Portal is temporarily unavailable.');
  assert.equal(redirects.length, 0);
});

test('ticket confirmation expiry preserves the ticket URL, and access failures stop polling', async () => {
  const expired = browser('/submitted.html?id=7');
  expired.context.fetch = async () => ({ status: 401, json: async () => ({ loginUrl }) });
  vm.runInContext(submitted, expired.context);
  await new Promise(setImmediate);
  assert.equal(expired.redirects.length, 1);
  const redirect = new URL(expired.redirects[0], expired.context.location.origin);
  assert.equal(redirect.searchParams.get('returnTo'), '/submitted.html?id=7');

  const denied = browser('/submitted.html?id=7&sso_error=deleted');
  denied.context.fetch = () => assert.fail('a denied callback must not restart polling or SSO');
  vm.runInContext(submitted, denied.context);
  assert.equal(denied.redirects.length, 0);
  assert.equal(denied.context.pollingStarted, undefined);
  assert.match(denied.node('#confirm').innerHTML, /account has been removed/);
  assert.match(denied.node('#confirm').innerHTML, /silent=0/);
  assert.match(denied.node('#confirm').innerHTML, /%2Fsubmitted.html%3Fid%3D7/);
});
