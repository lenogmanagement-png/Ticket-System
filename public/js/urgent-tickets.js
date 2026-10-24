// Refresh only when the existing dashboard refreshes. No additional timer.
(() => {
  const node = id => document.getElementById(id);
  const content = node('urgent-tickets-content'), count = node('urgent-tickets-count');
  const retry = node('urgent-tickets-retry'), all = node('urgent-tickets-all');
  const context = node('urgent-list-context'), params = new URLSearchParams(location.search);
  const urgentEntry = params.get('unresolved') === '1';
  const attentionIndicator = params.get('attention') === '1' ? '' : ['red', 'yellow', 'green'].includes(params.get('resolution')) ? params.get('resolution') : 'red';
  let lastStructure = null, renderedOwner = null;
  let sequence = 0, initialized = false, unresolvedOnly = urgentEntry;
  const recoveryHint = params.get('login') === 'admin' ? '&login=admin' : '';
  let focusedId = /^[1-9]\d*$/.test(params.get('ticket_id') || '') ? params.get('ticket_id') : null;
  function listView() { return currentUser.role === 'user' ? 'mine' : 'tickets'; }
  function showContext() {
    context.hidden = !focusedId && !unresolvedOnly;
    context.replaceChildren();
    if (context.hidden) return;
    const text = document.createElement('span');
    text.textContent = focusedId ? `Ticket #${focusedId} · Existing ticket record` : ({ red: 'Unresolved overdue tickets only', yellow: 'Unresolved near-due tickets only', green: 'Unresolved upcoming tickets only', '': 'Outstanding tickets, overdue first' })[attentionIndicator];
    const clear = document.createElement('button'); clear.className = 'btn small ghost'; clear.type = 'button';
    clear.textContent = 'Clear ticket selection'; clear.addEventListener('click', () => { clearListContext(); ticketPage = 1; loadTickets(); });
    context.append(text, clear);
  }
  function clearListContext() {
    focusedId = null;
    const wasUrgent = unresolvedOnly; unresolvedOnly = false;
    const url = new URL(location.href); url.searchParams.delete('ticket_id'); url.searchParams.delete('unresolved'); url.searchParams.delete('attention');
    if (wasUrgent) { url.searchParams.delete('resolution'); url.searchParams.delete('sort'); }
    history.replaceState(null, '', url.pathname + url.search); showContext();
  }
  function prepareList(view) {
    if (!['tickets', 'mine'].includes(view)) { context.hidden = true; return; }
    if (!initialized) {
      if (unresolvedOnly) { node('resolution-filter').value = attentionIndicator; node('ticket-sort').value = 'urgency'; }
      initialized = true;
    }
    if (urgentEntry && view === 'mine') { node('resolution-controls').classList.remove('hidden'); node('ticket-monitoring-help').classList.remove('hidden'); }
    showContext();
  }
  function applyListQuery(query) {
    if (focusedId) query.set('ticket_id', focusedId);
    if (unresolvedOnly && node('resolution-filter').value !== attentionIndicator) { unresolvedOnly = false; showContext(); }
    if (unresolvedOnly) {
      query.set('monitor', '1'); query.set('unresolved', '1'); query.set('resolution', attentionIndicator); query.set('sort', node('ticket-sort').value);
    }
  }
  function unavailable(message) {
    lastStructure = null;
    ++sequence; count.textContent = '—'; content.setAttribute('aria-busy', 'false'); all.hidden = true; retry.hidden = false;
    const error = document.createElement('p'); error.className = 'error urgent-message'; error.setAttribute('role', 'alert');
    error.textContent = message; content.replaceChildren(error);
  }
  async function refresh({ background = false } = {}) {
    const request = ++sequence, user = currentUser;
    const retained = background && count.textContent !== '—';
    if (!retained) { count.textContent = '—'; all.hidden = true; }
    retry.hidden = true;
    content.setAttribute('aria-busy', 'true'); if (!retained) content.textContent = 'Loading urgent tickets…';
    try {
      const data = await api('/dashboard/urgent-tickets?attention=1');
      if (request !== sequence || currentUser !== user || currentView !== 'dashboard' || window.TicketContinuity?.paused) return;
      count.textContent = data.total.toLocaleString('en-GB');
      const structure = JSON.stringify([data.mode, data.total, data.attention_total, data.unassessed_count,
        data.tickets.map(({ remaining_ms, time_remaining, overdue_ms, overdue_duration, ...ticket }) => ticket)]);
      if (retained && renderedOwner === user && lastStructure === structure) {
        content.querySelectorAll('.urgent-duration').forEach((element, index) => {
          const ticket = data.tickets[index];
          element.textContent = ticket.indicator === 'red' ? `${ticket.overdue_duration} overdue` : `Due in ${ticket.time_remaining}`;
        });
        return;
      }
      renderedOwner = user; lastStructure = structure;
      const view = listView();
      const fallback = data.mode === 'yellow' || data.mode === 'green';
      const heading = fallback ? `<div class="urgent-attention-heading"><h3>${data.mode === 'yellow' ? 'Next Attention Tickets' : 'Upcoming Due Tickets'}</h3><p class="muted">No overdue tickets. Showing ${data.tickets.length} of ${data.attention_total} ${data.mode === 'yellow' ? 'near-due' : 'upcoming'} tickets, closest deadline first.</p></div>` : '';
      content.innerHTML = data.tickets.length ? heading + `<ol class="urgent-ticket-list">${data.tickets.map(ticket => `<li><a class="urgent-ticket-link attention-${ticket.indicator}" href="/?view=${view}&ticket_id=${ticket.id}${recoveryHint}"><span class="urgent-ticket-title">#${ticket.id} · ${esc(ticket.title)}</span><span class="urgent-overdue">● ${esc(ticket.resolution_label)}</span><span class="urgent-ticket-meta"><span>Ticketing · ${esc(ticket.category || 'Not recorded')}</span><span>${esc(ticket.priority)} priority</span></span><span class="urgent-deadline">Deadline: ${esc(ticket.deadline_at || 'Unavailable')}</span><span class="urgent-duration">${ticket.indicator === 'red' ? `${esc(ticket.overdue_duration)} overdue` : `Due in ${esc(ticket.time_remaining)}`} <span class="muted">(days hh:mm:ss)</span></span></a></li>`).join('')}</ol>`
        : `<p class="urgent-message">${data.unassessed_count ? 'No confirmed urgent or upcoming attention tickets found. Some outstanding tickets cannot be assessed.' : 'No urgent or upcoming attention tickets found.'}</p>`;
      if (data.unassessed_count) {
        const note = document.createElement('p'); note.className = 'muted urgent-message'; note.textContent = `${data.unassessed_count} outstanding ticket(s) have an unavailable requested timestamp or priority and could not be assessed.`;
        content.append(note);
      }
      all.href = data.mode === 'red' && data.tickets.some(ticket => ticket.indicator === 'yellow')
        ? `/?view=${view}&attention=1&sort=urgency&unresolved=1${recoveryHint}`
        : `/?view=${view}&resolution=${data.mode}&sort=urgency&unresolved=1${recoveryHint}`;
      all.textContent = 'View All Attention Tickets';
      all.hidden = !data.tickets.length;
    } catch (error) {
      if (request !== sequence || currentUser !== user || currentView !== 'dashboard') return;
      if (retained) { retry.hidden = false; retry.title = 'Updates unavailable. Showing last loaded attention tickets.'; return false; }
      unavailable(`Unable to load urgent tickets. ${error.message || 'Please retry.'}`);
      return false;
    } finally { if (request === sequence) content.setAttribute('aria-busy', 'false'); }
  }
  retry.addEventListener('click', refresh);
  const monitoringView = view => view === 'tickets' || (view === 'mine' && urgentEntry);
  window.TicketUrgent = { refresh, unavailable, prepareList, applyListQuery, clearListContext, monitoringView };
})();
