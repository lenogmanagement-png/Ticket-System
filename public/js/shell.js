// Shared presentation for Ticketing views and the submission confirmation page.
(() => {
  const icons = {
    dashboard: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    tickets: '<path d="M4 5h16v5a2 2 0 0 0 0 4v5H4v-5a2 2 0 0 0 0-4Z"/><path d="M15 5v3m0 3v2m0 3v3"/>',
    submit: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M12 7v10m-5-5h10"/>',
    mine: '<path d="M9 4H5v17h14V4h-4M9 3h6v4H9Z"/><path d="M8 12h8m-8 4h5"/>',
    users: '<circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3m1-16a3 3 0 0 1 0 6m2 4a5 5 0 0 1 3 5"/>',
    home: '<path d="m3 10 9-7 9 7M5 9v12h5v-7h4v7h5V9"/>',
    menu: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/>',
    profile: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="9" r="3"/><path d="M6.5 19v-1a5.5 5.5 0 0 1 11 0v1"/>',
    theme: '<path d="M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z"/>',
    capa: '<path d="M9 3h6v4H9Z"/><path d="M9 5H5v16h14V5h-4M8 12l2 2 5-5m-7 9h8"/>',
    uauc: '<path d="M12 3 3 7v5c0 5 9 9 9 9s9-4 9-9V7Z"/><path d="M12 8v5m0 3h.01"/>',
    tracking: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  };
  const icon = key => `<svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[key]}</svg>`;
  const registry = window.LENOGModules;
  const roles = { user: 'User', personnel: 'Management', admin: 'Admin' };
  const root = document.querySelector('#module-shell');
  root.innerHTML = `
    <aside id="module-sidebar" class="module-sidebar" aria-label="Lenog TMS sidebar">
      <a class="sidebar-brand" href="/" aria-label="Lenog TMS">
        <span class="logo-tile"><img src="/images/lenog-shell-logo.png" alt="LENOG logo" width="82" height="92" /></span>
        <span class="brand-copy"><strong>Lenog TMS</strong><small>Ticketing System Management</small></span>
      </a>
      <nav id="nav" class="nav" aria-label="Management navigation"></nav>
    </aside>
    <button id="sidebar-backdrop" class="sidebar-backdrop" type="button" aria-label="Close navigation" tabindex="-1" hidden></button>
    <header class="module-header">
      <button id="sidebar-toggle" class="btn sidebar-toggle" type="button" aria-controls="module-sidebar" aria-expanded="false" aria-label="Open navigation">${icon('menu')}</button>
      <a id="home-btn" class="header-home" href="/api/auth/lenog/home" title="Home — Your Systems">${icon('home')}<span>Home</span></a>
      <div class="header-context"><span>Lenog AMPS</span><strong id="page-heading">Main Dashboard</strong></div>
      <div class="header-actions">
      <button id="theme-toggle" class="btn ghost theme-toggle" type="button" data-theme-toggle aria-label="Switch to Dark Theme" aria-pressed="false">${icon('theme')}<span class="theme-label">Dark Theme</span></button>
      <div class="user-box"><span class="profile-icon" aria-hidden="true">${icon('profile')}</span><span id="user-avatar" class="user-avatar" aria-hidden="true">L</span><span class="profile-copy"><strong id="user-label">LENOG Portal</strong><small id="user-role"></small></span></div>
      </div>
    </header>`;
  TicketingTheme.bind(root);
  const sidebar = document.querySelector('#module-sidebar');
  const toggle = document.querySelector('#sidebar-toggle');
  const backdrop = document.querySelector('#sidebar-backdrop');
  const mobile = matchMedia('(max-width: 760px)');
  let collapsed = false;
  try { collapsed = localStorage.getItem('ticketing-sidebar-collapsed') === 'true'; } catch { /* Storage is optional. */ }
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  function closeMobile(returnFocus = false) {
    document.body.classList.remove('sidebar-open');
    toggle.setAttribute('aria-expanded', String(!mobile.matches && !collapsed));
    toggle.setAttribute('aria-label', mobile.matches ? 'Open navigation' : 'Toggle sidebar');
    backdrop.hidden = true;
    sidebar.inert = mobile.matches;
    if (returnFocus) toggle.focus();
  }
  function syncCollapse() {
    if (!mobile.matches) {
      toggle.setAttribute('aria-expanded', String(!collapsed));
      toggle.setAttribute('aria-label', 'Toggle sidebar');
    }
  }
  syncCollapse();
  closeMobile();
  toggle.addEventListener('click', () => {
    if (!mobile.matches) { toggleCollapsed(); return; }
    if (document.body.classList.contains('sidebar-open')) return closeMobile(true);
    document.body.classList.add('sidebar-open');
    sidebar.inert = false;
    backdrop.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    toggle.setAttribute('aria-label', 'Close navigation');
    sidebar.querySelector('a, button, summary').focus();
  });
  function toggleCollapsed() {
    collapsed = !collapsed;
    document.body.classList.toggle('sidebar-collapsed', collapsed);
    try { localStorage.setItem('ticketing-sidebar-collapsed', String(collapsed)); } catch { /* Storage is optional. */ }
    syncCollapse();
  }
  backdrop.addEventListener('click', () => closeMobile(true));
  mobile.addEventListener('change', () => closeMobile());
  document.addEventListener('keydown', event => {
    if (!mobile.matches || !document.body.classList.contains('sidebar-open')) return;
    if (event.key === 'Escape') closeMobile(true);
    if (event.key === 'Tab') {
      const targets = [...sidebar.querySelectorAll('a, button, summary')].filter(node => node.getClientRects().length);
      const first = targets[0], last = targets[targets.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });
  function setActive(view, heading) {
    document.querySelectorAll('#nav .nav-link').forEach(link => {
      const active = link.dataset.view === view;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    document.querySelectorAll('#nav .module-group').forEach(group => {
      const active = Boolean(group.querySelector('[aria-current="page"]'));
      group.querySelector('summary').classList.toggle('has-active', active);
      if (active) group.open = true;
    });
    const title = heading || registry.viewFor(view)?.label || 'Lenog AMPS';
    document.querySelector('#page-heading').textContent = title;
    document.title = `${title} — Lenog AMPS`;
    closeMobile();
  }
  function renderNavigation(user, onNavigate) {
    document.querySelector('#user-label').textContent = user.name;
    document.querySelector('#user-role').textContent = roles[user.role] || user.role;
    document.querySelector('#user-avatar').textContent = user.name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
    const nav = document.querySelector('#nav');
    nav.replaceChildren();
    function appendView(parent, item) {
      const { id: view } = item;
      const label = view === 'tickets' && user.ticketing_access?.mode === 'system_focal' ? registry.systemTicketsLabel(user) : item.label;
      const link = document.createElement(onNavigate ? 'button' : 'a');
      link.className = 'nav-link';
      link.dataset.view = view;
      link.title = label;
      link.innerHTML = `${icon(item.icon)}<span class="nav-text">${label}</span>${view === 'users' ? '<span id="pending-badge" class="nav-badge hidden"></span>' : ''}`;
      if (onNavigate) { link.type = 'button'; link.addEventListener('click', () => { onNavigate(view); if (mobile.matches) toggle.focus(); }); }
      else link.href = `/?view=${view}`;
      parent.appendChild(link);
    }
    appendView(nav, registry.main);
    registry.modules.forEach(module => {
      if (!registry.visible(module, user.role)) return;
      const views = module.views.filter(view => registry.ticketViewVisible(view, user.role, user));
      if (!views.length) return;
      const group = document.createElement('details');
      group.className = 'module-group';
      group.dataset.module = module.id;
      group.open = module.id === 'ticketing';
      try {
        const saved = localStorage.getItem(`lenog-module-${module.id}-expanded`);
        if (saved !== null) group.open = saved === 'true';
      } catch { /* Storage is optional. */ }
      const summary = document.createElement('summary');
      summary.className = 'module-toggle';
      summary.title = module.label;
      summary.innerHTML = `${icon(module.icon)}<span class="nav-text">${module.label}</span><svg class="module-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m5 6 3 3 3-3"/></svg>`;
      summary.addEventListener('click', event => {
        if (collapsed && !mobile.matches) {
          event.preventDefault();
          toggleCollapsed();
          group.open = true;
        }
      });
      const children = document.createElement('div');
      children.className = 'module-items';
      views.forEach(view => appendView(children, view));
      group.append(summary, children);
      group.addEventListener('toggle', () => {
        try { localStorage.setItem(`lenog-module-${module.id}-expanded`, String(group.open)); } catch { /* Storage is optional. */ }
      });
      nav.appendChild(group);
    });
  }
  function renderInformation(view, onNavigate, user) {
    const panel = document.querySelector('#information-view');
    panel.replaceChildren();
    if (view === 'main') {
      const intro = document.createElement('section');
      intro.className = 'card management-intro';
      intro.innerHTML = '<h1>Lenog AMPS</h1><p class="muted">Your workspace for ticketing, corrective and preventive actions, and safety observations.</p>';
      const grid = document.createElement('div');
      grid.className = 'management-modules';
      registry.modules.forEach(module => {
        if (!registry.visible(module, user?.role)) return;
        const views = module.views.filter(view => registry.visible(view, user?.role));
        if (!views.length) return;
        const card = document.createElement('section');
        card.className = 'card module-overview';
        card.innerHTML = `<span class="module-emblem">${icon(module.icon)}</span><h2>${module.label}</h2><p class="muted">${module.id === 'user-management' ? 'Centralized administration for Ticketing, CAPA and UAUC Management.' : module.id === 'capa' ? 'Manage corrective and preventive actions within Lenog AMPS.' : module.available ? 'Submit requests, track tickets, and follow their progress.' : `Coming Soon. Continue using ${module.source} for this module.`}</p>`;
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'btn ghost';
        link.textContent = module.id === 'user-management' ? 'Manage Users' : module.available ? 'Open Ticket Dashboard' : `Explore ${module.label.split(' ')[0]}`;
        link.addEventListener('click', () => onNavigate(views[0].id));
        card.appendChild(link);
        grid.appendChild(card);
      });
      panel.append(intro, grid);
    } else {
      const module = registry.moduleFor(view);
      const card = document.createElement('section');
      card.className = 'card coming-soon';
      card.innerHTML = `<span class="module-emblem">${icon(module.icon)}</span><p class="availability-label">Coming Soon</p><h1>${registry.viewFor(view).label}</h1><p>${module.label} is being prepared for Lenog AMPS.</p><p class="muted">Continue using ${module.source} for your existing records and workflows.</p>`;
      panel.appendChild(card);
    }
  }
  window.TicketingShell = { renderNavigation, setActive, renderInformation };
  if (document.querySelector('#confirm')) {
    setActive('mine', 'Ticket confirmation');
    // Read the existing session for presentation only; confirmation owns its SSO flow.
    (window.TicketContinuity?.request || fetch)('/api/auth/me', { cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        if (data?.user) { window.TicketContinuity.remember(data.user); renderNavigation(data.user); }
        setActive('mine', 'Ticket confirmation');
      })
      .catch(() => { /* Keep confirmation usable if the profile is unavailable. */ });
  }
})();
