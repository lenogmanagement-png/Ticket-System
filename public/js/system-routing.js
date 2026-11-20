/* Backend-supplied category mappings; no focal identity is encoded in the client. */
window.SystemRouting = (() => {
  const $ = selector => document.querySelector(selector);
  let categories = [], directory = [], adminSequence = 0, optionsSequence = 0, inboxSequence = 0, legacySubmission = false;
  const current = (user, view) => currentUser === user && currentView === view;
  const showError = (selector, message) => { const node = $(selector); node.textContent = message; node.classList.remove('hidden'); };
  function preview() {
    if (legacySubmission) { $('#system-focal-preview').value = 'Admin Triage'; return; }
    const category = categories.find(c => c.id === $('#system-category').value);
    $('#system-focal-preview').value = category?.assignment_preview || 'Select a system category';
  }
  async function loadOptions() {
    const user = currentUser, sequence = ++optionsSequence;
    try {
      const data = await api('/system-categories');
      if (user !== currentUser || sequence !== optionsSequence) return;
      legacySubmission = false;
      $('#system-category').disabled = false;
      $('#system-category').required = true;
      $('.system-routing-row').classList.remove('hidden');
      $('#system-category-help').textContent = 'The selected system determines the focal person or administrator queue. Assignment is confirmed when you submit.';
      categories = user.ticketing_access?.mode === 'system_focal' ? data.categories.filter(c => user.ticketing_access.system_ids.includes(c.id)) : data.categories;
      for (const [selector, first] of [['#system-category', 'Select affected system'], ['#system-category-filter', 'All systems']]) {
        const select = $(selector), selected = select.value;
        select.replaceChildren(new Option(first, ''));
        if (selector === '#system-category') select.options[0].disabled = true;
        categories.forEach(c => select.add(new Option(c.name, c.id)));
        if ([...select.options].some(o => o.value === selected)) select.value = selected;
      }
      preview();
    } catch (err) {
      if (user === currentUser && sequence === optionsSequence) {
        // Only the server's explicit missing-schema response enables fallback.
        // Network, authentication and configuration errors remain errors.
        if (['SYSTEM_CATEGORY_SCHEMA_REQUIRED', 'SYSTEM_CATEGORY_CONFIGURATION_UNAVAILABLE'].includes(err.code)) {
          legacySubmission = true;
          categories = [];
          $('#system-category').value = '';
          $('#system-category').required = false;
          $('#system-category').disabled = true;
          $('.system-routing-row').classList.add('hidden');
          $('#system-category-filter').replaceChildren(new Option('All systems', ''));
          $('#system-category-help').textContent = 'Your ticket will be reviewed by an Admin through Admin Triage. System Category selection is not required.';
          $('#ticket-error').classList.add('hidden');
          preview();
          return;
        }
        $('#system-focal-preview').value = err.code === 'SYSTEM_CATEGORY_SCHEMA_REQUIRED' ? 'Routing setup pending — contact an administrator' : 'Routing unavailable — retry opening this form';
        showError('#ticket-error', err.message);
      }
      throw err;
    }
  }
  function resetPrivateViews() {
    ++adminSequence; ++inboxSequence; directory = [];
    for (const id of ['system-category-list','system-category-editor','ticket-notifications']) document.getElementById(id).replaceChildren();
  }
  const personOptions = selected => '<option value="">Unconfigured</option>' +
    (selected && !directory.some(u => u.id === selected) ? `<option value="${selected}" selected>Inactive account #${selected} — choose an active user</option>` : '') +
    directory.map(u => `<option value="${u.id}" ${u.id === selected ? 'selected' : ''}>${esc(u.name)} (${esc(u.email)})</option>`).join('');
  const queueOptions = selected => ['admin_triage','oebt_admin'].map(q => `<option value="${q}" ${q === selected ? 'selected' : ''}>${q === 'oebt_admin' ? 'OEBT Admin queue' : 'Unassigned / Admin Triage'}</option>`).join('');
  const personId = value => value ? Number(value) : null;
  function editor(category = null) {
    const host = $('#system-category-editor');
    const form = el(`<form class="routing-editor">
      <h2>${category ? 'Edit system category' : 'New system category'}</h2>
      <label>Category name<input name="name" maxlength="100" required value="${esc(category?.name || '')}" /></label>
      <div class="form-row">
        <label>Primary System Focal Person<select name="primary_focal_id">${personOptions(category?.primary_focal_id)}</select></label>
      </div><details><summary>Additional category settings</summary><div class="form-row">
        <label>Backup Focal Person (optional)<select name="backup_focal_id">${personOptions(category?.backup_focal_id)}</select></label>
      </div>
      <div class="form-row">
        <label>Availability<select name="active"><option value="1" ${category?.active !== 0 ? 'selected' : ''}>Active</option><option value="0" ${category?.active === 0 ? 'selected' : ''}>Inactive</option></select></label>
        <label>Fallback queue<select name="default_queue">${queueOptions(category?.default_queue)}</select></label>
      </div>
      </details><div><button type="submit" class="btn primary">Save category</button> <button type="button" class="btn ghost routing-cancel">Cancel</button></div>
      <p class="routing-feedback" role="status"></p>
    </form>`);
    host.replaceChildren(form);
    form.querySelector('.routing-cancel').addEventListener('click', () => host.replaceChildren());
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const user = currentUser, f = form.elements, feedback = form.querySelector('.routing-feedback');
      const button = form.querySelector('[type="submit"]'); button.disabled = true;
      try {
        await api(`/system-categories${category ? '/' + encodeURIComponent(category.id) : ''}`, { method: category ? 'PATCH' : 'POST', body: {
          name: f.name.value, active: f.active.value === '1', primary_focal_id: personId(f.primary_focal_id.value),
          backup_focal_id: personId(f.backup_focal_id.value), default_queue: f.default_queue.value,
        } });
        if (!current(user, 'system-categories')) return;
        host.replaceChildren(); await loadAdmin(); await loadOptions(); announceChange();
      } catch (err) { if (current(user, 'system-categories')) feedback.textContent = err.message; }
      finally { button.disabled = false; }
    });
    form.elements.name.focus();
  }
  async function loadAdmin() {
    const user = currentUser, sequence = ++adminSequence;
    if (!user?.ticketing_access?.can_manage_categories) return;
    $('#system-category-admin-error').classList.add('hidden');
    try {
      const [data, users] = await Promise.all([api('/system-categories?manage=1'), api('/users')]);
      if (!current(user, 'system-categories') || sequence !== adminSequence) return;
      directory = users.users.filter(u => u.status === 'active');
      const nodes = data.categories.map(c => {
        const card = el(`<section class="card"><div class="routing-category-heading"><h2>${esc(c.name)}</h2><span>${c.active ? 'Active' : 'Inactive'} · ${c.open_tickets} open tickets</span></div>
          <p>Current routing: ${esc(c.assignment_preview)}</p><p class="muted">Primary: ${esc(directory.find(u => u.id === c.primary_focal_id)?.name || (c.primary_focal_id ? 'Inactive account' : 'Pending configuration'))} · Backup: ${esc(directory.find(u => u.id === c.backup_focal_id)?.name || (c.backup_focal_id ? 'Inactive account' : 'None'))}</p>
          <button type="button" class="btn small primary routing-edit">Edit category</button>
          <button type="button" class="btn small ghost routing-view-tickets">View tickets</button>
          <button type="button" class="btn small ghost routing-audit">Assignment configuration history</button>
          <div class="routing-history" hidden></div></section>`);
        card.querySelector('.routing-edit').addEventListener('click', () => editor(c));
        card.querySelector('.routing-view-tickets').addEventListener('click', () => {
          const select = $('#system-category-filter');
          if (![...select.options].some(o => o.value === c.id)) select.add(new Option(c.name, c.id));
          select.value = c.id; $('#routing-queue-filter').value = ''; ticketPage = 1; showView('tickets');
        });
        card.querySelector('.routing-audit').addEventListener('click', async () => {
          const host = card.querySelector('.routing-history'); host.hidden = false;
          try {
            const { events } = await api(`/system-categories/${encodeURIComponent(c.id)}/history`);
            if (!current(user, 'system-categories')) return;
            host.textContent = events.length ? events.map(e => `${fmtDate(e.created_at)} · ${e.actor_name || 'Initial configuration'}\nBefore: ${e.before_config || '(new)'}\nAfter: ${e.after_config}`).join('\n\n') : 'No administrator changes recorded. Initial routing is installed by the schema migration.';
          } catch (err) { if (current(user, 'system-categories')) host.textContent = err.message; }
        });
        return card;
      });
      $('#system-category-list').replaceChildren(...nodes);
    } catch (err) { if (current(user, 'system-categories')) showError('#system-category-admin-error', err.message); }
  }
  function addReassignment(node, ticket) {
    const details = el('<details class="routing-reassign"><summary>Reassign ticket (Admin)</summary><div class="routing-reassignment-form"></div></details>');
    node.append(details);
    let loaded = false;
    details.addEventListener('toggle', async () => {
      if (!details.open || loaded) return;
      const user = currentUser, host = details.querySelector('div');
      try {
        const data = await api('/users');
        if (user !== currentUser || !currentUser?.ticketing_access?.can_manage_categories || !node.isConnected) return;
        directory = data.users.filter(u => u.status === 'active');
        const form = el(`<form class="routing-editor">
          <label>Assign to<select name="assigned_to">${personOptions(ticket.assigned_to)}</select></label>
          <label>Queue if unassigned<select name="routing_queue">${queueOptions(ticket.routing_queue)}</select></label>
          <label>Reason<textarea name="reason" required maxlength="5000" rows="2"></textarea></label>
          <button type="submit" class="btn small primary">Save assignment</button><p role="status"></p></form>`);
        host.replaceChildren(form); loaded = true;
        form.addEventListener('submit', async event => {
          event.preventDefault(); const button = form.querySelector('button'); button.disabled = true;
          try {
            const { ticket: updated } = await api(`/tickets/${ticket.id}/assign`, { method: 'POST', body: {
              assigned_to: personId(form.elements.assigned_to.value), routing_queue: form.elements.routing_queue.value, reason: form.elements.reason.value,
            } });
            if (user !== currentUser || !node.isConnected) return;
            node.replaceWith(renderTicket(updated)); announceChange();
          } catch (err) { if (user === currentUser) form.querySelector('[role="status"]').textContent = err.message; }
          finally { button.disabled = false; }
        });
      } catch (err) { if (user === currentUser) host.textContent = err.message; }
    });
  }
  async function loadNotifications() {
    const user = currentUser, sequence = ++inboxSequence;
    try {
      const { notifications, preferences } = await api('/notifications');
      if (!current(user, 'notifications') || sequence !== inboxSequence) return;
      const f = $('#notification-preferences').elements;
      f.assignment.checked = !!preferences.assignment; f.status.checked = !!preferences.status;
      const nodes = notifications.map(n => {
        const row = el(`<article class="routing-notification ${n.read_at ? '' : 'unread'}"><p>${esc(n.message)}</p><p class="muted">${esc(fmtDate(n.created_at))}</p><button type="button" class="btn small ghost">View ticket #${n.ticket_id}</button></article>`);
        row.querySelector('button').addEventListener('click', async () => {
          try {
            await api(`/notifications/${encodeURIComponent(n.id)}/read`, { method: 'PATCH' });
            if (!current(user, 'notifications')) return;
            const target = new URL(location.href); target.searchParams.set('ticket', n.ticket_id); history.replaceState(history.state, '', target);
            showView(user.role === 'user' && n.kind === 'assignment' ? 'assigned' : user.role === 'user' ? 'mine' : 'tickets');
          } catch (err) { if (current(user, 'notifications')) $('#notification-feedback').textContent = err.message; }
        });
        return row;
      });
      $('#ticket-notifications').replaceChildren(...(nodes.length ? nodes : [el('<p class="muted">No ticket notifications.</p>')]));
    } catch (err) { if (current(user, 'notifications')) $('#notification-feedback').textContent = err.message; }
  }
  $('#system-category').addEventListener('change', preview);
  $('#new-system-category').addEventListener('click', () => editor());
  $('#notifications-refresh').addEventListener('click', loadNotifications);
  $('#notification-preferences').addEventListener('submit', async event => {
    event.preventDefault(); const user = currentUser, f = event.target.elements;
    try {
      await api('/notifications/preferences', { method: 'PATCH', body: { assignment: f.assignment.checked, status: f.status.checked } });
      if (current(user, 'notifications')) $('#notification-feedback').textContent = 'Notification preferences saved.';
    } catch (err) { if (current(user, 'notifications')) $('#notification-feedback').textContent = err.message; }
  });
  for (const id of ['system-category-filter','routing-queue-filter']) document.getElementById(id).addEventListener('change', () => { ticketPage = 1; loadTickets(); });
  return { loadOptions, preview, resetPrivateViews, loadAdmin, addReassignment, loadNotifications };
})();
