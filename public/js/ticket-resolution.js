// All Tickets monitoring only; the workflow and dashboard components own their behavior.
(() => {
  const byId = id => document.getElementById(id);
  const controls = byId('resolution-controls'), pinned = byId('ticket-pinned-records');
  const field = (name, value) => `<div><dt>${name}</dt><dd>${esc(value || 'Unavailable')}</dd></div>`;
  function html(ticket) {
    const r = ticket.resolution_monitor;
    if (!r) return '';
    return `<section class="ticket-resolution-monitor resolution-${r.indicator}" aria-label="Resolution deadline monitoring">
      <div class="resolution-monitor-heading"><strong>Resolution deadline</strong><span class="resolution-indicator"><span aria-hidden="true">●</span> ${r.indicator === 'unavailable' ? '' : r.indicator.toUpperCase() + ' — '}${esc(r.label)}</span></div>
      <dl class="resolution-monitor-details">${field('Requested · Malaysia', r.requested_at)}${field(r.resolved ? 'Verified resolved · Malaysia' : 'Deadline · Malaysia', r.resolved ? r.resolved_at : r.deadline_at)}${field(r.resolved ? 'Resolution duration / allowed' : 'Elapsed / allowed', r.duration ? `${r.duration} / ${r.allowed_days} days` : r.allowed_days ? `Unavailable / ${r.allowed_days} days` : null)}</dl>
      ${r.limitation ? `<p class="resolution-limitation">${esc(r.limitation)}</p>` : ''}
    </section>`;
  }
  function clearPinned() { pinned.hidden = true; pinned.replaceChildren(); }
  function setActive(view) {
    controls.classList.toggle('hidden', view !== 'tickets');
    byId('ticket-monitoring-help').classList.toggle('hidden', view !== 'tickets');
    clearPinned(); clearError();
  }
  function options(categories) {
    const select = byId('category-filter'), selected = select.value;
    select.replaceChildren(new Option('All categories', ''));
    for (const value of categories) select.add(new Option(value, value));
    if (selected && !categories.includes(selected)) select.add(new Option(selected, selected));
    select.value = selected;
  }
  function clearError() { byId('ticket-list-error').classList.add('hidden'); }
  function error(message) {
    byId('ticket-list-error-text').textContent = `Unable to refresh tickets. ${message}`;
    byId('ticket-list-error').classList.remove('hidden');
  }
  function open(node) { return node.querySelector('.note-box:not(.hidden), .history:not(.hidden), .comments-panel:not(.hidden), .routing-reassign[open]'); }
  function reconcile(container, tickets, outside) {
    const focused = document.activeElement;
    const existing = new Map([...container.querySelectorAll('.ticket'), ...pinned.querySelectorAll('.ticket')].map(n => [Number(n.dataset.ticketId), n]));
    const rows = document.createDocumentFragment(), retained = document.createDocumentFragment();
    const reconcileRow = ticket => {
      let node = existing.get(Number(ticket.id)); existing.delete(Number(ticket.id));
      if (!node || !open(node)) return renderTicket(ticket);
      const badge = node.querySelector('.ticket-top > .badge'); badge.textContent = ticket.status; badge.className = 'badge ' + ticket.status.replace(/\s+/g, '');
      const monitor = node.querySelector('.ticket-resolution-monitor'); if (monitor) monitor.outerHTML = html(ticket);
      return node;
    };
    tickets.forEach(ticket => rows.append(reconcileRow(ticket)));
    outside.forEach(ticket => { const node = existing.get(Number(ticket.id)); if (node && open(node)) retained.append(reconcileRow(ticket)); });
    container.replaceChildren(rows);
    if (!tickets.length) container.append(el('<p class="empty">No tickets match.</p>'));
    pinned.replaceChildren(); pinned.hidden = !retained.childNodes.length;
    if (!pinned.hidden) {
      pinned.append(el('<h3>Open ticket context</h3>'), el('<p class="muted">These open records are outside the current page or filters and are not included in the result count.</p>'), retained);
    }
    if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }
  for (const id of ['resolution-filter', 'ticket-sort']) byId(id).addEventListener('change', () => { ticketPage = 1; loadTickets(); });
  byId('ticket-filter-reset').addEventListener('click', () => {
    window.TicketUrgent?.clearListContext();
    clearTimeout(searchTimer); byId('ticket-search').value = ''; byId('status-filter').value = ''; byId('category-filter').value = '';
    byId('resolution-filter').value = ''; byId('ticket-sort').value = 'urgency'; byId('include-removed').checked = false;
    byId('system-category-filter').value = ''; byId('routing-queue-filter').value = '';
    ticketPage = 1; loadTickets();
  });
  byId('ticket-list-retry').addEventListener('click', () => loadTickets());
  window.TicketResolutionUI = { html, setActive, options, error, clearError, clearPinned, reconcile };
})();
