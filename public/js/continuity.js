// Keep the working document (including File inputs) alive during reauthentication.
// No tokens, ticket text, or attachments are copied to browser storage.
(() => {
  let paused = false, identity = null, popup = null, loginUrl = null;
  let draftCheck = () => false;
  let renewalInFlight = null, lastRenewalAttempt = 0, lastCredential = null, serverOffset=0;
  const observe=hint=>{if(Number.isFinite(hint?.serverNow))serverOffset=hint.serverNow-Date.now();return hint;};
  const now=()=>Date.now()+serverOffset;
  const due = (renewal,leadMs=180000) => renewal && renewal.absoluteExpiresAt > now()
    && (renewal.recoverable || (Number.isFinite(renewal.expiresAt)
      && renewal.expiresAt > now() && renewal.expiresAt - now() <= leadMs));
  async function renew(renewal,{leadMs=180000}={}) {
    observe(renewal);
    if (identity === null || document.hidden || !due(renewal,leadMs)) return null;
    if (renewalInFlight) return renewalInFlight;
    // A newly expired token after a successful pre-expiry attempt needs its
    // own recovery attempt; a cached success must never authorize a request.
    const credential=`${renewal.expiresAt||'expired'}:${Boolean(renewal.recoverable)}:${renewal.strategy||'authorization_code'}`;
    if (Date.now()-lastRenewalAttempt<60000&&lastCredential===credential)return null;
    lastCredential=credential;
    lastRenewalAttempt = Date.now();
    const originalIdentity = identity;
    const attempt = async () => {
      // Another tab may have already renewed while this tab waited for the lock.
      const response = await fetch('/api/auth/me', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      if (!response.ok && response.status !== 401) return null;
      const current = await response.json();observe(current.renewal);
      if (identity !== originalIdentity) return false;
      if (response.status === 401) {
        if (!current.renewal?.recoverable || current.renewal.userId !== originalIdentity || !due(current.renewal,leadMs)) return false;
      } else if (current.user?.id !== originalIdentity) return false;
      if (!due(current.renewal,leadMs)) return true;
      if(current.renewal?.strategy==='refresh_token'){
        const refreshed=await fetch('/api/auth/renew',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}',cache:'no-store',signal:AbortSignal.timeout(15000)});
        if(!refreshed.ok)return refreshed.status===401?false:null;
        const result=await refreshed.json();observe(result.renewal);
        return identity===originalIdentity&&result.user?.id===originalIdentity&&window.TicketContinuity.validate(result.user);
      }
      return new Promise(resolve => {
        const frame = document.createElement('iframe');
        frame.hidden = true;
        frame.title = 'Renew LENOG session';
        const finish = success => {
          clearTimeout(timer);
          window.removeEventListener('message', receive);
          frame.remove();
          resolve(success);
        };
        const receive = async event => {
          if (event.origin !== location.origin || event.source !== frame.contentWindow
              || event.data?.type !== 'ticketing-session-renewed') return;
          // prompt=none login_required is ambiguous in an embedded context:
          // browsers may withhold the Portal cookie despite a valid LOS login.
          if (!event.data.ok) return finish(['identity_mismatch', 'deleted', 'rejected', 'access_denied', 'expired'].includes(event.data.error) ? false : null);
          // A frame message alone never authenticates the working document.
          try {
            const check = await fetch('/api/auth/me', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
            if (!check.ok) return finish(check.status === 401 ? false : null);
            const result = await check.json();
            finish(identity === originalIdentity && result.user?.id === originalIdentity && window.TicketContinuity.validate(result.user));
          } catch { finish(null); }
        };
        const timer = setTimeout(() => finish(null), 20000);
        window.addEventListener('message', receive);
        frame.src = '/api/auth/lenog/login?background=1';
        document.body.append(frame);
      });
    };
    // Coordinate rotating OIDC state/cookies across tabs when Web Locks exists.
    renewalInFlight = (navigator.locks
      ? navigator.locks.request('ticketing-session-renewal', {}, attempt)
      : attempt()).catch(() => null).finally(() => { renewalInFlight = null; });
    return renewalInFlight;
  }
  // Hold a shared lock for ordinary requests while OIDC uses the exclusive
  // lock. A late response using the old session ID must not race its rotation.
  async function request(url, options = {}) {
    if (renewalInFlight) await renewalInFlight;
    const timeout = (options.method && options.method !== 'GET') || /(?:\.pdf|\/pdf)(?:\?|$)/.test(url) ? 60000 : 15000;
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)])
      : AbortSignal.timeout(timeout);
    const send = () => fetch(url, { ...options, signal });
    if (!navigator.locks) return send();
    return navigator.locks.request('ticketing-session-renewal', {
      mode: url === '/api/auth/logout' ? 'exclusive' : 'shared', signal,
    }, send);
  }
  window.addEventListener('online', () => { lastRenewalAttempt = 0; });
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
    renew, request,observe,
    async verify(){const response=await request('/api/auth/me',{cache:'no-store'});const result=await response.json().catch(()=>({}));observe(result.renewal);return {status:response.status,...result};},
    get paused() { return paused; },
    get userId() { return identity; },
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
      message.textContent = 'Session expired — please sign in again. Your current page and unsaved work are retained. ';
      banner.classList.remove('hidden');
    },
    unavailable(url) {
      loginUrl = url;
      message.textContent = 'Unable to renew LENOG authentication automatically. Your work is retained; retrying in the background. You can also continue sign-in. ';
      banner.classList.remove('hidden');
    },
    validate(user) {
      if (identity !== null && user.id !== identity) {
        paused = true;
        window.CapaViews?.lockIdentity(true);
        message.textContent = 'A different account signed in. Return to the original account to continue this work. ';
        banner.classList.remove('hidden');
        return false;
      }
      const resuming=paused;identity = user.id;
      paused = false;
      window.CapaViews?.lockIdentity(false);
      banner.classList.add('hidden');
      if(resuming)queueMicrotask(()=>window.dispatchEvent(new Event('ticketing-session-resumed')));
      return true;
    },
  };
  window.addEventListener('message', async event => {
    if (event.origin !== location.origin || !popup || event.source !== popup || event.data?.type !== 'ticketing-session-resumed') return;
    try {
      const restored = window.refreshSessionRole ? await window.refreshSessionRole() : await (async () => {
        const response = await request('/api/auth/me', { cache: 'no-store' });
        return response.ok && window.TicketContinuity.validate((await response.json()).user);
      })();
      if (restored) window.dispatchEvent(new Event('ticketing-session-resumed'));
    } catch { /* The sign-in button stays available for a controlled retry. */ }
  });
  window.addEventListener('beforeunload', event => {
    const dirty = [...document.querySelectorAll('#ticket-form input, #ticket-form textarea, #ticket-form select, .comment-form textarea, .note-box textarea')]
      .some(field => field.type === 'file' ? field.files.length : field.tagName === 'SELECT' ? [...field.options].some(option => option.selected !== option.defaultSelected) : field.value !== field.defaultValue);
    if (dirty || draftCheck()) { event.preventDefault(); event.returnValue = ''; }
  });
})();
