// Confirmation page shown in a new tab after a ticket is submitted.
// Re-checks the ticket periodically so the requester can watch it progress.
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );

function fmtDate(s) {
  if (!s) return '';
  const d = new Date(s.replace(' ', 'T') + 'Z');
  if (isNaN(d)) return s;
  return d.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

const STEPS = [
  ['New', 'Received', 'Your inquiry is logged and waiting for the team.'],
  ['Acknowledged', 'Acknowledged', 'A staff member has picked it up.'],
  ['In Progress', 'In progress', 'Work is under way.'],
  ['Done', 'Done', 'The job has been completed.'],
  ['Closed', 'Closed', 'The ticket is closed.'],
];

const box = document.getElementById('confirm');
const pageParams = new URLSearchParams(location.search);
const id = Number(pageParams.get('id'));
const ssoError = pageParams.get('sso_error');
if (ssoError) {
  pageParams.delete('sso_error');
  const returnTo = location.pathname + '?' + pageParams;
  const retry = `/api/auth/lenog/login?silent=0&returnTo=${encodeURIComponent(returnTo)}`;
  const messages = {
    deleted: 'This Ticketing account has been removed. Please contact an admin.',
    rejected: 'Ticketing access has been revoked. Please contact an admin.',
    unverified_email: 'LENOG must verify your email before linking your Ticketing account.',
    identity_mismatch: 'Your Ticketing identity could not be linked safely. Please contact an admin.',
  };
  box.innerHTML = `<p class="error">${esc(messages[ssoError] || 'LENOG could not authorize Ticketing access. Please try again or contact an admin.')}</p>
    <p><a href="${esc(retry)}">Continue with LENOG Portal</a></p>`;
}

let loadSequence = 0;
let lastTicket = null;
async function load(retryAuth=true) {
  const sequence = ++loadSequence;
  if (!id) {
    box.innerHTML = '<p class="error">No ticket specified.</p>';
    return;
  }
  let res;
  if(window.TicketContinuity.userId===null&&window.TicketContinuity.verify){
    try{const session=await window.TicketContinuity.verify();
      if(session.status===200){if(!window.TicketContinuity.validate(session.user))return;}
      else if(session.status!==401)return;
    }catch{return;}
  }
  if (window.TicketContinuity.paused) {
    try {
      const session = await (window.TicketContinuity?.request || fetch)('/api/auth/me', { cache: 'no-store' });
      if (!session.ok || !window.TicketContinuity.validate((await session.json()).user)) return;
    } catch { return; }
  }
  try {
    res = await (window.TicketContinuity?.request || fetch)(`/api/tickets/${id}`, { cache: 'no-store' });
  } catch {
    if (sequence !== loadSequence) return;
    if (!lastTicket) box.innerHTML = '<p class="error">Ticketing is temporarily unreachable. Your saved ticket is retained; this page will retry automatically.</p>';
    return;
  }
  const data = await res.json().catch(() => ({}));
  if (sequence !== loadSequence) return;
  if (res.status === 401) {
    // Confirmation pages share the same bound renewal as the main shell.
    if(window.TicketContinuity.verify)try{let session=await window.TicketContinuity.verify();
      if(session.status===401&&session.renewal?.recoverable){
        const renewed=await window.TicketContinuity.renew(session.renewal);
        session=await window.TicketContinuity.verify();
        if(session.status===401&&renewed===null){window.TicketContinuity.unavailable?.(data.loginUrl);return;}
      }
      if(session.status===200&&window.TicketContinuity.validate(session.user)){if(sequence===loadSequence&&retryAuth)return load(false);return;}
      if(session.status!==401)return;
    }catch{return;}
    window.TicketContinuity.expire(data.loginUrl);
    return;
  }
  if (!res.ok) {
    if (res.status >= 500 && lastTicket) return;
    lastTicket = null;
    box.innerHTML = `<p class="error">${esc(data.error || 'Could not load ticket.')}</p>
      <p><a href="/">Go to LENOG Management System</a></p>`;
    return;
  }
  const snapshot = JSON.stringify(data.ticket);
  if (snapshot !== lastTicket) {
    window.TicketContinuity.stable(() => render(data.ticket));
    lastTicket = snapshot;
  }
}

function render(t) {
  const current = STEPS.findIndex(([s]) => s === t.status);
  box.innerHTML = `
    <div class="confirm-hero">
      <div class="confirm-check" aria-hidden="true">✓</div>
      <h1>Your inquiry is in the system</h1>
      <p class="muted">Keep this reference number to follow up.</p>
      <div class="confirm-ref">Ticket #${t.id}</div>
    </div>

    <ol class="steps">
      ${STEPS.map(
        ([, label, hint], i) => `<li class="${i < current ? 'past' : i === current ? 'current' : ''}">
          <span class="step-dot">${i < current ? '✓' : i + 1}</span>
          <span><strong>${esc(label)}</strong><span class="muted step-hint">${esc(hint)}</span></span>
        </li>`
      ).join('')}
    </ol>

    <dl class="rec-grid">
      <div class="rec-field"><dt>Request</dt><dd>${esc(t.title)}</dd></div>
      <div class="rec-field"><dt>Details</dt><dd>${esc(t.description)}</dd></div>
      ${t.attachment ? `<div class="rec-field"><dt>Attachment</dt><dd>${AttachmentUI.html(t.attachment)}</dd></div>` : ''}
      <div class="rec-field"><dt>Department</dt><dd>${esc(t.department || '—')}</dd></div>
      ${t.location ? `<div class="rec-field"><dt>Location</dt><dd>${esc(t.location)}</dd></div>` : ''}
      <div class="rec-field"><dt>Category</dt><dd>${esc(t.category)}</dd></div>
      <div class="rec-field"><dt>Priority</dt><dd>${esc(t.priority)}</dd></div>
      <div class="rec-field"><dt>Submitted</dt><dd>${esc(fmtDate(t.created_at))} by ${esc(t.created_by_name)}</dd></div>
      <div class="rec-field"><dt>Status</dt><dd><span class="badge ${t.status.replace(/\s+/g, '')}">${esc(t.status)}</span>${
        t.assigned_to_name ? ` · handled by ${esc(t.assigned_to_name)}` : ''
      }</dd></div>
      ${t.resolution_note ? `<div class="rec-field"><dt>Resolution</dt><dd>${esc(t.resolution_note)}</dd></div>` : ''}
    </dl>

    <div class="confirm-actions">
      <a class="btn primary" href="/?view=mine">View my requests</a>
      <a class="btn ghost" href="/?view=submit">Submit another</a>
      <button class="btn ghost" id="print-confirmation">Print</button>
    </div>
    <p class="muted confirm-foot">This page updates automatically as the team works on your request.</p>
  `;
  document.getElementById('print-confirmation').addEventListener('click', () => window.print());
}

if (!ssoError) {
  load();
  setInterval(() => !document.hidden && load(), 20000);
}
