// Deterministic, fictional TEST DATA. Generated in memory only, never persisted.
// Same 37-field wire shape as the OPS handover. No production OPS records used.
import { opsSchema } from '../contract.js';

export function syntheticCapaReports() {
  return Array.from({ length: 60 }, (_, index) => {
    const n = index + 1;
    const report = Object.fromEntries(Object.keys(opsSchema.$defs.CapaReport.properties).map(key => [key, null]));
    const issued = `2026-${String(1 + Math.floor(index / 28)).padStart(2, '0')}-${String(1 + index % 28).padStart(2, '0')}`;
    const owner = `TEST DATA — ${n % 2 ? 'Alex (Operations)' : 'Sam (Quality)'}`;
    Object.assign(report, {
      id: 900000 + n, capaNo: `TEST-CAPA-${String(n).padStart(4, '0')}`, runningNumber: n,
      dateIssued: issued, capaType: `TEST DATA — ${n % 2 ? 'Equipment' : 'Process Review'}`,
      issuedBy: 'TEST DATA — QA Reviewer', issuedTo: owner,
      nonconformityDescription: `TEST DATA — Simulated issue ${n}; no actual OPS event.`,
      status: n % 3 === 0 ? 'Closed' : 'Open', dateClosed: n % 3 === 0 ? '2026-04-01' : null,
      sourceOfProblem: 'TEST DATA — Isolated development exercise', reportDate: issued,
      problemDescription: `TEST DATA — Demonstration problem ${n}`,
      impactDepartment: 'TEST DATA — Operations', errorDetectedBy: 'TEST DATA — Inspector',
      eventTitle: `TEST DATA — Training scenario ${n}`, rootCause: 'TEST DATA — Synthetic investigation finding',
      correctiveActions: [
        { action: 'TEST DATA — Inspect the simulated equipment', byWhom: owner, byDate: '2026-04-01' },
        { action: 'TEST DATA — Review the synthetic checklist', byWhom: 'TEST DATA — QA Reviewer', byDate: 'TEST DATA — Next simulated shutdown' },
      ],
      preventiveRequired: n % 2 === 0,
      preventiveActions: n % 2 === 0 ? [{ action: 'TEST DATA — Review the demonstration procedure', specific: 'TEST DATA — Update checklist',
        measurable: 'TEST DATA — One review', achievable: 'TEST DATA — Yes', relevant: 'TEST DATA — Training only',
        timeBound: 'TEST DATA — April exercise', byWhom: owner, byDate: '2026-04-15' }] : null,
      closureRemarks: n % 3 === 0 ? 'TEST DATA — Simulated closure, not an operational approval' : null,
      approvedByName: n % 3 === 0 ? 'TEST DATA — Fictional Approver' : null,
      approverComments: n % 3 === 0 ? 'TEST DATA — Recorded comment for display testing only' : null,
      createdAt: `${issued}T08:00:00.000Z`, updatedAt: `${issued}T09:00:00.000Z`,
    });
    return report;
  });
}
