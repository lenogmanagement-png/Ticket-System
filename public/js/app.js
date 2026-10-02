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

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Human-friendly label for each lifecycle action.
const ACTION_LABELS = {
  acknowledge: 'Acknowledge',
  start: 'Start',
  complete: 'Mark done',
  close: 'Close',
  reopen: 'Reopen',
};

let currentUser = null;

// ---------- auth view ----------
function showAuthError(msg) {
  const e = $('#auth-error');
  e.textContent = msg;
  e.classList.remove('hidden');
}

document.querySelectorAll('.tab').forEach((tab) =>
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    const isLogin = tab.dataset.tab === 'login';
    $('#login-form').classList.toggle('hidden', !isLogin);
    $('#register-form').classList.toggle('hidden', isLogin);
    $('#auth-error').classList.add('hidden');
  })
);

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    const { user } = await api('/auth/login', {
      method: 'POST',
      body: { email: f.email.value, password: f.password.value },
    });
    enterApp(user);
  } catch (err) {
    showAuthError(err.message);
  }
});

$('#register-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    const { user } = await api('/auth/register', {
      method: 'POST',
      body: { name: f.name.value, email: f.email.value, password: f.password.value },
    });
    enterApp(user);
  } catch (err) {
    showAuthError(err.message);
  }
});

// ---------- app view ----------
$('#logout-btn').addEventListener('click', async () => {
  await api('/auth/logout', { method: 'POST' });
  currentUser = null;
  $('#app-view').classList.add('hidden');
  $('#auth-view').classList.remove('hidden');
});

$('#ticket-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const errEl = $('#ticket-error');
  errEl.classList.add('hidden');
  try {
    await api('/tickets', {
      method: 'POST',
      body: { title: f.title.value, description: f.description.value },
    });
    f.reset();
    loadTickets();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

$('#status-filter').addEventListener('change', loadTickets);

function enterApp(user) {
  currentUser = user;
  $('#auth-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  $('#user-label').textContent = `${user.name} · ${user.role}`;
  $('#admin-section').classList.toggle('hidden', user.role !== 'admin');
  loadTickets();
  if (user.role === 'admin') loadUsers();
}

async function loadTickets() {
  const status = $('#status-filter').value;
  const q = status ? `?status=${encodeURIComponent(status)}` : '';
  const container = $('#tickets');
  try {
    const { tickets } = await api(`/tickets${q}`);
    container.innerHTML = '';
    if (!tickets.length) {
      container.appendChild(el('<p class="empty">No tickets yet.</p>'));
      return;
    }
    tickets.forEach((t) => container.appendChild(renderTicket(t)));
  } catch (err) {
    container.innerHTML = '';
    container.appendChild(el(`<p class="error">${esc(err.message)}</p>`));
  }
}

function renderTicket(t) {
  const badgeClass = t.status.replace(/\s+/g, ''); // "In Progress" -> "InProgress"
  const assigned = t.assigned_to_name ? `Assigned: ${esc(t.assigned_to_name)}` : 'Unassigned';
  const node = el(`
    <div class="ticket">
      <div class="ticket-top">
        <div>
          <p class="ticket-title">#${t.id} · ${esc(t.title)}</p>
        </div>
        <span class="badge ${badgeClass}">${esc(t.status)}</span>
      </div>
      <p class="ticket-desc">${esc(t.description)}</p>
      <div class="ticket-meta">
        <span>By ${esc(t.created_by_name)}</span>
        <span>${assigned}</span>
        <span>Updated ${esc(t.updated_at)} UTC</span>
      </div>
      <div class="ticket-actions"></div>
    </div>
  `);

  const actionsEl = node.querySelector('.ticket-actions');
  t.actions.forEach((action) => {
    const btn = el(
      `<button class="btn small ${action === 'close' ? 'primary' : ''}">${ACTION_LABELS[action] || action}</button>`
    );
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/tickets/${t.id}/${action}`, { method: 'POST' });
        loadTickets();
      } catch (err) {
        alert(err.message);
        btn.disabled = false;
      }
    });
    actionsEl.appendChild(btn);
  });

  return node;
}

// ---------- admin: users ----------
async function loadUsers() {
  const container = $('#users');
  try {
    const { users } = await api('/users');
    container.innerHTML = '';
    users.forEach((u) => container.appendChild(renderUser(u)));
  } catch (err) {
    container.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

function renderUser(u) {
  const row = el(`
    <div class="user-row">
      <div class="user-info">
        <div>${esc(u.name)}${u.id === currentUser.id ? ' (you)' : ''}</div>
        <div class="muted">${esc(u.email)}</div>
      </div>
      <select>
        ${['user', 'personnel', 'admin']
          .map((r) => `<option value="${r}" ${r === u.role ? 'selected' : ''}>${r}</option>`)
          .join('')}
      </select>
    </div>
  `);

  const select = row.querySelector('select');
  select.addEventListener('change', async () => {
    const prev = u.role;
    try {
      await api(`/users/${u.id}/role`, { method: 'PATCH', body: { role: select.value } });
      u.role = select.value;
      if (u.id === currentUser.id) {
        // You changed your own role — refresh what the UI exposes.
        currentUser.role = select.value;
        enterApp(currentUser);
      }
    } catch (err) {
      alert(err.message);
      select.value = prev;
    }
  });
  return row;
}

// ---------- bootstrap: restore session if any ----------
(async function init() {
  try {
    const { user } = await api('/auth/me');
    enterApp(user);
  } catch {
    $('#auth-view').classList.remove('hidden');
  }
})();
