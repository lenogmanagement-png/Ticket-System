import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('scoped ticket labels distinguish sole Project Hub scope without changing navigation permissions', () => {
  const window = {};
  runInNewContext(readFileSync(new URL('../public/js/modules.js', import.meta.url), 'utf8'), { window });
  const registry = window.LENOGModules;
  for (const role of ['user', 'personnel', 'admin']) {
    const user = { role, ticketing_access: { mode: 'system_focal', system_ids: ['project-hub'] } };
    assert.equal(registry.systemTicketsLabel(user), 'Project Hub Tickets');
    assert.equal(registry.viewsFor(role, user).filter(view => view.id === 'tickets').length, 1);
    assert.equal(registry.systemTicketsLabel({ ...user, ticketing_access: { mode: 'system_focal', system_ids: ['project-hub', 'hr'] } }), 'My System Tickets');
    assert.equal(registry.systemTicketsLabel({ ...user, ticketing_access: { mode: 'system_focal', system_ids: ['hr'] } }), 'My System Tickets');
  }
  for (const access of [undefined, { mode: 'system_focal', system_ids: [] }, { mode: 'super_admin', system_ids: ['project-hub'] }]) {
    assert.equal(registry.systemTicketsLabel({ ticketing_access: access }), 'My System Tickets');
  }
  const admin = { role: 'admin', ticketing_access: { mode: 'super_admin', can_manage_categories: true } };
  assert.equal(registry.viewFor('tickets').label, 'All Tickets');
  assert.ok(registry.viewsFor('admin', admin).some(view => view.id === 'system-categories'));
});
