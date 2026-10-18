// Keep the working document (including File inputs) alive during reauthentication.
// No tokens, ticket text, or attachments are copied to browser storage.
(() => {
  let paused = false, identity = null, popup = null, loginUrl = null;
  let draftCheck = () => false;
  const banner = document.createElement('div');
  banner.className = 'session-notice hidden';
  banner.setAttribute('role', 'status');
  const message = document.createElement('span');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn small primary';
  button.textContent = 'Continue sign-in';
  banner.append(message, button);
  document.body.append(banner);
  button.addEventListener('click', () => {
    if (popup && !popup.closed) { popup.focus(); return; }
    const url = new URL(loginUrl || '/?login=admin', location.origin);
    if (url.origin !== location.origin) return;
    if (url.pathname === '/api/auth/lenog/login') {
      url.searchParams.set('silent', '0');
      url.searchParams.set('returnTo', '/auth-resumed.html');
    } else {
      url.searchParams.set('resume', '1');
    }
    popup = window.open(url.href, 'ticketing-session', 'popup,width=650,height=750');
    if (!popup) message.textContent = 'Allow the sign-in window, then continue. Your work remains on this page. ';
  });
  window.TicketContinuity = {
    get paused() { return paused; },
    remember(user) { identity = user.id; },
    setDraftCheck(check) { draftCheck = check; },
    stable(update) {
      // Capture immediately before committing a response, so a user who scrolled
      // while the request was pending keeps their latest reading position.
      const x = scrollX, y = scrollY;
      const anchor = [...document.querySelectorAll('[data-ticket-id], [data-capa-id]')].find(node => {
        const rect = node.getBoundingClientRect();
        return rect.bottom > 0 && rect.top < innerHeight;
      });
      const top = anchor?.getBoundingClientRect().top;
      const key = anchor?.hasAttribute('data-ticket-id') ? 'data-ticket-id' : 'data-capa-id';
      const id = anchor?.getAttribute(key);
      const tables = [...document.querySelectorAll('.table-wrap')].map(node => [node.scrollLeft, node.scrollTop]);
      try { update(); } finally {
        document.querySelectorAll('.table-wrap').forEach((node, index) => {
          const [left, tableTop] = tables[index] || [0, 0];
          node.scrollLeft = left; node.scrollTop = tableTop;
        });
        const next = id && document.querySelector(`[${key}="${id}"]`);
        if (next) window.scrollBy(0, next.getBoundingClientRect().top - top);
        else window.scrollTo(x, y);
      }
    },
    expire(url) {
      paused = true;
      loginUrl = url;
      message.textContent = 'Your session ended. Sign in to continue; your current page and unsaved work are retained. ';
      banner.classList.remove('hidden');
    },
    validate(user) {
      if (identity !== null && user.id !== identity) {
        paused = true;
        message.textContent = 'A different account signed in. Return to the original account to continue this work. ';
        banner.classList.remove('hidden');
        return false;
      }
      identity = user.id;
      paused = false;
      banner.classList.add('hidden');
      return true;
    },
  };
  window.addEventListener('beforeunload', event => {
    const dirty = [...document.querySelectorAll('#ticket-form input, #ticket-form textarea, #ticket-form select, .comment-form textarea, .note-box textarea')]
      .some(field => field.type === 'file' ? field.files.length : field.tagName === 'SELECT' ? [...field.options].some(option => option.selected !== option.defaultSelected) : field.value !== field.defaultValue);
    if (dirty || draftCheck()) { event.preventDefault(); event.returnValue = ''; }
  });
})();
