import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
const helpers = app.slice(0, app.indexOf('// Human-friendly label')) + app.slice(app.indexOf('let roleRefreshInFlight'), app.indexOf('function announceChange'));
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
      classList: { add() {}, remove() {} }, innerHTML: '', textContent: '', addEventListener() {}, replaceChildren() {}, setAttribute() {},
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
    urlParams: new URLSearchParams(initial.search), dashData: null, currentUser: null, currentView: null, recoveryLoginUrl: null,
    showLoginView: () => { context.localLoginShown = true; },
    showAuthError: (message) => { context.authError = message; },
    SSO_ERRORS: { deleted: 'Account removed' },
    enterApp: (user) => { context.enteredUser = user; },
    setInterval: () => { context.pollingStarted = true; },
  });
  context.window = { addEventListener() {}, TicketContinuity: {
    request: (...args) => context.fetch(...args),
    paused: false, validate: () => true, stable: update => update(), setDraftCheck() {},
    expire: url => { context.expiredLoginUrl = url; context.expiryCount = (context.expiryCount || 0) + 1; },
  } };
  return { context, redirects, node };
}

test('expired API sessions retain the working document without automatic navigation', async () => {
  const { context, redirects } = browser('/?view=dashboard&job=7');
  context.currentUser = { id: 1 };
  context.currentView = 'dashboard';
  context.fetch = async () => ({ status: 401, ok: false, json: async () => ({ error: 'Not authenticated.', loginUrl }) });
  vm.runInContext(helpers, context);
  await assert.rejects(context.api('/tickets/7'), /Not authenticated/);
  await assert.rejects(context.api('/dashboard'), /Not authenticated/);
  assert.equal(redirects.length, 0);
  assert.equal(context.expiredLoginUrl, loginUrl);
  assert.equal(context.currentUser.id, 1);
  assert.equal(context.currentView, 'dashboard');
});

test('legacy login remains available when SSO is not configured', async () => {
  const { context, redirects } = browser('/');
  context.currentUser = { id: 1 };
  context.fetch = async () => ({ status: 401, ok: false, json: async () => ({ error: 'Not authenticated.' }) });
  vm.runInContext(helpers, context);
  await assert.rejects(context.api('/tickets'), /Not authenticated/);
  assert.equal(context.expiryCount, 1);
  assert.equal(redirects.length, 0);
});

test('Preview password sessions recover through staff login even when SSO is configured', async () => {
  const { context, redirects } = browser('/?login=admin&view=users');
  context.currentUser = { id: 1 };
  context.recoveryLoginUrl = '/?login=admin';
  context.fetch = async () => ({ status: 401, ok: false, json: async () => ({ error: 'Not authenticated.', loginUrl }) });
  vm.runInContext(helpers, context);
  await assert.rejects(context.api('/users'), /Not authenticated/);
  assert.equal(context.expiredLoginUrl, '/?login=admin');
  assert.deepEqual(redirects, []);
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
    context.window.TicketContinuity.expire = () => { resumes++; };
    context.api = async () => { throw Object.assign(new Error('Unavailable'), { status, loginUrl }); };
    vm.runInContext(roleRefresh, context);
    assert.equal(await context.refreshSessionRole(), false);
    assert.equal(resumes, status === 401 ? 1 : 0);
  }
});

test('a completed background renewal cannot resume a logged-out working page', async () => {
  const { context } = browser('/?view=submit');
  context.currentUser = { id: 13, role: 'user' };
  context.api = async () => ({ user: { id: 13, role: 'user' }, renewal: {} });
  let finish;
  context.window.TicketContinuity.renew = () => new Promise(resolve => { finish = resolve; });
  vm.runInContext(roleRefresh, context);
  const refresh = context.refreshSessionRole();
  await new Promise(setImmediate);
  context.currentUser = null;
  finish(true);
  assert.equal(await refresh, false);
  assert.equal(context.currentUser, null);
});

test('ordinary users land on their own Dashboard while retaining submission and tracking tabs', () => {
  const start = app.indexOf('function navFor(role)');
  const end = app.indexOf('const VIEW_PANELS', start);
  const context = vm.createContext({ window: {}, currentUser: { role: 'user', ticketing_access: { mode: 'requester' } } });
  vm.runInContext(readFileSync(new URL('../public/js/modules.js', import.meta.url), 'utf8'), context);
  vm.runInContext(app.slice(start, end), context);
  assert.deepEqual(Array.from(context.navFor('user'), (item) => Array.from(item)),
    [['dashboard', 'Ticket Dashboard'], ['main', 'Main Dashboard'], ['submit', 'Submit a Ticket'], ['mine', 'My Requests'], ['assigned', 'Assigned to Me'], ['notifications', 'Notifications'],
      ['capa-dashboard', 'CAPA Dashboard'], ['capa-register', 'CAPA Register'], ['capa-submit', 'Submit CAPA'], ['capa-actions', 'Action Tracking'],
      ['uauc-dashboard', 'UAUC Dashboard'], ['uauc-register', 'UAUC Register'], ['uauc-submit', 'Submit Observation'], ['uauc-actions', 'Action Tracking']]);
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
  assert.equal(expired.redirects.length, 0);
  assert.equal(expired.context.expiredLoginUrl, loginUrl);

  const denied = browser('/submitted.html?id=7&sso_error=deleted');
  denied.context.fetch = () => assert.fail('a denied callback must not restart polling or SSO');
  vm.runInContext(submitted, denied.context);
  assert.equal(denied.redirects.length, 0);
  assert.equal(denied.context.pollingStarted, undefined);
  assert.match(denied.node('#confirm').innerHTML, /account has been removed/);
  assert.match(denied.node('#confirm').innerHTML, /silent=0/);
  assert.match(denied.node('#confirm').innerHTML, /%2Fsubmitted.html%3Fid%3D7/);
});

test('late ticket results and failures cannot overwrite a newer filter result', async () => {
  const { context, node } = browser('/?view=mine');
  context.currentUser = { id: 1, role: 'user' };
  context.currentView = 'mine';
  context.ticketPage = 999;
  for (const selector of ['#status-filter', '#category-filter', '#ticket-search']) node(selector).value = '';
  const rendered = [];
  node('#tickets').appendChild = item => rendered.push(item);
  context.renderTicket = ticket => ticket.id;
  context.renderPagination = (_selector, paging) => { context.paging = paging; };
  context.el = value => value;
  const pending = [];
  context.api = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
  vm.runInContext(app.slice(app.indexOf('function ticketQuery('), app.indexOf('// Actions that open a note box')), context);
  const old = context.loadTickets();
  const fresh = context.loadTickets();
  pending[1].resolve({ tickets: [{ id: 7 }], pagination: { page: 1 } });
  await fresh;
  pending[0].resolve({ tickets: [], pagination: { page: 999 } });
  await old;
  assert.deepEqual(rendered, [7]);
  assert.equal(context.ticketPage, 1);
  const failing = context.loadTickets();
  const newer = context.loadTickets();
  pending[3].resolve({ tickets: [{ id: 8 }], pagination: { page: 1 } });
  await newer;
  pending[2].reject(new Error('Old network failure'));
  await failing;
  assert.deepEqual(rendered, [7, 8]);
  assert.equal(node('#tickets').innerHTML, '');
  const privileged = context.loadTickets();
  context.currentUser = { id: 1, role: 'user' };
  pending[4].resolve({ tickets: [{ id: 99 }], pagination: { page: 1 } });
  await privileged;
  assert.deepEqual(rendered, [7, 8], 'a new session/role with the same ID cannot receive an old response');
});

test('late dashboard results cannot overwrite current filters or pagination', async () => {
  const { context, node } = browser('/?view=dashboard');
  context.currentUser = { id: 1, role: 'admin' };
  context.registerPage = 999;
  context.logFilter = 'all';
  node('#log-search').value = '';
  context.esc = value => String(value);
  context.fmtDuration = () => '';
  for (const name of ['renderWeeklyChart', 'renderHBars', 'renderCategoryTable', 'renderWorkload', 'renderCompletedLog', 'updateRegisterCounts', 'renderPagination', 'renderJobRecord']) context[name] = () => {};
  const pending = [];
  context.api = () => new Promise(resolve => pending.push(resolve));
  vm.runInContext(app.slice(app.indexOf('let dashboardLoadSequence'), app.indexOf('// Full record of one job')), context);
  const older = context.loadDashboard();
  const fresh = context.loadDashboard();
  pending[1]({ scope: 'all', totals: { total: 8 }, byStatus: [], pagination: { page: 1 } });
  await fresh;
  pending[0]({ scope: 'all', totals: { total: 0 }, byStatus: [], pagination: { page: 999 } });
  await older;
  assert.equal(context.dashData.totals.total, 8);
  assert.equal(context.registerPage, 1);
  const privileged = context.loadDashboard();
  context.currentUser = { id: 1, role: 'user' };
  pending[2]({ scope: 'all', totals: { total: 99 }, byStatus: [], pagination: { page: 1 } });
  await privileged;
  assert.equal(context.dashData.totals.total, 8);
});

test('confirmation page reports a network outage without an unhandled rejection and keeps polling', async () => {
  const { context, node } = browser('/submitted.html?id=7');
  context.fetch = async () => { throw new Error('Simulated network failure'); };
  vm.runInContext(submitted, context);
  await new Promise(setImmediate);
  assert.match(node('#confirm').innerHTML, /temporarily unreachable/);
  assert.equal(context.pollingStarted, true);
});

test('late account and focused-job results cannot restore a previous account or hidden record', async () => {
  const { context, node } = browser('/?view=dashboard');
  context.currentUser = { id: 1, role: 'admin' };
  context.currentView = 'users';
  const pending = [];
  context.api = () => new Promise(resolve => pending.push(resolve));
  vm.runInContext(app.slice(app.indexOf('let usersLoadSequence'), app.indexOf('async function setUserStatus')), context);
  const accounts = context.loadUsers();
  context.currentUser = { id: 1, role: 'user' };
  pending[0]({ users: [{ id: 99, role: 'admin' }] });
  await accounts;
  assert.equal(node('#users').innerHTML, '');
  context.focusJob = 7;
  vm.runInContext(app.slice(app.indexOf('let jobRecordSequence'), app.indexOf('// Horizontal bars with the label')), context);
  const oldJob = context.renderJobRecord();
  context.focusJob = null;
  await context.renderJobRecord();
  pending[1]({ ticket: { id: 7 } });
  pending[2]({ events: [] });
  await oldJob;
  assert.equal(node('#job-record').innerHTML, '');
});

test('inconclusive renewal plus a local 401 never asserts Portal expiry or pauses polling', async () => {
  const { context, redirects } = browser('/?view=users');
  context.currentUser = { id: 13, role: 'admin' };
  let unavailable = 0;
  context.window.TicketContinuity.renew = async () => null;
  context.window.TicketContinuity.verify = async () => ({ status: 401 });
  context.window.TicketContinuity.unavailable = () => unavailable++;
  context.api = async () => { throw Object.assign(new Error('Access expired'), { status: 401, loginUrl, renewal: { recoverable: true } }); };
  vm.runInContext(roleRefresh, context);
  assert.equal(await context.refreshSessionRole(), false);
  assert.equal(context.expiryCount, undefined);
  assert.equal(context.window.TicketContinuity.paused, false);
  assert.equal(unavailable, 1);
  assert.deepEqual(redirects, []);
});

test('concurrent guard-rejected writes share recovery and retry once; unrelated 401/403 writes never replay', async () => {
  for (const [status, code, expectedWrites] of [[401, 'SESSION_AUTH_REQUIRED', 8], [401, undefined, 4], [403, undefined, 4]]) {
    const { context } = browser('/?view=submit');
    context.currentUser = { id: 13, role: 'user' };
    let reads = 0, writes = 0;
    context.fetch = async (url) => {
      if (url === '/api/auth/me') {
        reads++; await new Promise(setImmediate);
        return { status: 200, ok: true, json: async () => ({ user: context.currentUser }) };
      }
      writes++;
      const failed = writes <= 4;
      return { status: failed ? status : 200, ok: !failed, json: async () => failed ? { code, error: 'Denied' } : { saved: true } };
    };
    vm.runInContext(helpers, context);
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => context.api('/tickets', { method: 'POST', body: { title: 'Retained intent' } })));
    assert.equal(writes, expectedWrites);
    assert.equal(reads, status === 401 ? 1 : 0);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, code ? 4 : 0);
  }
});

test('confirmation page does not mistake blocked silent authorization for an invalid LOS session', async () => {
  const { context } = browser('/submitted.html?id=7');
  let notices = 0;
  context.window.TicketContinuity.userId = 13;
  context.window.TicketContinuity.verify = async () => ({ status: 401, renewal: { recoverable: true } });
  context.window.TicketContinuity.renew = async () => null;
  context.window.TicketContinuity.unavailable = () => notices++;
  context.fetch = async () => ({ status: 401, json: async () => ({ loginUrl }) });
  vm.runInContext(submitted, context);
  await new Promise(setImmediate);
  assert.equal(notices, 1);
  assert.equal(context.expiryCount, undefined);
});
