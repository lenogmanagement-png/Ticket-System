// ---------- tiny helpers ----------
const $ = (sel) => document.querySelector(sel);
const el = (html) => {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstChild;
};
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );

async function api(path, { method = 'GET', body, headers = {}, signal, retryAuth = true } = {}) {
  if (window.TicketContinuity?.paused && path !== '/auth/me') throw new Error('Sign in to continue. Your work is retained.');
  const isForm = body instanceof FormData;
  const res = await window.TicketContinuity.request(`/api${path}`, {
    method,
    cache: 'no-store',
    signal,
    headers: { ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  // Reuse Portal authorization when a Ticketing session expires mid-visit.
  if (res.status === 401 && currentUser && retryAuth && !path.startsWith('/auth/')) {
    // Only the authentication guard guarantees that a write never reached its
    // handler. Other write failures may have committed and must not be replayed.
    const restored = await refreshSessionRole();
    if (restored && (method === 'GET' || data.code === 'SESSION_AUTH_REQUIRED')) return api(path, { method, body, headers, signal, retryAuth: false });
  }
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, code: data.code, loginUrl: data.loginUrl, renewal: data.renewal, integration: data.integration });
  return data;
}

let portalLoginStarted = false;
function resumePortalLogin(loginUrl) {
  if (portalLoginStarted) return;
  portalLoginStarted = true;
  const target = new URL(location.href);
  if (currentView) target.searchParams.set('view', currentView);
  target.searchParams.delete('sso_error');
  target.searchParams.delete('login');
  const url = new URL(loginUrl, location.origin);
  url.searchParams.set('returnTo', target.pathname + target.search);
  location.replace(url.pathname + url.search);
}

// Human-friendly label for each lifecycle action.
const ACTION_LABELS = {
  acknowledge: 'Acknowledge',
  start: 'Mark in progress',
  complete: 'Mark completed',
  close: 'Close',
  reopen: 'Reopen',
};

let currentUser = null;
let recoveryLoginUrl = null;

// The 'personnel' role is shown to people as "management".
const ROLE_LABELS = { user: 'User', personnel: 'Management', admin: 'Admin' };
const roleLabel = (r) => ROLE_LABELS[r] || r;

// ---------- auth view ----------
function showAuthError(msg) {
  $('#auth-success').classList.add('hidden');
  const e = $('#auth-error');
  e.textContent = msg;
  e.classList.remove('hidden');
}

// Local login is for admins and management. Users enter through Lenog SSO.
function showAuthForm() {
  $('#login-form').classList.remove('hidden');
  $('#auth-error').classList.add('hidden');
  $('#auth-success').classList.add('hidden');
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    const result = await api('/auth/login', {
      method: 'POST',
      body: { email: f.email.value, password: f.password.value, portal: 'admin' },
    });
    recoveryLoginUrl = result.recoveryLoginUrl;
    f.reset();
    if (urlParams.get('resume') === '1') {
      location.replace('/auth-resumed.html');
      return;
    }
    const identity = await api('/auth/me');
    enterApp(identity.user);
  } catch (err) {
    showAuthError(err.message);
  }
});

// ---------- app view ----------
function showLoginView() {
  currentUser = null;
  currentView = null;
  showAuthForm();
  $('#app-view').classList.add('hidden');
  $('#auth-view').classList.remove('hidden');
}

let pendingSubmissionKey = null;
$('#ticket-form').addEventListener('input', () => { pendingSubmissionKey = null; });
$('#ticket-form').addEventListener('change', () => { pendingSubmissionKey = null; });

$('#ticket-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const errEl = $('#ticket-error');
  errEl.classList.add('hidden');
  $('#ticket-success').classList.add('hidden');
  const file = f.elements.attachment.files[0];
  const attachmentError = AttachmentUI.errorFor(file);
  if (attachmentError) {
    errEl.textContent = attachmentError;
    errEl.classList.remove('hidden');
    return;
  }
  const body = new FormData(f);
  pendingSubmissionKey ||= crypto.randomUUID();
  if (!file) body.delete('attachment');
  const submitButton = f.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  const tab = openPendingTab('Submitting your inquiry…');
  try {
    const { ticket, routing_warning, submission_mode } = await api('/tickets', {
      method: 'POST',
      body,
      headers: { 'Idempotency-Key': pendingSubmissionKey },
    });
    pendingSubmissionKey = null;
    f.reset();
    SystemRouting.preview();
    const ok = $('#ticket-success');
    const trackIn = { admin: 'Tickets', personnel: 'All tickets' }[currentUser.role] || 'My requests';
    ok.textContent = `✓ Ticket #${ticket.id} submitted. Track it under "${trackIn}".`;
    if (submission_mode === 'admin_triage') ok.textContent += ' Your ticket will be reviewed by an Admin.';
    if (routing_warning) ok.textContent += ` Saved in Admin Triage. ${routing_warning}`;
    ok.classList.remove('hidden');
    announceChange();
    sendTab(tab, `/submitted.html?id=${ticket.id}`, `Ticket #${ticket.id} is in the system.`, 'View confirmation');
  } catch (err) {
    if (tab) tab.close();
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  } finally {
    submitButton.disabled = false;
  }
});

// ---------- new-tab pages ----------
// Browsers only allow window.open() during the click/submit itself, so the tab is
// opened immediately and pointed at its page once the server has saved the change.
function openPendingTab(message) {
  const tab = window.open('', '_blank');
  if (tab) {
    tab.document.title = message;
    tab.document.body.innerHTML = `<p style="font-family:sans-serif;padding:2rem;color:#34514a">${esc(message)}</p>`;
  }
  return tab;
}

// Navigate the pending tab; if the browser blocked it, show a link instead.
function sendTab(tab, url, message, linkLabel) {
  if (tab && !tab.closed) {
    tab.location.href = url;
    return;
  }
  const n = $('#notice');
  n.innerHTML = `${esc(message)} <a href="${esc(url)}" target="_blank" rel="noopener">${esc(linkLabel)} ↗</a>
    <button class="notice-close" aria-label="Dismiss">×</button>`;
  n.querySelector('.notice-close').addEventListener('click', () => n.classList.add('hidden'));
  n.classList.remove('hidden');
}

// ---------- live updates ----------
// Any change made in one tab tells the other open tabs to refresh; open
// dashboards and ticket lists also re-poll the server so changes made by other people appear.
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('ticketing') : null;
let roleRefreshInFlight = null;
function refreshSessionRole() {
  if (!currentUser) return Promise.resolve(false);
  if (roleRefreshInFlight) return roleRefreshInFlight;
  const previous = currentUser;
  roleRefreshInFlight = (async () => {
    try {
      const { user, renewal } = await api('/auth/me');
      window.TicketContinuity.observe?.(renewal);
      // A late response must not undo a logout or a newer sign-in.
      if (currentUser !== previous) return false;
      if (!window.TicketContinuity.validate(user)) { window.CapaViews?.suspend(); return false; }
      if (user.id !== previous.id || user.role !== previous.role || JSON.stringify(user.ticketing_access) !== JSON.stringify(previous.ticketing_access)) await enterApp(user);
      const renewingUser = currentUser;
      const renewed = await window.TicketContinuity.renew?.(renewal);
      if (renewed === false) return false;
      return currentUser === renewingUser && !window.TicketContinuity.paused;
    } catch (error) {
      if (currentUser !== previous) return false;
      if (error.status === 401) {
        if (error.renewal?.recoverable) {
          const renewed = await window.TicketContinuity.renew(error.renewal);
          if (currentUser !== previous) return false;
          if (renewed) return true;
          // Another local 401 proves only that the access session is expired.
          // It cannot prove that the authoritative Portal session is invalid.
          if (renewed === null) {
            try{const current=await window.TicketContinuity.verify();
              if(current.status===200)return window.TicketContinuity.validate(current.user);
            }catch{return false;}
            window.TicketContinuity.unavailable?.(recoveryLoginUrl || error.loginUrl);
            return false;
          }
        }
        window.TicketContinuity.expire(recoveryLoginUrl || error.loginUrl);
        window.CapaViews?.suspend();
      }
      return false;
    } finally {
      roleRefreshInFlight = null;
    }
  })();
  return roleRefreshInFlight;
}
function announceChange() {
  if (channel) channel.postMessage('changed');
}
let viewRefreshInFlight = null, liveTimer, liveFailures = 0;
function refreshCurrentView() {
  if (viewRefreshInFlight) return viewRefreshInFlight;
  viewRefreshInFlight = (async () => {
    if (!currentUser || document.hidden || !navigator.onLine || !await refreshSessionRole()) return false;
    const view = currentView;
    await refreshPendingBadge();
    if (currentView !== view) return true;
    if (view === 'dashboard') return (await loadDashboard({ background: true })) !== false;
    if (view === 'mine' || view === 'tickets' || view === 'assigned') {
      await loadTickets(true);
      await Promise.all([...document.querySelectorAll('.comments-panel:not(.hidden)')].map(panel => panel.refreshComments()));
    } else if (view === 'users' && !document.querySelector('.account-delete-confirmation, .focal-editor[open]')) await loadUsers();
    else if (window.CapaViews.supports(view)) await window.CapaViews.refresh();
    return true;
  })().catch(() => false).finally(() => { viewRefreshInFlight = null; });
  return viewRefreshInFlight;
}
function scheduleLiveUpdate(delay = 20000) {
  clearTimeout(liveTimer);
  if (document.hidden || !navigator.onLine) return;
  liveTimer = setTimeout(async () => {
    if (window.TicketContinuity.paused) { scheduleLiveUpdate(120000); return; }
    const success = await refreshCurrentView();
    liveFailures = success ? 0 : Math.min(liveFailures + 1, 3);
    scheduleLiveUpdate(Math.min(120000, 20000 * 2 ** liveFailures));
  }, delay);
}
function resumeLiveUpdates() {
  if (document.hidden || !navigator.onLine) return;
  liveFailures = 0; scheduleLiveUpdate(150);
}
if (channel) channel.onmessage = async event => {
  if (event.data === 'session-resumed' && !await refreshSessionRole()) return;
  resumeLiveUpdates();
};
window.addEventListener('ticketing-session-resumed', resumeLiveUpdates);
scheduleLiveUpdate();
window.addEventListener('online', resumeLiveUpdates);
window.addEventListener('offline', () => clearTimeout(liveTimer));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(liveTimer);
  else resumeLiveUpdates();
});

let ticketPage = 1;
let registerPage = 1;
let searchTimer;
$('#ticket-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { ticketPage = 1; loadTickets(); }, 250);
});
$('#status-filter').addEventListener('change', () => { ticketPage = 1; loadTickets(); });
$('#category-filter').addEventListener('change', () => { ticketPage = 1; loadTickets(); });
$('#include-removed').addEventListener('change', () => { ticketPage = 1; loadTickets(); });

// ---------- navigation ----------
// Users get their own dashboard, submission, and requests; personnel/admin get the ticket
// record and dashboard (admins also manage users). The first tab is the landing page.
// Management (role 'personnel'): dashboard, ticket handling, and submitting.
function navFor(role) {
  const views = window.LENOGModules.viewsFor(role, currentUser).map(view => [view.id, view.label]);
  // Preserve the existing role-specific landing page and all Ticketing bookmarks.
  const landing = role === 'admin' ? 'tickets' : 'dashboard';
  return [views.find(([view]) => view === landing), ...views.filter(([view]) => view !== landing)];
}

const VIEW_PANELS = { submit: '#submit-view', mine: '#list-view', tickets: '#list-view', dashboard: '#dashboard-view', users: '#users-view', assigned: '#list-view', 'system-categories': '#system-categories-view', notifications: '#notifications-view' };
let currentView = null;
let renderedListView = null;
const commentDrafts = new Map();
window.TicketContinuity.setDraftCheck(() => [...commentDrafts.values()].some(Boolean) || window.CapaViews?.hasDrafts());

function renderNav() {
  TicketingShell.renderNavigation(currentUser, showView);
}

// Deep links: /?view=dashboard&job=8 opens the dashboard with job #8's record on top.
const urlParams = new URLSearchParams(location.search);
let focusJob = Number(urlParams.get('job')) || null;

function showView(view) {
  if (view === 'assigned' && currentUser?.ticketing_access?.mode === 'system_focal') view = 'tickets';
  const allowed = navFor(currentUser.role).map(([v]) => v);
  if (!allowed.includes(view) || (view === 'users' && currentUser.role !== 'admin')) view = allowed[0];

  window.CapaViews.unmount();
  currentView = view;
  window.TicketResolutionUI?.setActive(view);
  window.TicketUrgent?.prepareList(view);
  const target = new URL(location.href);
  target.searchParams.set('view', view);
  if (!['tickets', 'mine', 'assigned'].includes(view)) {
    target.searchParams.delete('ticket');
    target.searchParams.delete('from');
  }
  history.replaceState(history.state, '', target.pathname + target.search);
  TicketingShell.setActive(view, view === 'tickets' && currentUser.ticketing_access?.mode === 'system_focal'
    ? window.LENOGModules.systemTicketsLabel(currentUser) : undefined);
  Object.values(VIEW_PANELS).forEach((sel) => $(sel).classList.add('hidden'));
  $('#information-view').classList.add('hidden');
  $('#information-view').classList.toggle('dashboard-page', view === 'capa-dashboard' || view === 'uauc-dashboard');
  if (VIEW_PANELS[view]) $(VIEW_PANELS[view]).classList.remove('hidden');
  else {
    if (window.CapaViews.supports(view)) {
      const user = currentUser;
      window.CapaViews.mount($('#information-view'), { view, api, userId: user.id, navigate: showView, isCurrent: () => currentUser === user && currentView === view });
    } else {
      TicketingShell.renderInformation(view, showView, currentUser);
      if (view === 'uauc-dashboard') window.LENOGDashboard?.placeholder($('#information-view'));
    }
    $('#information-view').classList.remove('hidden');
  }

  if (view === 'dashboard') {
    const saved = history.state?.registerReturn;
    if (saved?.userId === currentUser.id) {
      clearTimeout(registerSearchTimer);
      registerPage = saved.page;
      logFilter = saved.filter;
      $('#log-search').value = saved.search;
      document.querySelectorAll('#log-filter button').forEach(button => button.classList.toggle('active', button.dataset.filter === logFilter));
    }
    loadDashboard().then(() => {
      if (currentView !== 'dashboard' || saved?.userId !== currentUser.id) return;
      document.getElementById(`log-row-${saved.ticket}`)?.focus({ preventScroll: true });
      window.scrollTo(saved.x, saved.y);
      $('#completed-log').scrollLeft = saved.tableX;
    });
  }
  else if (view === 'submit') SystemRouting.loadOptions().catch(() => {});
  else if (view === 'system-categories') SystemRouting.loadAdmin();
  else if (view === 'notifications') SystemRouting.loadNotifications();
  else if (view === 'users') loadUsers();
  else if (view === 'mine' || view === 'tickets' || view === 'assigned') {
    $('#list-title').textContent =
      view === 'assigned' ? 'Assigned to me' : view === 'mine' ? 'My requests' : currentUser.ticketing_access?.mode === 'system_focal' ? window.LENOGModules.systemTicketsLabel(currentUser) : currentUser.role === 'personnel' ? 'All tickets' : 'Tickets';
    $('#ticket-scope-note').classList.toggle('hidden', currentUser.ticketing_access?.mode !== 'system_focal');
    $('#ticket-scope-note').textContent = currentUser.ticketing_access?.mode === 'system_focal' ? 'System Focal: ' + currentUser.ticketing_access.systems.map(s => s.name).join(', ') + '. All tickets in these systems are included, regardless of submitter or historical assignee.' : '';
    $('#readonly-note').classList.add('hidden');
    const background = renderedListView === view && $('#tickets').children.length > 0;
    renderedListView = view;
    loadTickets(background);
  }
}

// Category/priority dropdowns are refreshed from the server's option list; the
// options written in index.html are the fallback if that request fails.
let optionsLoaded = false;
async function loadOptions() {
  await SystemRouting.loadOptions();
  if (optionsLoaded) return;
  const { categories, priorities, departments } = await api('/dashboard/options');
  if (departments) {
    document.querySelectorAll('.department-options').forEach((sel) => {
      const selected = sel.value;
      sel.innerHTML =
        '<option value="" disabled selected>Select department</option>' +
        departments.map((d) => `<option>${esc(d)}</option>`).join('');
      if ([...sel.options].some(option => option.value === selected)) sel.value = selected;
    });
  }
  document.querySelectorAll('.category-options').forEach((sel) => {
    const first = sel.dataset.all
      ? `<option value="">${esc(sel.dataset.all)}</option>`
      : sel.dataset.placeholder
        ? `<option value="" disabled selected>${esc(sel.dataset.placeholder)}</option>`
        : '';
    const selected = sel.value;
    sel.innerHTML = first + categories.map((c) => `<option>${esc(c)}</option>`).join('');
    if ([...sel.options].some(option => option.value === selected)) sel.value = selected;
  });
  document.querySelectorAll('.priority-options').forEach((sel) => {
    const selected = sel.value;
    sel.innerHTML = priorities
      .map((p) => `<option ${p === 'Medium' ? 'selected' : ''}>${esc(p)}</option>`)
      .join('');
    if ([...sel.options].some(option => option.value === selected)) sel.value = selected;
  });
  optionsLoaded = true;
}

async function enterApp(user) {
  const previousView = currentView;
  const previousUser = currentUser;
  const changedAccess = !previousUser || previousUser.id !== user.id || previousUser.role !== user.role
    || JSON.stringify(previousUser.ticketing_access) !== JSON.stringify(user.ticketing_access);
  if (changedAccess) {
    ++ticketLoadSequence; ++selectedTicketSequence; ++dashboardLoadSequence;
    renderedListView = null; dashData = null; dashboardNeedsRender = true; commentDrafts.clear();
    for (const selector of ['#tickets','#ticket-pinned-records','#selected-ticket-content','#job-record','#completed-log','#kpis',
      '#ticket-status-chart','#ticket-status-table','#ticket-category-chart','#ticket-category-table','#ticket-priority-chart',
      '#urgent-tickets-content','#weekly-chart','#weekly-table','#performance-chart','#performance-legend','#performance-interpretation']) $(selector)?.replaceChildren();
    $('#weekly-summary').hidden = true;
    $('#ticket-report-preview').close();
    $('#report-content').replaceChildren();
  }
  window.TicketContinuity.remember(user);
  currentUser = user;
  if (user.role !== 'admin') {
    userDirectory = [];
    ['#pending-users', '#users', '#rejected-users'].forEach(selector => $(selector).replaceChildren());
  }
  SystemRouting.resetPrivateViews();
  $('#routing-queue-filter').classList.toggle('hidden', !user.ticketing_access?.can_manage_categories);
  if (!user.ticketing_access?.can_manage_categories) $('#routing-queue-filter').value = '';
  $('#retained-records-control').classList.toggle('hidden', !user.ticketing_access?.can_manage_categories);
  if (!user.ticketing_access?.can_manage_categories) $('#include-removed').checked = false;
  $('#auth-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  $('#ticket-attachment-field').classList.remove('hidden');
  $('#ticket-attachment-help').textContent = 'One JPEG or PNG image only, maximum 5 MB. Image preview available below.';
  const attachmentInput = $('#ticket-form [name="attachment"]');
  attachmentInput.disabled = false;
  if (!previousView) {
    attachmentInput.value = '';
    attachmentInput.dispatchEvent(new Event('change', { bubbles: true }));
  }
  $('#ticket-success').classList.add('hidden');
  renderNav();
  try {
    await loadOptions();
  } catch {
    /* form still works with server defaults */
  }
  if (currentUser !== user) return;
  const departmentSelect = $('#ticket-form [name="department"]');
  const match = Array.from(departmentSelect.options).find((option) => option.value.toLowerCase() === (user.department || '').toLowerCase());
  if (match && !previousView && !departmentSelect.value) {
    Array.from(departmentSelect.options).forEach((option) => { option.defaultSelected = option === match; });
    departmentSelect.value = match.value;
  }
  // An options response arriving late must not navigate away from work the
  // user opened while authentication was completing.
  if (currentView === previousView) showView(previousView || urlParams.get('view'));
  refreshPendingBadge();
}

function ticketQuery(paged = true) {
  const params = new URLSearchParams();
  if (currentUser.ticketing_access?.can_manage_categories && $('#include-removed').checked) params.set('include_removed', '1');
  if (currentView === 'mine') params.set('mine', '1');
  if (currentView === 'assigned') params.set('assigned', '1');
  if ($('#system-category-filter').value) params.set('system_category', $('#system-category-filter').value);
  if (currentUser.ticketing_access?.can_manage_categories && $('#routing-queue-filter').value) params.set('queue', $('#routing-queue-filter').value);
  const status = $('#status-filter').value;
  const category = $('#category-filter').value;
  const q = $('#ticket-search').value.trim();
  if (status) params.set('status', status);
  if (category) params.set('category', category);
  if (q) params.set('q', q);
  if (currentView === 'tickets' || window.TicketUrgent?.monitoringView(currentView)) {
    params.set('monitor', '1');
    params.set('sort', $('#ticket-sort').value);
    if ($('#resolution-filter').value) params.set('resolution', $('#resolution-filter').value);
  }
  window.TicketUrgent?.applyListQuery(params);
  if (paged) params.set('page', ticketPage);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

let ticketLoadSequence = 0;
async function loadTickets(background = false) {
  if (new URLSearchParams(location.search).has('ticket')) return loadSelectedTicket(background);
  ++selectedTicketSequence;
  $('#selected-ticket').hidden = true;
  $('#selected-ticket-content').replaceChildren();
  const sequence = ++ticketLoadSequence;
  const user = currentUser;
  const params = new URLSearchParams(ticketQuery());
  const monitoring = params.get('monitor') === '1';
  const allStatuses = !params.has('status') && !monitoring;
  // The all-status queue includes historical records beyond the API's default
  // first page. Keep the API bounded and collect every matching page instead.
  if (allStatuses) {
    params.set('page', '1');
    params.set('limit', '100');
  }
  const q = `?${params}`;
  const view = currentView;
  $('#export-tickets').href = `/api/tickets/export.csv${ticketQuery(false)}`;
  const container = $('#tickets');
  container.setAttribute?.('aria-busy', 'true');
  try {
    const { tickets, pagination, monitoring: metadata } = await api(`/tickets${q}`);
    if (sequence !== ticketLoadSequence || currentUser !== user || currentView !== view) return;
    if (allStatuses) {
      for (let page = 2; page <= pagination.pages; page++) {
        params.set('page', String(page));
        const next = await api(`/tickets?${params}`);
        if (sequence !== ticketLoadSequence || currentUser !== user || currentView !== view) return;
        tickets.push(...next.tickets);
      }
      // Present the complete queue using the existing count/pagination UI.
      Object.assign(pagination, { page: 1, pages: 1, limit: pagination.total });
    }
    if (metadata) window.TicketResolutionUI?.options(metadata.categories);
    window.TicketResolutionUI?.clearError();
    let outside = [];
    if (background) {
      const returnedIds = new Set(tickets.map(ticket => String(ticket.id)));
      // An open/read ticket can leave the filter or page after a status update.
      // Revalidate it individually through the same permission-checked API.
      const retained = [...container.querySelectorAll('.ticket'), ...(monitoring ? $('#ticket-pinned-records').querySelectorAll('.ticket') : [])].filter(node => {
        if (returnedIds.has(node.dataset.ticketId)) return false;
        const rect = node.getBoundingClientRect();
        return node.querySelector('.note-box:not(.hidden), .history:not(.hidden), .comments-panel:not(.hidden), .routing-reassign[open]')
          || (!monitoring && rect.bottom > 0 && rect.top < innerHeight);
      });
      const updates = await Promise.allSettled(retained.map(node => api(`/tickets/${node.dataset.ticketId}`)));
      if (sequence !== ticketLoadSequence || currentUser !== user || currentView !== view) return;
      for (const [index, update] of updates.entries()) {
        if (update.status === 'fulfilled') {
          if (monitoring) outside.push(update.value.ticket); else tickets.push(update.value.ticket);
        } else if (monitoring && ![401, 403, 404].includes(update.reason?.status)) {
          // Keep already-visible drafts during a transient outage; denied records are removed.
          outside.push(JSON.parse(retained[index].ticketSnapshot));
          window.TicketResolutionUI?.error('Open ticket context could not be refreshed. Its last loaded data and unsaved work are retained.');
        }
      }
    }
    ticketPage = pagination.page;
    renderPagination('#ticket-pages', pagination, (page) => { ticketPage = page; loadTickets(); });
    if (monitoring && background) {
      window.TicketContinuity.stable(() => window.TicketResolutionUI.reconcile(container, tickets, outside));
      return;
    }
    if (background) {
      window.TicketContinuity.stable(() => {
      const incoming = new Map(tickets.map(ticket => [String(ticket.id), ticket]));
      const present = new Set();
      container.querySelectorAll('.ticket').forEach(node => {
        present.add(node.dataset.ticketId);
        const ticket = incoming.get(node.dataset.ticketId);
        if (!ticket) return; // Keep the record being read even if it leaves this page.
        // Preserve open editors/history, otherwise reconcile changed records in place.
        if (!node.querySelector('.note-box:not(.hidden), .history:not(.hidden), .comments-panel:not(.hidden), .routing-reassign[open]') && node.ticketSnapshot !== JSON.stringify(ticket)) {
          node.replaceWith(renderTicket(ticket));
          return;
        }
        const badge = node.querySelector('.ticket-top > .badge');
        badge.textContent = ticket.status;
        badge.className = 'badge ' + ticket.status.replace(/\s+/g, '');
      });
      tickets.filter(ticket => !present.has(String(ticket.id))).forEach(ticket => {
        container.querySelector('.empty')?.remove();
        // Insert new arrivals in ticket-number order without moving cards that
        // contain an open editor, comment draft or history panel.
        const before = [...container.querySelectorAll('.ticket')]
          .find(node => Number(node.dataset.ticketId) < Number(ticket.id));
        container.insertBefore(renderTicket(ticket), before || null);
      });
      });
      return;
    }
    window.TicketResolutionUI?.clearPinned();
    container.innerHTML = '';
    if (!tickets.length) {
      container.appendChild(el('<p class="empty">No tickets match.</p>'));
      return;
    }
    tickets.forEach((t) => container.appendChild(renderTicket(t)));
  } catch (err) {
    if (sequence !== ticketLoadSequence || currentUser !== user || currentView !== view) return;
    if (monitoring && err.status !== 401) {
      window.TicketResolutionUI?.error(err.message);
      if (!background) $('#ticket-pages').replaceChildren();
    }
    if (background || err.status === 401 || window.TicketContinuity?.paused) return;
    container.innerHTML = '';
    container.appendChild(el(`<p class="error">${esc(err.message)}</p>`));
  } finally {
    if (sequence === ticketLoadSequence) container.setAttribute?.('aria-busy', 'false');
  }
}

// Register links use the database ID, independently of queue filters or pagination.
let selectedTicketSequence = 0;
function openRegisterTicket(id) {
  if (currentView !== 'dashboard') return; // Ignore repeated activation.
  clearTimeout(registerSearchTimer);
  const saved = { userId: currentUser.id, page: registerPage, filter: logFilter,
    search: $('#log-search').value, x: scrollX, y: scrollY,
    tableX: $('#completed-log').scrollLeft, ticket: id };
  history.replaceState({ ...history.state, registerReturn: saved }, '', location.href);
  const target = new URL(location.href);
  target.searchParams.set('view', currentUser.role === 'user' ? 'mine' : 'tickets');
  target.searchParams.set('ticket', id);
  target.searchParams.set('from', 'register');
  target.searchParams.delete('job');
  history.pushState({ registerReturn: saved, registerTicket: true }, '', target.pathname + target.search);
  showView(target.searchParams.get('view'));
  $('#selected-ticket').focus({ preventScroll: true });
  $('#selected-ticket').scrollIntoView({ block: 'start' });
}
$('#back-to-register').addEventListener('click', () => {
  if (history.state?.registerTicket) history.back();
  else showView('dashboard');
});
window.addEventListener('popstate', () => {
  if (currentUser) showView(new URLSearchParams(location.search).get('view'));
});
async function loadSelectedTicket(background) {
  const sequence = ++selectedTicketSequence, user = currentUser, view = currentView;
  ++ticketLoadSequence; // An older list response must not replace selected details.
  const id = new URLSearchParams(location.search).get('ticket');
  const section = $('#selected-ticket'), content = $('#selected-ticket-content');
  const isCurrent = () => sequence === selectedTicketSequence && user === currentUser && view === currentView
    && new URLSearchParams(location.search).get('ticket') === id;
  section.hidden = false;
  $('#ticket-pages').replaceChildren();
  $('#tickets').replaceChildren();
  window.TicketResolutionUI?.clearPinned();
  if (!background) content.innerHTML = '<p role="status">Loading ticket…</p>';
  try {
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw Object.assign(new Error('Invalid ticket link.'), { status: 400 });
    const { ticket } = await api(`/tickets/${id}`);
    if (!isCurrent()) return;
    let node = content.querySelector('.ticket');
    if (!background || !node || node.ticketSnapshot !== JSON.stringify(ticket) && !node.querySelector('.note-box:not(.hidden), .comments-panel textarea:focus, .routing-reassign[open]')) {
      node = renderTicket(ticket);
      content.replaceChildren(node);
      node.querySelector('.history-toggle').click();
      node.querySelector('.comments-panel').classList.remove('hidden');
      node.querySelector('.comments-toggle').setAttribute('aria-expanded', 'true');
      await node.querySelector('.comments-panel').refreshComments();
    }
  } catch (error) {
    if (!isCurrent()) return;
    if (background && ![400, 401, 403, 404].includes(error.status)) return;
    const message = [403, 404].includes(error.status)
      ? 'This ticket is no longer available or you do not have permission to view it.' : error.message;
    content.innerHTML = `<p class="error" role="alert">${esc(message)}</p>`;
  }
}

// Actions that open a note box before being sent. "complete" stores the note
// as the job's resolution record.
const NOTE_PROMPTS = {
  complete: 'What was done? (resolution note — recorded on the dashboard)',
  reopen: 'Why is this being reopened? (optional)',
  close: 'Closing note (optional)',
};

function renderTicket(t) {
  const badgeClass = t.status.replace(/\s+/g, ''); // "In Progress" -> "InProgress"
  const assigned = t.assigned_to_name ? `Assigned: ${esc(t.assigned_to_name)}` : esc(t.assignment_preview || 'Unassigned / Admin Triage');
  const completion = t.completed_at && (!(currentView === 'tickets' || window.TicketUrgent?.monitoringView(currentView)) || ['Done', 'Closed'].includes(t.status))
    ? `<div class="resolution">
         <strong>✓ Completed</strong> ${esc((currentView === 'tickets' || window.TicketUrgent?.monitoringView(currentView)) ? t.resolution_monitor?.resolved_at || 'Unverified historical completion date' : fmtDate(t.completed_at))}${
           t.completed_by_name ? ` by ${esc(t.completed_by_name)}` : ''
         }
         ${t.resolution_note ? `<div class="resolution-note">${esc(t.resolution_note)}</div>` : ''}
       </div>`
    : '';
  const node = el(`
    <div class="ticket">
      <div class="ticket-top">
        <div>
          <p class="ticket-title">#${t.id} · ${esc(t.title)}${t.removed ? ' · Removed by an administrator' : ''}</p>
          <div class="chips">
            ${t.department ? `<span class="chip">🏢 ${esc(t.department)}</span>` : ''}
            ${t.location ? `<span class="chip">📍 ${esc(t.location)}</span>` : ''}
            <span class="chip">${esc(t.category)}</span>
            ${t.system_category_name ? `<span class="chip">${esc(t.system_category_name)}</span>` : '<span class="chip">System not classified (historical)</span>'}
            <span class="chip prio-${esc(t.priority)}">${esc(t.priority)} priority</span>
          </div>
        </div>
        <span class="badge ${badgeClass}">${esc(t.status)}</span>
      </div>
      <p class="ticket-desc">${esc(t.description)}</p>
      ${t.attachment ? AttachmentUI.html(t.attachment) : ''}
      ${completion}
      ${(currentView === 'tickets' || window.TicketUrgent?.monitoringView(currentView)) ? window.TicketResolutionUI?.html(t) || '' : ''}
      <div class="ticket-meta">
        <span>By ${esc(t.created_by_name)}</span>
        <span>${assigned}</span>
        <span>Submitted ${esc((currentView === 'tickets' || window.TicketUrgent?.monitoringView(currentView)) ? t.resolution_monitor?.requested_at || 'Unavailable' : fmtDate(t.created_at))}</span>
        <span>Updated ${esc((currentView === 'tickets' || window.TicketUrgent?.monitoringView(currentView)) ? t.resolution_monitor?.updated_at_malaysia || 'Unavailable' : fmtDate(t.updated_at))}</span>
      </div>
      <div class="ticket-actions"></div>
      <p class="ticket-action-feedback hidden" role="status" aria-live="polite"></p>
      <div class="note-box hidden">
        <textarea rows="2"></textarea>
        <div class="note-actions">
          <button class="btn small primary note-confirm">Confirm</button>
          <button class="btn small ghost note-cancel">Cancel</button>
        </div>
      </div>
      <div class="history hidden"></div>
      <section class="comments-panel hidden" aria-label="Ticket comments">
        <h3>Comments</h3>
        <div class="comments-list" aria-live="polite"></div>
        <form class="comment-form">
          <label>Add a comment<textarea name="body" rows="3" maxlength="5000" required placeholder="Ask a question or share an update"></textarea></label>
          <button type="submit" class="btn small primary">Send comment</button>
          <p class="comment-error error hidden" role="alert"></p>
        </form>
      </section>
    </div>
  `);

  node.dataset.ticketId = t.id;
  node.ticketSnapshot = JSON.stringify(t);
  if (currentUser.ticketing_access?.can_manage_categories && !t.removed) SystemRouting.addReassignment(node, t);
  const actionsEl = node.querySelector('.ticket-actions');
  const noteBox = node.querySelector('.note-box');
  const noteInput = noteBox.querySelector('textarea');
  let pendingAction = null;

  let actionInFlight = false;
  const feedback = node.querySelector('.ticket-action-feedback');
  const actionError = error => {
    feedback.textContent = `Could not save the ticket. ${error.message}`;
    feedback.classList.remove('hidden');
    feedback.classList.add('error');
  };
  async function send(action, note) {
    if (actionInFlight) return;
    actionInFlight = true;
    const user = currentUser, view = currentView;
    const controls = [...node.querySelectorAll('.ticket-actions button, .note-box button, .note-box textarea')];
    const disabled = controls.map(control => control.disabled);
    controls.forEach(control => { control.disabled = true; });
    node.setAttribute('aria-busy', 'true');
    feedback.textContent = 'Saving ticket…';
    feedback.classList.remove('hidden', 'error');
    try {
      const { ticket } = await api(`/tickets/${t.id}/${action}`, { method: 'POST', body: note ? { note } : {} });
      // The response is sent after COMMIT. Never show a new status before it.
      if (currentUser !== user) return;
      if (node.isConnected && currentView === view) {
        const replacement = renderTicket(ticket);
        const historyOpen = !node.querySelector('.history').classList.contains('hidden');
        const commentsOpen = !node.querySelector('.comments-panel').classList.contains('hidden');
        node.replaceWith(replacement);
        if (historyOpen) replacement.querySelector('.history-toggle').click();
        if (commentsOpen) replacement.querySelector('.comments-toggle').click();
        replacement.querySelector('.ticket-action-feedback').textContent = `Saved: ${ticket.status}.`;
        replacement.querySelector('.ticket-action-feedback').classList.remove('hidden');
        // Reconcile counts, sorting, and filter membership in the background.
        // Selected details already have the complete response and need no refetch.
        if (!new URLSearchParams(location.search).has('ticket')) loadTickets(true);
      }
      const notice = $('#notice');
      notice.replaceChildren(document.createTextNode(`Ticket #${ticket.id} saved: ${ticket.status}. `));
      const dismiss = el('<button class="notice-close" aria-label="Dismiss">×</button>');
      dismiss.addEventListener('click', () => notice.classList.add('hidden'));
      notice.append(dismiss);
      notice.classList.remove('hidden');
      announceChange();
    } finally {
      actionInFlight = false;
      node.removeAttribute('aria-busy');
      controls.forEach((control, index) => { control.disabled = disabled[index]; });
    }
  }

  t.actions.forEach((action) => {
    const btn = el(
      `<button class="btn small ${action === 'close' ? 'primary' : ''}">${ACTION_LABELS[action] || action}</button>`
    );
    btn.addEventListener('click', async () => {
      if (actionInFlight) return;
      if (NOTE_PROMPTS[action]) {
        pendingAction = action;
        noteInput.placeholder = NOTE_PROMPTS[action];
        noteInput.value = '';
        noteBox.querySelector('.note-confirm').textContent = ACTION_LABELS[action];
        noteBox.classList.remove('hidden');
        noteInput.focus();
        return;
      }
      try { await send(action); } catch (error) { actionError(error); }
    });
    actionsEl.appendChild(btn);
  });

  noteBox.querySelector('.note-cancel').addEventListener('click', () => {
    if (actionInFlight) return;
    noteBox.classList.add('hidden');
    pendingAction = null;
  });
  noteBox.querySelector('.note-confirm').addEventListener('click', async () => {
    if (actionInFlight || !pendingAction) return;
    try { await send(pendingAction, noteInput.value.trim()); } catch (error) { actionError(error); }
  });

  // Activity history, fetched on demand.
  const historyEl = node.querySelector('.history');
  const histBtn = el('<button class="btn small ghost history-toggle">History</button>');
  histBtn.addEventListener('click', async () => {
    if (!historyEl.classList.contains('hidden')) {
      historyEl.classList.add('hidden');
      return;
    }
    try {
      const { events } = await api(`/tickets/${t.id}/history`);
      historyEl.innerHTML = timelineHtml(events);
      historyEl.classList.remove('hidden');
    } catch (err) {
      alert(err.message);
    }
  });
  actionsEl.appendChild(histBtn);

  const panel = node.querySelector('.comments-panel');
  const draftKey = `${currentUser.id}:${t.id}`;
  const draftInput = panel.querySelector('textarea');
  draftInput.value = commentDrafts.get(draftKey) || '';
  draftInput.addEventListener('input', () => commentDrafts.set(draftKey, draftInput.value));
  if (t.removed) panel.querySelector('.comment-form').classList.add('hidden');
  const commentsButton = el(`<button class="btn small ghost comments-toggle" aria-expanded="false">Comments (${t.comment_count || 0})</button>`);
  const commentError = panel.querySelector('.comment-error');
  let commentsRequest = null;
  panel.refreshComments = async (force = false) => {
    if (commentsRequest) {
      await commentsRequest;
      if (!force) return;
    }
    const request = (async () => {
    try {
      const { comments } = await api(`/tickets/${t.id}/comments`);
      panel.querySelector('.comments-list').innerHTML = comments.length ? comments.map((comment) => `
        <article class="ticket-comment">
          <p><strong>${esc(comment.author_name)}</strong> · ${esc(roleLabel(comment.author_role))} · ${esc(fmtDate(comment.created_at))}</p>
          <div class="comment-body">${esc(comment.body)}</div>
        </article>`).join('') : '<p class="muted">No comments yet.</p>';
      commentsButton.textContent = `Comments (${comments.length})`;
      commentError.classList.add('hidden');
    } catch (error) {
      commentError.textContent = error.message;
      commentError.classList.remove('hidden');
    }
    })();
    commentsRequest = request;
    try { await request; } finally { if (commentsRequest === request) commentsRequest = null; }
  };
  commentsButton.addEventListener('click', () => {
    const isOpen = panel.classList.toggle('hidden') === false;
    commentsButton.setAttribute('aria-expanded', String(isOpen));
    if (isOpen) panel.refreshComments();
  });
  panel.querySelector('.comment-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector('button');
    const submitted = form.elements.body.value;
    button.disabled = true;
    try {
      await api(`/tickets/${t.id}/comments`, { method: 'POST', body: { body: submitted } });
      if (form.elements.body.value === submitted) { form.reset(); commentDrafts.delete(draftKey); }
      await panel.refreshComments(true);
      announceChange();
    } catch (error) {
      commentError.textContent = error.message;
      commentError.classList.remove('hidden');
    } finally { button.disabled = false; }
  });
  actionsEl.appendChild(commentsButton);

  if (currentUser.ticketing_access?.can_manage_categories && !t.removed) {
    const removeButton = el('<button class="btn small ghost danger">Remove ticket</button>');
    removeButton.addEventListener('click', async () => {
      const reason = prompt(`Reason for removing ticket #${t.id}? Its record and history will be retained.`);
      if (!reason?.trim() || !confirm(`Remove ticket #${t.id} from the dashboard?`)) return;
      removeButton.disabled = true;
      try {
        await api(`/tickets/${t.id}`, { method: 'DELETE', body: { confirm: true, reason } });
        await loadTickets();
        announceChange();
      } catch (error) {
        alert(error.message);
        removeButton.disabled = false;
      }
    });
    actionsEl.appendChild(removeButton);
  }

  return node;
}

function timelineHtml(events) {
  return `<ol class="timeline">${events
    .map(
      (ev) => `<li>
        <span class="tl-when">${esc(fmtDate(ev.created_at))}</span>
        <span><strong>${esc(ev.actor_name || 'Someone')}</strong> ${esc(EVENT_VERBS[ev.action] || ev.action)}
          ${ev.from_status ? `<span class="muted">(${esc(ev.from_status)} → ${esc(ev.to_status)})</span>` : ''}
          ${ev.note ? `<div class="tl-note">${esc(ev.note)}</div>` : ''}
        </span>
      </li>`
    )
    .join('')}</ol>`;
}

const EVENT_VERBS = {
  submit: 'submitted the ticket',
  assignment: 'changed the assignment',
  acknowledge: 'acknowledged it',
  start: 'marked it in progress',
  complete: 'marked it completed',
  close: 'closed it',
  reopen: 'reopened it',
  comment: 'added a comment',
  admin_delete: 'removed the ticket from the dashboard',
};

// SQLite stores "YYYY-MM-DD HH:MM:SS" in UTC; show it in the viewer's local time.
function fmtDate(s) {
  if (!s) return '';
  const d = new Date(s.replace(' ', 'T') + 'Z');
  if (isNaN(d)) return s;
  return d.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function fmtDuration(hours) {
  if (hours === null || hours === undefined) return '—';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  if (hours < 48) return `${hours.toFixed(1)} h`;
  return `${(hours / 24).toFixed(1)} days`;
}

// ---------- admin: users ----------
// Admins see a count of sign-ups waiting for approval on the "Manage users" tab.
function setPendingCount(n) {
  const badge = $('#pending-badge');
  if (badge) {
    badge.textContent = n;
    badge.classList.toggle('hidden', !n);
  }
  const pill = $('#pending-count');
  pill.textContent = n;
  pill.classList.toggle('hidden', !n);
}

async function refreshPendingBadge() {
  if (!currentUser || currentUser.role !== 'admin') return;
  try {
    const { users } = await api('/users');
    setPendingCount(users.filter((u) => u.status === 'pending').length);
  } catch {
    /* badge is a convenience; ignore failures */
  }
}

let usersLoadSequence = 0, userDirectory = [], focalCategories = [], canManageFocals = false;
$('#user-directory-search').addEventListener('input', renderUserDirectory);
$('#user-directory-role').addEventListener('change', renderUserDirectory);
async function loadUsers() {
  if (currentUser?.role !== 'admin' || currentView !== 'users') return;
  const sequence = ++usersLoadSequence;
  const user = currentUser;
  try {
    const { users, focal_categories = [], can_manage_focals = false, focal_setup } = await api('/users');
    if (sequence !== usersLoadSequence || currentUser !== user || currentUser?.role !== 'admin' || currentView !== 'users') return;
    userDirectory = users;
    focalCategories = focal_categories;
    canManageFocals = can_manage_focals;
    const status = $('#focal-assignment-status');
    if (status) status.textContent = canManageFocals
      ? 'Assign systems: find an active employee below, expand Ticketing systems, choose Primary or Backup for one or more systems, then Save systems. Use Not assigned to revoke access.'
      : focal_setup === 'schema_required'
        ? 'System assignments are unavailable: category routing or focal-scope setup is incomplete. No permissions have been changed.'
        : focal_setup === 'restricted'
          ? 'Your shared Admin role permits account management, but your Ticketing scope does not permit managing system assignments. Use an existing authorized Ticketing Super Admin account.'
          : 'This server is not providing the focal assignment controls. In Development Preview, save your work, restart the development Start App workflow, then reload this page. Do not restart or publish the live application.';
    setPendingCount(users.filter(u => u.status === 'pending').length);
    renderUserDirectory();
  } catch (err) {
    if (sequence !== usersLoadSequence || currentUser !== user || currentUser?.role !== 'admin' || currentView !== 'users') return;
    $('#users').innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

function renderUserDirectory() {
  if (currentUser?.role !== 'admin') return;
  const groups = { pending: [], active: [], rejected: [] };
  const search = $('#user-directory-search').value.trim().toLocaleLowerCase();
  const role = $('#user-directory-role').value;
  userDirectory.filter(u => (!role || u.role === role) && (!search || [u.name, u.email, u.department].some(value => String(value || '').toLocaleLowerCase().includes(search))))
    .forEach(u => groups[u.status]?.push(u));

  const fill = (sel, list, render, emptyText) => {
    const box = $(sel);
    box.innerHTML = '';
    if (!list.length) box.appendChild(el(`<p class="empty">${esc(emptyText)}</p>`));
    list.forEach((u) => box.appendChild(render(u)));
  };
  fill('#pending-users', groups.pending, renderPendingUser, 'No matching accounts waiting for approval.');
  fill('#users', groups.active, renderUser, 'No matching active accounts.');
  fill('#rejected-users', groups.rejected, renderPendingUser, '');
  $('#rejected-card').classList.toggle('hidden', !groups.rejected.length);
}

function userDirectoryDetails(u) {
  return `<div class="muted">Department: ${esc(u.department || 'Not recorded')} · System Role: ${esc(roleLabel(u.role))} · Account Status: ${esc(u.status)}</div>`;
}

async function setUserStatus(u, status) {
  await api(`/users/${u.id}/status`, { method: 'PATCH', body: { status } });
  loadUsers();
}

function wireDeleteUser(row, u) {
  const button = row.querySelector('.delete-user');
  if (!button || u.id === currentUser.id || u.protected_admin) return;
  button.addEventListener('click', () => {
    const controls = [...row.querySelectorAll('button, select')];
    controls.forEach((control) => (control.disabled = true));
    const confirmation = el(`
      <div class="account-delete-confirmation" role="group" aria-label="Confirm account deletion">
        <p>Delete <strong>${esc(u.name)}</strong> (${esc(u.email)})? This removes their access. Existing tickets and history will be retained.</p>
        <div class="user-actions">
          <button type="button" class="btn small danger delete-confirm">Confirm deletion</button>
          <button type="button" class="btn small ghost delete-cancel">Cancel</button>
        </div>
        <p class="error hidden" role="alert"></p>
      </div>
    `);
    row.appendChild(confirmation);
    const confirmButton = confirmation.querySelector('.delete-confirm');
    const cancelButton = confirmation.querySelector('.delete-cancel');
    cancelButton.addEventListener('click', () => {
      confirmation.remove();
      controls.forEach((control) => (control.disabled = false));
      button.focus();
    });
    confirmButton.addEventListener('click', async () => {
      confirmButton.disabled = true;
      cancelButton.disabled = true;
      const error = confirmation.querySelector('.error');
      error.classList.add('hidden');
      try {
        await api(`/users/${u.id}`, { method: 'DELETE' });
        await loadUsers();
        announceChange();
      } catch (err) {
        error.textContent = err.message;
        error.classList.remove('hidden');
        confirmButton.disabled = false;
        cancelButton.disabled = false;
      }
    });
    cancelButton.focus();
  });
}

// A sign-up waiting for approval (or one that was rejected): Approve / Reject.
function renderPendingUser(u) {
  const when =
    u.status === 'rejected'
      ? `Rejected ${esc(fmtDate(u.reviewed_at))}${u.reviewed_by_name ? ` by ${esc(u.reviewed_by_name)}` : ''}`
      : `Signed up ${esc(fmtDate(u.created_at))}`;
  const row = el(`
    <div class="user-row" data-user-id="${u.id}">
      <div class="user-info">
        <div>${esc(u.name)}</div>
        <div class="muted">${esc(u.email)} · ${when}</div>
        ${userDirectoryDetails(u)}
      </div>
      <div class="user-actions">
        <button class="btn small primary approve">Approve</button>
        ${u.status === 'pending' ? '<button class="btn small ghost danger reject">Reject</button>' : ''}
        <button class="btn small ghost danger delete-user">Delete</button>
      </div>
    </div>
  `);
  const wire = (sel, status, confirmText) => {
    const btn = row.querySelector(sel);
    if (!btn) return;
    btn.addEventListener('click', async () => {
      if (confirmText && !confirm(confirmText)) return;
      row.querySelectorAll('button').forEach((b) => (b.disabled = true));
      try {
        await setUserStatus(u, status);
      } catch (err) {
        alert(err.message);
        row.querySelectorAll('button').forEach((b) => (b.disabled = false));
      }
    });
  };
  wire('.approve', 'active');
  wire('.reject', 'rejected', `Reject the account request from ${u.name}? They will not be able to log in.`);
  wireDeleteUser(row, u);
  return row;
}

function addFocalEditor(row, u) {
  if (!canManageFocals) return;
  const assignments = focalCategories.filter(c => c.primary_focal_id === u.id || c.backup_focal_id === u.id)
    .map(c => ({ system_category_id: c.id, kind: c.primary_focal_id === u.id ? 'primary' : 'backup' }));
  const details = el(`<details class="focal-editor"><summary>Ticketing systems: ${assignments.length ? assignments.map(a => esc(focalCategories.find(c => c.id === a.system_category_id).name)).join(', ') : 'None assigned'}</summary>
    <form class="focal-assignment-form">
      <p class="muted">Select one or more systems. Primary receives new tickets; backup can manage the same system. Shared account roles stay unchanged. Existing ticket assignments are retained.${u.focal_system_limit ? ' This account retains its existing Project Hub-only scope.' : ''}</p>
      <div class="focal-system-options"></div>
      <p class="muted">Occupied focal slots can be changed in System Categories. Existing Ticketing Super Admins retain overall oversight when assigned a system.</p>
      <button class="btn small primary" type="submit">Save systems</button>
      <p class="error hidden" role="alert"></p>
    </form></details>`);
  const host = details.querySelector('.focal-system-options');
  for (const category of focalCategories) {
    const original = assignments.find(a => a.system_category_id === category.id)?.kind || '';
    const label = document.createElement('label');
    label.textContent = category.name + (category.active ? '' : ' (inactive)');
    const select = document.createElement('select');
    select.dataset.systemId = category.id;
    select.setAttribute('aria-label', `Focal assignment for ${category.name}`);
    select.add(new Option('Not assigned', ''));
    for (const [kind, slot] of [['primary','primary_focal_id'], ['backup','backup_focal_id']]) {
      const occupied = category[slot] != null && category[slot] !== u.id;
      const option = new Option(kind === 'primary' ? 'Primary focal' : 'Backup focal', kind);
      option.disabled = occupied || (!category.active && original !== kind) || Boolean(u.focal_system_limit && !u.focal_system_limit.includes(category.id));
      if (occupied) option.textContent += ' (occupied)';
      select.add(option);
    }
    select.value = original;
    label.append(select); host.append(label);
  }
  details.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget, button = form.querySelector('button'), error = form.querySelector('.error');
    button.disabled = true; error.classList.add('hidden');
    try {
      const selected = [...form.querySelectorAll('select')].filter(s => s.value)
        .map(s => ({ system_category_id: s.dataset.systemId, kind: s.value }));
      await api(`/users/${u.id}/systems`, { method: 'PATCH', body: { assignments: selected, expected: assignments } });
      details.open = false;
      await loadUsers(); announceChange();
      if (u.id === currentUser.id) await refreshSessionRole();
    } catch (err) { error.textContent = err.message; error.classList.remove('hidden'); }
    finally { button.disabled = false; }
  });
  row.querySelector('.user-info').append(details);
}

function renderUser(u) {
  const approved = u.reviewed_at
    ? ` · approved ${esc(fmtDate(u.reviewed_at))}${u.reviewed_by_name ? ` by ${esc(u.reviewed_by_name)}` : ''}`
    : '';
  const row = el(`
    <div class="user-row" data-user-id="${u.id}">
      <div class="user-info">
        <div>${esc(u.name)}${u.id === currentUser.id ? ' (you)' : ''}</div>
        <div class="muted">${esc(u.email)}${approved}${u.protected_admin ? ' · Permanent Admin' : ''}</div>
        ${userDirectoryDetails(u)}
      </div>
      <div class="user-actions">
        <select aria-label="Role for ${esc(u.name)}" ${u.protected_admin ? 'disabled title="Permanent Admin"' : ''}>
          ${['user', 'personnel', 'admin']
            .map((r) => `<option value="${r}" ${r === u.role ? 'selected' : ''}>${roleLabel(r)}</option>`)
            .join('')}
        </select>
        <button type="button" class="btn small ghost danger delete-user" ${u.protected_admin ? 'disabled title="Permanent Admin"' : u.id === currentUser.id ? 'disabled title="You cannot delete your own account"' : ''}>Delete</button>
      </div>
    </div>
  `);

  const select = row.querySelector('select');
  select.addEventListener('change', async () => {
    const prev = u.role;
    try {
      await api(`/users/${u.id}/role`, { method: 'PATCH', body: { role: select.value } });
      u.role = select.value;
      renderUserDirectory();
      if (u.id === currentUser.id) {
        // You changed your own role — refresh what the UI exposes.
        const identity = await api('/auth/me');
        enterApp(identity.user);
      }
    } catch (err) {
      alert(err.message);
      select.value = prev;
    }
  });
  wireDeleteUser(row, u);
  addFocalEditor(row, u);
  return row;
}

// ---------- dashboard ----------
let dashData = null;

$('#dash-refresh').addEventListener('click', loadDashboard);
window.LENOGDashboard?.header($('#dashboard-view'), 'dashboard');
$('#register-reset').addEventListener('click', () => {
  clearTimeout(registerSearchTimer);
  $('#log-search').value = '';
  $('#log-filter [data-filter="all"]').click();
});
let registerSearchTimer;
$('#log-search').addEventListener('input', () => {
  clearTimeout(registerSearchTimer);
  registerSearchTimer = setTimeout(() => { registerPage = 1; loadDashboard(); }, 250);
});

let dashboardLoadSequence = 0, dashboardNeedsRender = false;
async function loadDashboard({ background = false } = {}) {
  const sequence = ++dashboardLoadSequence;
  const user = currentUser, view = currentView, previousData = dashData;
  try {
    const query = new URLSearchParams({ register_page: registerPage, register_filter: logFilter, register_q: $('#log-search').value.trim() });
    const data = await api(`/dashboard?${query}`);
    if (sequence !== dashboardLoadSequence || currentUser !== user || currentView !== view) return;
    dashData = data;
    registerPage = data.pagination.page;
  } catch (err) {
    if (sequence !== dashboardLoadSequence || currentUser !== user || currentView !== view) return;
    if (background && previousData) {
      $('#dash-scope').textContent = 'Updates temporarily unavailable. Showing last loaded data; retrying automatically.';
      return false;
    }
    dashboardNeedsRender = true;
    window.LENOGDashboard?.setState($('#dashboard-view'), 'Data unavailable');
    window.TicketPriorityChart?.unavailable();
    window.TicketUrgent?.unavailable('Dashboard data could not be refreshed. Please retry.');
    if (err.status !== 401 && !window.TicketContinuity?.paused) $('#kpis').innerHTML = `<p class="error">${esc(err.message)}</p>`;
    return;
  }
  const d = dashData;
  window.TicketContinuity.stable(() => {
  window.LENOGDashboard?.setState($('#dashboard-view'), 'Live data');
  $('#dash-scope').textContent =
    d.scope === 'system' ? 'Showing tickets for your assigned systems: ' + currentUser.ticketing_access.systems.map(s => s.name).join(', ') : d.scope === 'mine' ? 'Showing tickets you submitted.' : 'Showing all tickets across the organisation.';

  const t = d.totals;
  const kpis = [
    ['Total Tickets', t.total || 0, 'All time'],
    ['Completed Tickets', t.completed || 0, 'Done and closed · All time'],
    ['Overdue Tickets', t.overdue || 0, 'Outstanding · Past SLA deadline'],
    ['Near Due Tickets', t.near_due || 0, 'Outstanding · Final 20% of SLA'],
  ];
  const changed = key => dashboardNeedsRender || !background || !previousData || JSON.stringify(previousData[key]) !== JSON.stringify(d[key]);
  if (changed('totals')) $('#kpis').innerHTML = kpis
    .map(
      ([label, value, hint]) => `<div class="kpi">
        <div class="kpi-label">${esc(label)}</div>
        <div class="kpi-value">${esc(value)}</div>
        ${hint ? `<div class="kpi-hint">${esc(hint)}</div>` : ''}
      </div>`
    )
    .join('');

  window.LENOGDashboard?.kpis($('#dashboard-view'));
  if (changed('byStatus')) window.TicketStatusChart?.update(d.byStatus);
  if (changed('byCategory')) window.TicketCategoryChart?.update(d.byCategory);
  if (changed('byPriority')) window.TicketPriorityChart?.update(d.byPriority);
  if (changed('totals')) updateRegisterCounts();
  if (changed('register')) renderCompletedLog();
  if (changed('pagination')) renderPagination('#register-pages', d.pagination, (page) => { registerPage = page; loadDashboard(); });
  if (!background) renderJobRecord();
  dashboardNeedsRender = false;
  });
  const results = await Promise.all([
    window.TicketMonthlyCompletions?.refresh({ background }),
    window.TicketUrgent?.refresh({ background }),
    window.TicketPerformance?.refresh({ background }),
  ]);
  return results.every(result => result !== false);
}

// Full record of one job (every field entered + its activity log), shown at the
// top of the dashboard when opened via /?view=dashboard&job=ID.
let jobRecordSequence = 0;
async function renderJobRecord() {
  const sequence = ++jobRecordSequence;
  const user = currentUser;
  const job = focusJob;
  const box = $('#job-record');
  if (!focusJob) {
    box.classList.add('hidden');
    return;
  }
  let t, events;
  try {
    [{ ticket: t }, { events }] = await Promise.all([
      api(`/tickets/${job}`),
      api(`/tickets/${job}/history`),
    ]);
  } catch (err) {
    if (sequence !== jobRecordSequence || currentUser !== user || focusJob !== job) return;
    box.innerHTML = `<p class="error">Job #${focusJob}: ${esc(err.message)}</p>`;
    box.classList.remove('hidden');
    return;
  }
  if (sequence !== jobRecordSequence || currentUser !== user || focusJob !== job) return;
  const hours = t.completed_at
    ? (new Date(t.completed_at.replace(' ', 'T') + 'Z') - new Date(t.created_at.replace(' ', 'T') + 'Z')) / 36e5
    : null;
  const field = (label, value) =>
    `<div class="rec-field"><dt>${esc(label)}</dt><dd>${value ? esc(value) : '<span class="muted">—</span>'}</dd></div>`;

  window.TicketContinuity.stable(() => {
  box.innerHTML = `
    <div class="rec-head">
      <div>
        <p class="rec-banner">${t.removed ? 'Removed by an administrator — retained record' : t.completed_at ? '✓ Job recorded on the dashboard' : 'Job record'}</p>
        <h2>#${t.id} · ${esc(t.title)} <span class="badge ${t.status.replace(/\s+/g, '')}">${esc(t.status)}</span></h2>
      </div>
      <div class="rec-buttons">
        <button class="btn small ghost" id="rec-print">Print</button>
        <button class="btn small ghost" id="rec-close">Hide</button>
      </div>
    </div>
    <dl class="rec-grid">
      ${field('Description', t.description)}
      ${t.attachment ? `<div class="rec-field"><dt>Attachment</dt><dd>${AttachmentUI.html(t.attachment)}</dd></div>` : ''}
      ${field('Department', t.department)}
      ${t.location ? field('Location', t.location) : ''}
      ${field('Category', t.category)}
      ${field('Priority', t.priority)}
      ${field('Requested by', t.created_by_name)}
      ${field('Submitted', fmtDate(t.created_at))}
      ${field('Assigned to', t.assigned_to_name)}
      ${field('Completed', fmtDate(t.completed_at))}
      ${field('Completed by', t.completed_by_name)}
      ${field('Time taken', hours === null ? '' : fmtDuration(hours))}
      ${field('Resolution note', t.resolution_note)}
    </dl>
    <h3 class="rec-sub">Activity log</h3>
    ${timelineHtml(events)}
  `;
  box.classList.remove('hidden');
  });
  box.querySelector('#rec-print').addEventListener('click', () => {
    document.body.classList.add('print-record');
    window.print();
    document.body.classList.remove('print-record');
  });
  box.querySelector('#rec-close').addEventListener('click', () => {
    focusJob = null;
    history.replaceState(null, '', '/?view=dashboard');
    box.classList.add('hidden');
    registerPage = 1;
    loadDashboard();
  });
}

// Horizontal bars with the label and value as text (identity never by color).
function renderHBars(box, rows) {
  const max = Math.max(1, ...rows.map(([, n]) => n));
  box.innerHTML = rows
    .map(
      ([label, n]) => `<div class="hbar-row" data-tip="${esc(label)}: ${n}">
        <span class="hbar-label">${esc(label)}</span>
        <span class="hbar-track"><span class="hbar-fill" style="width:${(n / max) * 100}%"></span></span>
        <span class="hbar-value">${n}</span>
      </div>`
    )
    .join('');
  attachTooltips(box);
}

function renderWorkload(rows) {
  if (!$('#workload-table')) return;
  if (!rows.length) {
    $('#workload-table').innerHTML = '<p class="empty">No management or admin staff yet.</p>';
    return;
  }
  $('#workload-table').innerHTML = `<table class="data">
    <thead><tr><th>Staff member</th><th class="num">Open jobs</th><th class="num">Completed</th></tr></thead>
    <tbody>${rows
      .map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.open}</td><td class="num">${r.completed}</td></tr>`)
      .join('')}</tbody></table>`;
}

let logFilter = 'all';
document.querySelectorAll('#log-filter button').forEach((b) =>
  b.addEventListener('click', () => {
    logFilter = b.dataset.filter;
    document.querySelectorAll('#log-filter button').forEach((x) => x.classList.toggle('active', x === b));
    registerPage = 1;
    loadDashboard();
  })
);

const hoursBetween = (from, to) =>
  ((to ? new Date(to.replace(' ', 'T') + 'Z') : new Date()) - new Date(from.replace(' ', 'T') + 'Z')) / 36e5;

// Request register: every ticket, filterable by All / Open / Completed and text.
function updateRegisterCounts() {
  const counts = { all: dashData.totals.total, open: dashData.totals.open || 0, completed: dashData.totals.completed || 0 };
  document.querySelectorAll('#log-filter button').forEach((button) => {
    const label = { all: 'All', open: 'Open', completed: 'Completed' }[button.dataset.filter];
    button.textContent = `${label} (${counts[button.dataset.filter]})`;
  });
}
function renderCompletedLog() {
  if (!dashData) return;
  const all = dashData.register;
  updateRegisterCounts();
  const rows = all;
  if (!rows.length) {
    $('#completed-log').innerHTML = `<p class="empty">${all.length ? 'No requests match.' : 'No requests yet.'}</p>`;
    return;
  }
  $('#completed-log').innerHTML = `<table class="data log">
    <thead><tr>
      <th>#</th><th>Request</th><th>Status</th><th>Department</th><th>Category</th><th>Priority</th>
      <th>Requested by</th><th>Submitted</th><th>Handled by</th><th>Completed</th><th>Time taken</th><th>Resolution</th>
    </tr></thead>
    <tbody>${rows
      .map((r) => {
        const taken = r.completed_at
          ? fmtDuration(hoursBetween(r.created_at, r.completed_at))
          : ['Done', 'Closed'].includes(r.status) ? '—'
          : `<span class="muted">open ${esc(fmtDuration(hoursBetween(r.created_at)))}</span>`;
        return `<tr id="log-row-${r.id}" tabindex="0" aria-label="Open ticket #${r.id}: ${esc(r.title)}" class="register-ticket-row ${r.id === focusJob ? 'highlight' : ''}">
          <td class="num">${r.id}</td>
          <td><strong>${esc(r.title)}</strong></td>
          <td><span class="badge ${r.status.replace(/\s+/g, '')}">${esc(r.status)}</span></td>
          <td>${esc(r.department || r.location || '—')}</td>
          <td>${esc(r.category)}</td>
          <td>${esc(r.priority)}</td>
          <td>${esc(r.created_by_name)}</td>
          <td class="nowrap">${esc(fmtDate(r.created_at))}</td>
          <td>${esc(r.completed_by_name || r.assigned_to_name || '—')}</td>
          <td class="nowrap">${r.completed_at ? esc(fmtDate(r.completed_at)) : '—'}</td>
          <td class="nowrap">${taken}</td>
          <td class="note-cell">${esc(r.resolution_note || '—')}</td>
        </tr>`;
      })
      .join('')}</tbody></table>`;
  $('#completed-log').querySelectorAll('.register-ticket-row').forEach(row => {
    const activate = () => openRegisterTicket(Number(row.id.slice('log-row-'.length)));
    row.addEventListener('click', activate);
    row.addEventListener('keydown', event => {
      if (event.target === row && !event.repeat && ['Enter', ' '].includes(event.key)) {
        event.preventDefault();
        activate();
      }
    });
  });
}

// Shared hover tooltip for any element with data-tip (plain text).
function attachTooltips(root) {
  const tip = $('#tooltip');
  root.querySelectorAll('[data-tip]').forEach((n) => {
    n.addEventListener('mouseenter', () => {
      tip.textContent = n.dataset.tip;
      tip.classList.remove('hidden');
      n.classList.add('hover');
    });
    n.addEventListener('mousemove', (e) => {
      const x = Math.min(e.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
      tip.style.left = `${x}px`;
      tip.style.top = `${e.clientY + 14}px`;
    });
    n.addEventListener('mouseleave', () => {
      tip.classList.add('hidden');
      n.classList.remove('hover');
    });
  });
}

// Why a Lenog sign-in (/api/auth/lenog/callback) sent the browser back to login.
const SSO_ERRORS = {
  rejected: 'Your account request was not approved. Please contact an admin.',
  deleted: 'This account has been removed. Please contact an admin.',
  identity_mismatch: 'This account is already linked to a different Lenog user. Please contact an admin.',
  unverified_email: 'LENOG must verify your email before linking your existing Ticketing account.',
  portal_login_required: 'Continue with LENOG Portal to sign in or authorize Ticketing access.',
  no_email: 'Lenog did not share an email address, so no account could be created.',
  access_denied: 'Lenog sign-in was cancelled or you do not have access to this app.',
  expired: 'The Lenog sign-in took too long. Please try again from Lenog.',
  not_configured: 'Lenog sign-in is not set up for this app yet.',
  unavailable: 'Lenog could not be reached. Please try again shortly.',
  session: 'Could not save your sign-in session. Please allow cookies and try again.',
  account_sync: 'Could not synchronize your Ticketing account. Please try again or contact an admin.',
  deployment_configuration: 'Ticketing sign-in needs its published callback URL configured. Please contact your administrator.',
};

// ---------- bootstrap: restore session if any ----------
(async function init() {
  if (urlParams.get('login') === 'admin') $('#staff-login').open = true;
  const ssoError = urlParams.get('sso_error');
  const returnTo = new URL(location.href);
  returnTo.searchParams.delete('sso_error');
  returnTo.searchParams.delete('login');
  $('#lenog-login').href = `/api/auth/lenog/login?silent=0&returnTo=${encodeURIComponent(returnTo.pathname + returnTo.search)}`;
  if (ssoError) history.replaceState(null, '', returnTo.pathname + returnTo.search);
  try {
    const result = await api('/auth/me');
    recoveryLoginUrl = result.recoveryLoginUrl;
    if (urlParams.get('resume') === '1') {
      location.replace('/auth-resumed.html');
      return;
    }
    enterApp(result.user);
    await window.TicketContinuity.renew?.(result.renewal);
  } catch (error) {
    if (error.status === 401 && error.loginUrl && !ssoError && urlParams.get('login') !== 'admin') {
      resumePortalLogin(error.loginUrl);
      return;
    }
    $('#auth-view').classList.remove('hidden');
    if (ssoError) showAuthError(SSO_ERRORS[ssoError] || 'Lenog sign-in failed. Please try again.');
    else if (error.status === 503) showAuthError(error.message);
  }
})();


function renderPagination(selector, paging, navigate) {
  const box = $(selector);
  if (!box || !paging) return;
  box.innerHTML = '';
  const previous = el('<button type="button" class="btn small ghost">Previous</button>');
  const next = el('<button type="button" class="btn small ghost">Next</button>');
  const label = document.createElement('span');
  label.textContent = `Page ${paging.page} of ${paging.pages} · ${paging.total} tickets`;
  previous.disabled = paging.page <= 1;
  next.disabled = paging.page >= paging.pages;
  previous.addEventListener('click', () => navigate(paging.page - 1));
  next.addEventListener('click', () => navigate(paging.page + 1));
  box.append(previous, label, next);
}
