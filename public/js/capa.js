// Read-only CAPA presentation. Responses are never persisted in browser storage.
(() => {
  let mounted = null;
  // Retain navigation controls in this document only, never CAPA responses.
  const viewState = new Map();
  let ownerId = null;
  const supports = view => ['capa-register', 'capa-dashboard'].includes(view);
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const button = (label, action) => {
    const element = node('button', label, 'btn ghost');
    element.type = 'button';
    element.addEventListener('click', action);
    return element;
  };
  const labels = {
    id: 'OPS record ID', capaNo: 'CAPA number', runningNumber: 'Running number', dateIssued: 'Date issued',
    capaType: 'CAPA type', issuedBy: 'Issued by', issuedTo: 'Issued to', nonconformityDescription: 'Nonconformity description',
    status: 'Status', dateClosed: 'Date closed', sourceOfProblem: 'Source of problem', reportDate: 'Report date',
    problemDescription: 'Problem description', impactDepartment: 'Impacted department', errorDetectedBy: 'Error detected by',
    clientPicNames: 'Client persons in charge', dateOfOccurrence: 'Date of occurrence', problemIdentifiedBy: 'Problem identified by',
    eventTitle: 'Event title', eventType: 'Event type', impactsForClient: 'Impacts for client', impactsForLenog: 'Impacts for LENOG',
    teamTenureCapacity: 'Team tenure and capacity', executiveSummary: 'Executive summary', controlFailures: 'Control failures',
    rootCause: 'Root cause', correctiveActions: 'Corrective actions', preventiveRequired: 'Preventive action required',
    preventiveActions: 'Preventive actions', closureRemarks: 'Closure remarks', closureBullets: 'Closure details',
    approvedByName: 'Recorded approver name', approvedByTitle: 'Recorded approver title', approvedDate: 'Recorded approval date',
    approverComments: 'Recorded approver comments', createdAt: 'Created at', updatedAt: 'Updated at',
  };
  const actionLabels = { action: 'Action', byWhom: 'Responsible party', byDate: 'Target date', specific: 'Specific', measurable: 'Measurable',
    achievable: 'Achievable', relevant: 'Relevant', timeBound: 'Time bound' };
  function unmount() {
    if (mounted) {
      viewState.set(mounted.view, {
        query: mounted.query.toString(), scenario: mounted.scenario, detailId: mounted.detailId,
        fields: [...(mounted.filters?.querySelectorAll('input, select') || [])].map(input => [input.name, input.value]),
        scroll: [scrollX, scrollY],
        tables: [...mounted.body.querySelectorAll('.table-wrap')].map(table => [table.scrollLeft, table.scrollTop]),
      });
      mounted.controller?.abort(); mounted.body.replaceChildren(); mounted = null;
    }
  }
  function showSimulation(screen, info) {
    if (info?.mode !== 'simulation') {
      screen.simulation = false;
      screen.testControls.replaceChildren();
      screen.scenario = 'normal';
      return;
    }
    screen.simulation = true;
    if (screen.testControls.childElementCount) return;
    const banner = node('section', undefined, 'card capa-test-banner');
    banner.setAttribute('role', 'note');
    banner.append(node('h2', 'TEST DATA — Simulated OPS CAPA API'),
      node('p', 'Fictional development fixtures only. No real OPS endpoint, database, or user permissions are being tested.'));
    const label = node('label', 'Test scenario');
    const select = node('select'); select.id = 'capa-test-scenario';
    for (const scenario of info.scenarios || []) {
      const option = node('option', scenario.label); option.value = scenario.value; select.append(option);
    }
    select.value = screen.scenario || 'normal';
    select.addEventListener('change', () => {
      screen.scenario = select.value;
      screen.detailId = null;
      screen.query.set('page', '1');
      load(screen);
    });
    label.append(select); banner.append(label); screen.testControls.append(banner);
  }
  function state(screen, kind, title, message, retry = true) {
    screen.body.replaceChildren();
    screen.body.dataset.state = kind;
    screen.body.setAttribute('aria-busy', String(kind === 'loading'));
    screen.filters?.classList.add('hidden');
    const box = node('section', undefined, 'card capa-state');
    box.setAttribute('role', kind === 'loading' ? 'status' : 'alert');
    box.append(node('h2', title), node('p', message, 'muted'));
    if (retry) box.append(button('Try again', () => load(screen)));
    screen.body.append(box);
  }
  function failure(screen, error) {
    if (error.code === 'CAPA_NOT_CONNECTED') state(screen, 'not-connected', 'OPS CAPA Integration Not Connected',
      'Authorized connectivity to OPS has not been enabled. Continue using OPS for CAPA records.');
    else if ([401, 403].includes(error.status)) state(screen, 'unauthorized', 'OPS CAPA Access Unavailable',
      error.code === 'CAPA_FORBIDDEN' ? 'Your OPS account is not authorized to view CAPA. Contact your OPS access administrator.'
        : 'Sign in with your authorized account. OPS access must be verified before CAPA records can be displayed.');
    else state(screen, 'connection-error', 'Unable to Load OPS CAPA',
      error.status === 400 ? 'Check the filters and date range, then try again.' : 'The OPS connection or report is unavailable. No current CAPA data can be displayed.');
    if (error.status === 400 && !screen.detailId) screen.filters?.classList.remove('hidden');
    if (screen.simulation && error.status !== 401) {
      const heading = screen.body.querySelector('h2');
      if (heading) heading.textContent = `TEST DATA — ${heading.textContent}`;
      const explanation = screen.body.querySelector('p');
      if (explanation) explanation.textContent = 'This is a simulated test response. Choose Normal or Transient failure then recovery to continue testing. Your Management System login and roles are unchanged.';
    }
  }
  function filters(screen) {
    const box = node('div', undefined, 'card capa-filters hidden');
    const fields = [ ['q', 'Search', 'search'], ['status', 'Status', 'status'], ['capaType', 'CAPA type'],
      ['issuedBy', 'Issued by'], ['issuedTo', 'Issued to'], ['dateIssuedFrom', 'Issued from', 'date'], ['dateIssuedTo', 'Issued to date', 'date'] ];
    for (const [key, label, type] of fields) {
      const wrapper = node('label', label);
      let input;
      if (type === 'status') {
        input = node('select');
        for (const value of ['', 'Open', 'Closed']) {
          const option = node('option', value || 'All statuses'); option.value = value; input.append(option);
        }
      } else {
        input = node('input'); input.type = type || 'text'; input.maxLength = 200;
      }
      input.name = key;
      input.addEventListener('keydown', event => { if (event.key === 'Enter') apply(); });
      wrapper.append(input); box.append(wrapper);
    }
    function apply() {
      screen.query = new URLSearchParams({ page: '1', pageSize: '25' });
      box.querySelectorAll('input, select').forEach(input => { if (input.value.trim()) screen.query.set(input.name, input.value.trim()); });
      screen.detailId = null;
      load(screen);
    }
    box.append(button('Apply filters', apply), button('Clear filters', () => {
      box.querySelectorAll('input, select').forEach(input => { input.value = ''; }); apply();
    }));
    return box;
  }
  function register(screen, result) {
    screen.body.replaceChildren();
    screen.filters.classList.remove('hidden');
    screen.body.dataset.state = result.data.length ? 'ready' : 'empty';
    const card = node('section', undefined, 'card');
    card.append(node('h2', 'CAPA Register'));
    if (!result.data.length) card.append(node('p', result.pagination.total ? 'No CAPA records on this page.' : 'No CAPA records match these filters.', 'muted'));
    else {
      const wrap = node('div', undefined, 'table-wrap');
      const table = node('table', undefined, 'data capa-table');
      const head = node('thead'); const row = node('tr');
      for (const title of ['CAPA number', 'Date issued', 'Type', 'Issued by', 'Issued to', 'Status', 'Report']) row.append(node('th', title));
      head.append(row); table.append(head);
      const body = node('tbody');
      for (const report of result.data) {
        const tr = node('tr'); tr.dataset.capaId = report.id;
        for (const key of ['capaNo', 'dateIssued', 'capaType', 'issuedBy', 'issuedTo', 'status']) tr.append(node('td', report[key]));
        const action = node('td'); action.append(button('View report', () => { screen.detailId = report.id; load(screen); }));
        tr.append(action); body.append(tr);
      }
      table.append(body); wrap.append(table); card.append(wrap);
    }
    const { page, totalPages, total } = result.pagination;
    const pages = node('div', undefined, 'pagination');
    const previous = button('Previous', () => { screen.query.set('page', page - 1); load(screen); }); previous.disabled = page <= 1;
    const next = button('Next', () => { screen.query.set('page', page + 1); load(screen); }); next.disabled = page >= totalPages;
    pages.append(previous, node('span', `${total} matching ${screen.simulation ? 'TEST DATA ' : ''}CAPA records${totalPages ? ` · Page ${page} of ${totalPages}` : ''}`), next);
    card.append(pages); screen.body.append(card);
  }
  function dashboard(screen, result) {
    screen.body.replaceChildren();
    const empty = Object.values(result.counts).every(value => value === 0);
    screen.body.dataset.state = empty ? 'empty' : 'ready';
    const card = node('section', undefined, 'card');
    card.append(node('h2', 'CAPA Overview'));
    if (empty) card.append(node('p', screen.simulation ? 'No TEST DATA records are returned in the selected scenario.' : 'No CAPA records are currently returned by OPS.', 'muted'));
    const kpis = node('div', undefined, 'kpis capa-kpis');
    for (const [key, label] of [['total', 'Total CAPA'], ['open', 'Open'], ['closed', 'Closed']]) {
      const item = node('div', undefined, 'kpi');
      item.append(node('div', String(result.counts[key]), 'kpi-value'), node('div', label, 'kpi-label')); kpis.append(item);
    }
    card.append(kpis, node('p', screen.simulation ? 'Counts come from isolated in-memory TEST DATA only. Live OPS remains disconnected.'
      : 'Counts are read separately from OPS and may reflect updates at slightly different times.', 'muted'),
      node('p', 'Approval progress, linked attachments, discussions, and audit history are not available through this connection.', 'muted'));
    screen.body.append(card);
  }
  function actions(value) {
    const box = node('div');
    if (value === null) return node('span', 'Not recorded');
    if (!Array.isArray(value)) return node('p', 'Action details are stored in a legacy format and cannot be displayed as a structured list.', 'muted');
    if (!value.length) return node('span', 'No actions recorded');
    for (const item of value) {
      const dl = node('dl', undefined, 'capa-action');
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        for (const [key, field] of Object.entries(item)) {
          dl.append(node('dt', actionLabels[key] || key), node('dd', typeof field === 'string' ? field : 'Legacy value'));
        }
      } else dl.append(node('dd', typeof item === 'string' ? item : 'Legacy action entry'));
      box.append(dl);
    }
    return box;
  }
  function detail(screen, result) {
    screen.body.replaceChildren();
    screen.body.dataset.state = 'ready';
    const card = node('section', undefined, 'card');
    card.append(button('Back to CAPA Register', () => { screen.detailId = null; load(screen); }), node('h2', `CAPA ${result.data.capaNo}`));
    const dl = node('dl', undefined, 'capa-report');
    for (const [key, label] of Object.entries(labels)) {
      const value = result.data[key];
      const wrapper = node('div'); const dd = node('dd');
      if (['correctiveActions', 'preventiveActions'].includes(key)) dd.append(actions(value));
      else dd.textContent = value === null ? 'Not recorded' : typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
      wrapper.append(node('dt', screen.simulation && key === 'id' ? 'TEST DATA record ID' : label), dd); dl.append(wrapper);
    }
    card.append(dl, node('p', 'Approval fields are recorded report information and do not establish authenticated approval or workflow progress. Linked attachments, discussions, and audit history are unavailable.', 'muted'));
    screen.body.append(card);
  }
  async function load(screen, { background = false } = {}) {
    if (mounted !== screen || !screen.isCurrent()) return;
    screen.controller?.abort();
    const controller = new AbortController(); screen.controller = controller;
    if (!background) state(screen, 'loading', screen.simulation ? 'Loading TEST DATA…' : 'Loading CAPA…', 'Retrieving CAPA information.', false);
    try {
      const path = screen.view === 'capa-dashboard' ? '/capa/dashboard'
        : screen.detailId ? `/capa/reports/${screen.detailId}` : `/capa/reports?${screen.query}`;
      const result = await screen.api(path, { signal: controller.signal,
        headers: screen.simulation ? { 'X-LENOG-CAPA-Test-Scenario': screen.scenario } : {} });
      if (mounted !== screen || screen.controller !== controller || !screen.isCurrent()) return;
      if (window.TicketContinuity.paused) { suspend(); return; }
      showSimulation(screen, result.integration);
      // Retrieval timestamps change on every poll; only redraw changed content.
      const snapshot = JSON.stringify([result.data, result.counts, result.pagination, result.integration]);
      if (!background || screen.snapshot !== snapshot || !['ready', 'empty'].includes(screen.body.dataset.state)) {
        window.TicketContinuity.stable(() => {
          if (screen.view === 'capa-dashboard') dashboard(screen, result);
          else if (screen.detailId) detail(screen, result);
          else register(screen, result);
        });
        screen.snapshot = snapshot;
      }
      screen.body.setAttribute('aria-busy', 'false');
      if (screen.restoreScroll) {
        screen.body.querySelectorAll('.table-wrap').forEach((table, index) => {
          const [left, top] = screen.restoreTables?.[index] || [0, 0];
          table.scrollLeft = left; table.scrollTop = top;
        });
        window.scrollTo(...screen.restoreScroll); screen.restoreScroll = null; screen.restoreTables = null;
      }
    } catch (error) {
      if (mounted !== screen || screen.controller !== controller || error.name === 'AbortError' || !screen.isCurrent()) return;
      showSimulation(screen, error.integration);
      failure(screen, error);
    } finally { if (screen.controller === controller) screen.controller = null; }
  }
  function mount(panel, { view, api, isCurrent, userId }) {
    unmount(); panel.replaceChildren();
    if (ownerId !== userId) { viewState.clear(); ownerId = userId; }
    const saved = viewState.get(view);
    const screen = { view, api, isCurrent, body: node('div'), testControls: node('div'),
      scenario: saved?.scenario || 'normal', query: new URLSearchParams(saved?.query || { page: '1', pageSize: '25' }),
      detailId: saved?.detailId, restoreScroll: saved?.scroll, restoreTables: saved?.tables };
    // A saved scenario must also be sent on the first request after navigation.
    screen.simulation = screen.scenario !== 'normal';
    mounted = screen;
    const heading = node('section', undefined, 'card list-header');
    heading.append(node('h1', view === 'capa-dashboard' ? 'CAPA Dashboard' : 'CAPA Register'), button('Refresh CAPA', () => load(screen)));
    panel.append(heading, screen.testControls);
    if (view === 'capa-register') {
      screen.filters = filters(screen);
      for (const [name, value] of saved?.fields || []) screen.filters.querySelector(`[name="${name}"]`).value = value;
      panel.append(screen.filters);
    }
    panel.append(screen.body);
    load(screen);
  }
  function suspend() {
    if (!mounted) return;
    mounted.controller?.abort(); mounted.controller = null;
    mounted.restoreScroll ||= [scrollX, scrollY];
    mounted.restoreTables ||= [...mounted.body.querySelectorAll('.table-wrap')].map(table => [table.scrollLeft, table.scrollTop]);
    state(mounted, 'unauthorized', 'OPS CAPA Access Unavailable', 'Your session could not be verified. Sign in with your authorized account to continue.');
  }
  function refresh() { if (mounted && !mounted.controller && !window.TicketContinuity.paused) load(mounted, { background: true }); }
  window.CapaViews = { supports, mount, unmount, suspend, refresh };
})();
