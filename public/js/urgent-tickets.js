// Refresh only when the existing dashboard refreshes. No additional timer.
(() => {
  const node = id => document.getElementById(id);
  const content = node('urgent-tickets-content'), count = node('urgent-tickets-count');
  const retry = node('urgent-tickets-retry'), all = node('urgent-tickets-all');
  const context = node('urgent-list-context'), params = new URLSearchParams(location.search);
  const urgentEntry = params.get('unresolved') === '1';
  let sequence = 0, initialized = false, unresolvedOnly = urgentEntry;
  const recoveryHint = params.get('login') === 'admin' ? '&login=admin' : '';
  let focusedId = /^[1-9]\d*$/.test(params.get('ticket_id') || '') ? params.get('ticket_id') : null;
  function listView() { return currentUser.role === 'user' ? 'mine' : 'tickets'; }
  function showContext() {
    context.hidden = !focusedId && !unresolvedOnly;
    context.replaceChildren();
    if (context.hidden) return;
    const text = document.createElement('span');
    text.textContent = focusedId ? `Ticket #${focusedId} · Existing ticket record` : 'Unresolved overdue tickets only';
    const clear = document.createElement('button'); clear.className = 'btn small ghost'; clear.type = 'button';
    clear.textContent = 'Clear ticket selection'; clear.addEventListener('click', () => { clearListContext(); ticketPage = 1; loadTickets(); });
    context.append(text, clear);
  }
  function clearListContext() {
    focusedId = null;
    const wasUrgent = unresolvedOnly; unresolvedOnly = false;
    const url = new URL(location.href); url.searchParams.delete('ticket_id'); url.searchParams.delete('unresolved');
    if (wasUrgent) { url.searchParams.delete('resolution'); url.searchParams.delete('sort'); }
    history.replaceState(null, '', url.pathname + url.search); showContext();
  }
  function prepareList(view) {
    if (!['tickets', 'mine'].includes(view)) { context.hidden = true; return; }
    if (!initialized) {
      if (unresolvedOnly) { node('resolution-filter').value = 'red'; node('ticket-sort').value = 'urgency'; }
      initialized = true;
    }
    if (urgentEntry && view === 'mine') { node('resolution-controls').classList.remove('hidden'); node('ticket-monitoring-help').classList.remove('hidden'); }
    showContext();
  }
  function applyListQuery(query) {
    if (focusedId) query.set('ticket_id', focusedId);
    if (unresolvedOnly && node('resolution-filter').value !== 'red') { unresolvedOnly = false; showContext(); }
    if (unresolvedOnly) {
      query.set('monitor', '1'); query.set('unresolved', '1'); query.set('resolution', 'red'); query.set('sort', node('ticket-sort').value);
    }
  }
  function unavailable(message) {
    ++sequence; count.textContent = '—'; content.setAttribute('aria-busy', 'false'); all.hidden = true; retry.hidden = false;
    const error = document.createElement('p'); error.className = 'error urgent-message'; error.setAttribute('role', 'alert');
    error.textContent = message; content.replaceChildren(error);
  }
  async function refresh() {
    const request = ++sequence, user = currentUser;
    count.textContent = '—'; all.hidden = true; retry.hidden = true;
    content.setAttribute('aria-busy', 'true'); content.textContent = 'Loading urgent tickets…';
    try {
      const data = await api('/dashboard/urgent-tickets');
      if (request !== sequence || currentUser !== user || currentView !== 'dashboard' || window.TicketContinuity?.paused) return;
      count.textContent = data.total.toLocaleString('en-GB');
      const view = listView();
      content.innerHTML = data.tickets.length ? `<ol class="urgent-ticket-list">${data.tickets.map(ticket => `<li><a class="urgent-ticket-link" href="/?view=${view}&ticket_id=${ticket.id}${recoveryHint}"><span class="urgent-ticket-title">#${ticket.id} · ${esc(ticket.title)}</span><span class="urgent-overdue">● Overdue</span><span class="urgent-ticket-meta"><span>System category: ${esc(ticket.system_category || 'Unavailable')}</span><span>Issue: ${esc(ticket.category || 'Not recorded')}</span><span>${esc(ticket.priority)} priority</span></span><span class="urgent-duration">${esc(ticket.overdue_duration)} overdue <span class="muted">(days hh:mm:ss)</span></span></a></li>`).join('')}</ol>`
        : `<p class="urgent-message">${data.unassessed_count ? 'No confirmed urgent tickets. Some outstanding tickets cannot be assessed.' : 'No urgent tickets. All outstanding tickets are within their resolution deadlines.'}</p>`;
      if (data.unassessed_count) {
        const note = document.createElement('p'); note.className = 'muted urgent-message'; note.textContent = `${data.unassessed_count} outstanding ticket(s) have an unavailable requested timestamp or priority and could not be assessed.`;
        content.append(note);
      }
      all.href = `/?view=${view}&resolution=red&sort=urgency&unresolved=1${recoveryHint}`; all.hidden = data.total <= 5;
    } catch (error) {
      if (request !== sequence || currentUser !== user || currentView !== 'dashboard') return;
      unavailable(`Unable to load urgent tickets. ${error.message || 'Please retry.'}`);
    } finally { if (request === sequence) content.setAttribute('aria-busy', 'false'); }
  }
  retry.addEventListener('click', refresh);
  const monitoringView = view => view === 'tickets' || (view === 'mine' && urgentEntry);
  window.TicketUrgent = { refresh, unavailable, prepareList, applyListQuery, clearListContext, monitoringView };
})();
