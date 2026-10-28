// Dashboard presentation only. Records, filters and calculations belong to their modules.
(() => {
  const paths = {
    dashboard: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    capa: '<path d="M9 3h6v4H9Z"/><path d="M9 5H5v16h14V5h-4M8 12l2 2 5-5m-7 9h8"/>',
    uauc: '<path d="M12 3 3 7v5c0 5 9 9 9 9s9-4 9-9V7Z"/><path d="M12 8v5m0 3h.01"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  };
  function icon(name) {
    const span = document.createElement('span');
    span.className = 'dashboard-icon'; span.setAttribute('aria-hidden', 'true');
    span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${paths[name] || paths.dashboard}</svg>`;
    return span;
  }
  function setState(panel, state) {
    const badge = panel.querySelector('.dashboard-data-state');
    if (badge) {
      badge.textContent = state;
      badge.hidden = !state;
      badge.dataset.live = String(state === 'Live data');
    }
    const date = panel.querySelector('.dashboard-date');
    if (date) {
      const now = new Date();
      date.dateTime = now.toISOString().slice(0, 10);
      date.textContent = now.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
      date.title = 'Current date (UTC)';
    }
    syncExport(panel);
  }
  const pdfIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6M12 11v7m-3-3 3 3 3-3"/></svg>';
  function syncExport(panel) {
    const button = panel.querySelector('.dashboard-export');
    if (button) button.disabled = button.dataset.available !== 'true' || button.dataset.busy === 'true'
      || panel.querySelector('.dashboard-data-state')?.textContent !== 'Live data';
  }
  function pdfAvailability(panel, available, message = '') {
    const button = panel.querySelector('.dashboard-export');
    if (!button) return;
    button.dataset.available = String(available);
    button.title = available ? (panel.id === 'dashboard-view' ? 'Preview the authorized dashboard report' : 'Download the authorized dashboard summary') : message;
    const help = panel.querySelector('.dashboard-export-help');
    help.textContent = available ? '' : message; help.hidden = available;
    syncExport(panel);
  }
  async function exportPdf(panel, name, button) {
    const error = panel.querySelector('.dashboard-export-error'); error.hidden = true;
    const owner = window.TicketContinuity?.userId;
    button.dataset.busy = 'true'; button.setAttribute('aria-busy', 'true');
    button.textContent = 'Generating PDF…'; syncExport(panel);
    try {
      const query = new URLSearchParams();
      if (name === 'dashboard') {
        query.set('register_filter', panel.querySelector('#log-filter .active')?.dataset.filter || 'all');
        query.set('register_q', panel.querySelector('#log-search')?.value.trim() || '');
      }
      const endpoint = name === 'dashboard' ? '/api/dashboard/summary.pdf' : '/api/capa/dashboard/summary.pdf';
      const request = () => window.TicketContinuity.request(`${endpoint}${query.size ? `?${query}` : ''}`, {
        credentials: 'same-origin', cache: 'no-store',
        headers: name === 'capa' && owner !== undefined ? { 'X-LENOG-CAPA-Owner': String(owner) } : {},
      });
      let response = await request();
      if (response.status === 401 && await window.refreshSessionRole?.()
          && owner === window.TicketContinuity?.userId && !window.TicketContinuity?.paused) {
        response = await request();
      }
      if (!response.ok) {
        const failure = await response.json().catch(() => ({}));
        throw new Error(failure.error || 'Unable to generate the dashboard PDF. Please try again.');
      }
      if (!response.headers.get('Content-Type')?.startsWith('application/pdf')) throw new Error('The server did not return a valid PDF. Please try again.');
      const blob = await response.blob();
      if (window.TicketContinuity?.paused || owner !== window.TicketContinuity?.userId) throw new Error('Your session changed. Sign in again before exporting.');
      const url = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = url; link.download = `LENOG-${name === 'capa' ? 'CAPA' : 'Ticketing'}-Dashboard-Summary.pdf`;
      document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (failure) {
      error.textContent = failure.message; error.hidden = false;
    } finally {
      button.dataset.busy = 'false'; button.removeAttribute('aria-busy');
      button.innerHTML = `${pdfIcon}<span>Export PDF</span>`; syncExport(panel);
    }
  }
  function header(panel, name, state = '') {
    panel.classList.add('dashboard-page');
    let heading = panel.querySelector('.dash-header, .list-header');
    if (!heading) {
      heading = document.createElement('div');
      heading.append(panel.querySelector('h1'));
      panel.prepend(heading);
    }
    heading.classList.add('dashboard-header');
    heading.classList.remove('card');
    const title = heading.querySelector('h1');
    title.classList.add('dashboard-title');
    title.prepend(icon(name));
    const group = title.parentElement === heading ? document.createElement('div') : title.parentElement;
    if (group !== title.parentElement) { heading.prepend(group); group.append(title); }
    group.classList.add('dashboard-heading-copy');
    const badge = document.createElement('span'); badge.className = 'dashboard-data-state';
    title.after(badge);
    const actions = document.createElement('div'); actions.className = 'dashboard-actions';
    const date = document.createElement('time'); date.className = 'dashboard-date'; actions.append(date);
    const exportButton = document.createElement('button');
    exportButton.type = 'button'; exportButton.className = 'btn small ghost dashboard-export';
    exportButton.innerHTML = `${pdfIcon}<span>Export PDF</span>`;
    if (name === 'dashboard' || name === 'capa') exportButton.addEventListener('click', () => {
      if (name === 'dashboard') window.TicketReport.open(exportButton);
      else exportPdf(panel, name, exportButton);
    });
    actions.append(exportButton);
    for (const action of [...heading.children].filter(node => node.matches('button, a'))) actions.append(action);
    heading.append(actions);
    const help = document.createElement('p'); help.className = 'muted dashboard-export-help';
    const error = document.createElement('p'); error.className = 'error dashboard-export-error';
    error.setAttribute('role', 'alert'); error.hidden = true; heading.append(help, error);
    pdfAvailability(panel, name === 'dashboard', name === 'uauc'
      ? 'PDF unavailable: UAUC has no authorized local data integration. Continue using HSE MS for existing records.'
      : 'PDF unavailable until native CAPA V2 dashboard data is available.');
    setState(panel, state);
  }
  function kpis(panel) {
    panel.querySelectorAll('.kpi').forEach((card, index) => {
      if (card.querySelector('.dashboard-kpi-icon')) return;
      const value = card.querySelector('.kpi-value');
      if (value && /^\d+$/.test(value.textContent)) value.textContent = Number(value.textContent).toLocaleString('en-GB');
      const mark = icon(index % 3 === 2 ? 'clock' : 'dashboard');
      mark.classList.add('dashboard-kpi-icon'); card.append(mark);
    });
  }
  function placeholder(panel) {
    header(panel, 'uauc', 'Not connected');
    const emblem = panel.querySelector('.module-emblem');
    if (emblem) emblem.hidden = true;
  }
  window.LENOGDashboard = { header, setState, kpis, placeholder, pdfAvailability };
})();
