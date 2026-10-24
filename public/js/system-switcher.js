// Framework-independent LOS switcher. Each module supplies a same-origin,
// authenticated UserInfo adapter; the browser never receives LOS access tokens.
(() => {
  function mount(container, { endpoint = '/api/navigation/systems', onOpen = () => {} } = {}) {
    if (typeof endpoint !== 'string' || !/^\/api\/[A-Za-z0-9/_-]+$/.test(endpoint)) throw new Error('Use a same-origin switcher endpoint.');
    container.innerHTML = `<details class="system-switcher">
      <summary class="nav-link" aria-controls="switch-system-list" aria-expanded="false" title="Switch System">
        <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h15m-4-4 4 4-4 4M20 17H5m4-4-4 4 4 4"/></svg>
        <span class="nav-text">Switch System</span><span class="switcher-chevron" aria-hidden="true">›</span>
      </summary>
      <div id="switch-system-list" class="system-switcher-list" aria-label="Authorized LOS systems" aria-live="polite"></div>
    </details>`;
    const details = container.querySelector('details'), summary = container.querySelector('summary'), list = container.querySelector('.system-switcher-list');
    let generation = 0, requestController, expiryTimer;
    function clear() { clearTimeout(expiryTimer); generation++; requestController?.abort(); list.replaceChildren(); list.removeAttribute('aria-busy'); }
    function message(text) {
      const p = document.createElement('p'); p.className = 'switcher-message'; p.textContent = text; list.appendChild(p);
    }
    function selector(value) {
      try {
        const url = new URL(value);
        if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
            || url.username || url.password || url.pathname !== '/switch-system' || url.search || url.hash) return null;
        return url;
      } catch { return null; }
    }
    function fallback(url) {
      if (!url) return;
      const link = document.createElement('a'); link.href = url.href; link.className = 'system-link';
      link.textContent = 'Open LOS system selector'; list.appendChild(link);
    }
    function retry() {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'system-link';
      button.textContent = 'Try again'; button.addEventListener('click', () => load()); list.appendChild(button);
    }
    async function load(retryAuth = true) {
      clear();
      const selected = generation;
      requestController = new AbortController();
      message('Loading your systems…'); list.setAttribute('aria-busy', 'true');
      try {
        const response = await (window.TicketContinuity?.request || fetch)(endpoint, { cache: 'no-store', credentials: 'same-origin', signal: requestController.signal });
        if (response.status === 401 && retryAuth && await window.refreshSessionRole?.()) {
          if (selected !== generation) return;
          return load(false);
        }
        const data = await response.json();
        if (selected !== generation) return;
        list.replaceChildren();
        const central = selector(data.selectorUrl);
        if (!response.ok) {
          message(data.error || 'System switching is temporarily unavailable.'); fallback(central); retry(); return;
        }
        const systems = Array.isArray(data.authorized_systems) ? data.authorized_systems : [];
        if (!central || !Number.isFinite(data.expiresAt) || data.expiresAt <= Date.now()) {
          message('Your system list has expired.'); fallback(central); return;
        }
        let destinations = 0;
        for (const system of systems) {
          if (!Number.isInteger(system.id) || system.id < 1 || system.id > 2147483647
              || typeof system.name !== 'string' || system.href !== new URL(`/switch-system/${system.id}`, central).href) continue;
          const current = system.id === data.current_system_id;
          const link = document.createElement(current ? 'span' : 'a');
          if (current) { link.setAttribute('aria-current', 'true'); link.setAttribute('aria-disabled', 'true'); }
          else { link.href = system.href; destinations++; }
          link.className = 'system-link'; link.textContent = system.name + (current ? ' (current)' : ''); link.title = system.name;
          list.appendChild(link);
        }
        if (!destinations) message('No other authorized systems are available.');
        fallback(central);
        expiryTimer = setTimeout(() => {
          if (selected !== generation) return;
          clear(); message('Your system list has expired.'); fallback(central);
        }, Math.min(data.expiresAt - Date.now(), 2147483647));
      } catch (error) {
        if (error.name === 'AbortError' || selected !== generation) return;
        list.replaceChildren(); message('System switching is temporarily unavailable. Try again.'); retry();
      } finally { if (selected === generation) list.removeAttribute('aria-busy'); }
    }
    details.addEventListener('toggle', () => {
      summary.setAttribute('aria-expanded', String(details.open));
      if (details.open) { onOpen(); load(); } else clear();
    });
    function reset() { clear(); if (details.open) load(); }
    // Never trust a list restored by the browser's back/forward cache.
    window.addEventListener('pageshow', event => { if (event.persisted) reset(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && details.open) reset(); });
    return { reset, close: () => { details.open = false; clear(); summary.setAttribute('aria-expanded', 'false'); } };
  }
  window.LOSSystemSwitcher = { mount };
})();
