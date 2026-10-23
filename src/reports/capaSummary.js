import { summaryPdf } from './summaryPdf.js';
import { displayCapaReference } from '../capa-v2/pdf.js';
import { parseReportFields, parseDraftInputs } from '../capa-v2/reportFields.js';

// Whitelisted dashboard data only: no signatures, evidence URLs, comments or attachments.
export function capaSummary(records, actions, dashboard, user, officialFieldsAvailable) {
  const generatedAt = new Date(), today = generatedAt.toISOString().slice(0, 10);
  const byId = new Map(records.map(record => [record.id, record]));
  const assigned = actions.filter(action => action.proposal_state === 'Assigned');
  const proposed = actions.filter(action => action.proposal_state === 'Proposed');
  const closed = record => record.status === 'Closed';
  const overdue = action => ['Open', 'In Progress'].includes(byId.get(action.capa_id)?.status)
    && action.status !== 'Completed' && action.due_date && action.due_date < today;
  const types = ['Corrective', 'Preventive'];
  const requirement = records.reduce((result, record) => {
    const value = parseReportFields(record.fields_json).preventiveRequired;
    result[value === 'YES' ? 'yes' : value === 'NO' ? 'no' : 'missing']++; return result;
  }, { yes: 0, no: 0, missing: 0 });
  const kpis = [
    ['Total CAPA reports', dashboard.counts.total], ['Open (excludes Draft and Closed)', dashboard.counts.open],
    ['In Progress', dashboard.byStatus['In Progress'] || 0], ['Pending approvals / review', dashboard.byStatus['Pending Review'] || 0],
    ['Approved', dashboard.byStatus.Approved || 0], ['Closed', dashboard.counts.closed],
    ['Real records', dashboard.dataSets.real], ['TEST DATA records (included)', dashboard.dataSets.test],
    ['Overdue confirmed actions', assigned.filter(overdue).length], ['Unconfirmed proposed actions', proposed.length],
  ];
  for (const type of types) {
    const list = assigned.filter(action => action.action_type === type);
    kpis.push([`${type} actions completed / assigned`, `${list.filter(a => a.status === 'Completed').length} / ${list.length}`]);
  }
  if (officialFieldsAvailable) kpis.push(['Preventive required / not required / not recorded', `${requirement.yes} / ${requirement.no} / ${requirement.missing}`]);
  return {
    title: 'CAPA Dashboard Summary', generatedAt,
    period: 'All time through generation; no CAPA dashboard filters exist.',
    scope: user.role === 'admin' ? 'All active CAPA records available to your Administrator account.' : 'Only CAPA records you created or have a confirmed action assignment on.',
    notes: [
      'Retired TEST DATA is excluded, matching the dashboard. Remaining TEST DATA is included and labeled separately. This summary is not an individual ISO CAPA report or an approval document.',
      'Overdue means a confirmed, unfinished action on an Open or In Progress CAPA, with its recorded due date before today in UTC. Due today is not overdue. Proposed and withdrawn actions are excluded from assigned progress.',
      'Action progress and overdue counts are derived from existing action fields. No new workflow decisions or approval identities are inferred. All completion and closure statuses are retained as recorded.',
      ...(officialFieldsAvailable ? [] : ['Preventive requirement details are unavailable in this schema. Action types fall back to their recorded CAPA type.']),
    ], kpis,
    charts: [
      { title: 'CAPA status — existing dashboard counts', rows: Object.entries(dashboard.byStatus) },
      ...types.map(type => ({ title: `${type} assigned action progress`, rows: ['Pending', 'In Progress', 'Completed'].map(status => [status, assigned.filter(a => a.action_type === type && a.status === status).length]) })),
    ],
    tables: [
      { title: 'CAPA register — full authorized dashboard scope',
        columns: [{ label: 'CAPA', width: 1 }, { label: 'Title', width: 2.7 }, { label: 'Type', width: 1 }, { label: 'Status', width: 1.1 },
          { label: 'Issue date', width: 1 }, { label: 'Due date', width: 1 }, { label: 'Data set', width: .8 }],
        rows: records.map(record => {
          const draft = record.status === 'Draft' ? parseDraftInputs(record.fields_json) : null;
          return [displayCapaReference(record.capa_no), draft?.title ?? record.title, record.capa_type, record.status,
            draft?.dateIssued ?? record.date_issued, draft?.dueDate ?? record.due_date, record.is_test_data === 1 ? 'TEST DATA' : 'Real'];
        }) },
      { title: 'Confirmed action tracking',
        note: 'Recorded progress is shown without averaging away unfinished actions. Evidence links and approval signatures are intentionally excluded.',
        columns: [{ label: 'CAPA', width: 1 }, { label: 'Action type', width: 1 }, { label: 'Status', width: 1.1 },
          { label: 'Progress', width: .8 }, { label: 'Due date', width: 1 }, { label: 'Responsible person', width: 2 }, { label: 'Due status', width: 1.1 }],
        rows: assigned.map(a => [displayCapaReference(byId.get(a.capa_id).capa_no), a.action_type, a.status, `${a.progress}%`, a.due_date, a.assigned_name,
          overdue(a) ? 'Overdue' : a.status === 'Completed' ? 'Completed' : closed(byId.get(a.capa_id)) ? 'Closed CAPA' : 'Not overdue']) },
    ],
  };
}

export const renderCapaSummary = value => summaryPdf(value);
