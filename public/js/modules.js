// Frontend navigation only. Each future module adds its views here.
(() => {
  const modules = [
    { id: 'ticketing', label: 'Ticketing Management', icon: 'tickets', available: true, views: [
      { id: 'dashboard', label: 'Ticket Dashboard', icon: 'dashboard' },
      { id: 'tickets', label: 'All Tickets', icon: 'tickets', roles: ['personnel', 'admin'] },
      { id: 'submit', label: 'Submit a Ticket', icon: 'submit' },
      { id: 'mine', label: 'My Requests', icon: 'mine' },
      { id: 'assigned', label: 'Assigned to Me', icon: 'tickets' },
      { id: 'system-categories', label: 'System Categories', icon: 'users', roles: ['admin'] },
      { id: 'notifications', label: 'Notifications', icon: 'tracking' },
    ] },
    { id: 'capa', label: 'CAPA Management', icon: 'capa', source: 'LENOG Management System', views: [
      { id: 'capa-dashboard', label: 'CAPA Dashboard', icon: 'dashboard' },
      { id: 'capa-register', label: 'CAPA Register', icon: 'mine' },
      { id: 'capa-submit', label: 'Submit CAPA', icon: 'submit' },
      { id: 'capa-actions', label: 'Action Tracking', icon: 'tracking' },
    ] },
    { id: 'uauc', label: 'UAUC Management', icon: 'uauc', source: 'LENOG HSE Management System', views: [
      { id: 'uauc-dashboard', label: 'UAUC Dashboard', icon: 'dashboard' },
      { id: 'uauc-register', label: 'UAUC Register', icon: 'mine' },
      { id: 'uauc-submit', label: 'Submit Observation', icon: 'submit' },
      { id: 'uauc-actions', label: 'Action Tracking', icon: 'tracking' },
    ] },
    { id: 'user-management', label: 'User Management', icon: 'users', available: true, roles: ['admin'], views: [
      { id: 'users', label: 'Manage Users', icon: 'users', roles: ['admin'] },
    ] },
  ];
  const main = { id: 'main', label: 'Main Dashboard', icon: 'dashboard' };
  const visible = (view, role) => !view.roles || view.roles.includes(role);
  const ticketViewVisible = (view, role, user) => {
    if (view.id === 'system-categories' && user?.ticketing_access) return user.ticketing_access.can_manage_categories;
    if (view.id === 'assigned' && user?.ticketing_access?.mode === 'system_focal') return false;
    if (view.id === 'tickets' && user?.ticketing_access?.mode === 'system_focal') return true;
    return visible(view, role);
  };
  const viewsFor = (role, user) => [main, ...modules.filter(module => visible(module, role)).flatMap(module => module.views.filter(view => ticketViewVisible(view, role, user)))];
  const moduleFor = view => modules.find(module => module.views.some(item => item.id === view));
  const viewFor = view => [main, ...modules.flatMap(module => module.views)].find(item => item.id === view);
  const systemTicketsLabel = user => {
    const access = user?.ticketing_access;
    return access?.mode === 'system_focal' && access.system_ids?.length === 1 && access.system_ids[0] === 'project-hub'
      ? 'Project Hub Tickets' : 'My System Tickets';
  };
  window.LENOGModules = { modules, main, visible, ticketViewVisible, viewsFor, moduleFor, viewFor, systemTicketsLabel };
})();
