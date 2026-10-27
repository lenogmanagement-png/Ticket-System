import { stableSummary, sendSummary, reportError } from '../reports/snapshot.js';
import { capaSummary, renderCapaSummary } from '../reports/capaSummary.js';
import { seedCapaV2TestData } from './testData.js';
import { generateCapaReport, displayCapaReference } from './pdf.js';
import { REPORT_FIELDS, REQUIRED_REPORT_FIELDS, requireInitialReportFields, validateReportFields, parseReportFields, parseDraftInputs } from './reportFields.js';
import { Router, asyncHandler } from '../asyncRouter.js';
import { checkNumber, manualNumber, nextNumber, numericSeries, unnumbered } from './numbering.js';
import { randomUUID, createHash } from 'node:crypto';
import { CapaError } from '../capa/errors.js';
import { validateProposals, requireCompleteActions } from './actionProposals.js';
import { reportDecisions } from './reviewDetails.js';
import { objectBody, dateFilter, queryText } from '../requestValidation.js';

export const CAPA_STATUSES = ['Draft', 'Open', 'In Progress', 'Pending Review', 'Approved', 'Closed'];
const ACTION_STATUSES = ['Pending', 'In Progress', 'Completed'];
const TYPES = ['Corrective', 'Preventive'];
const staff = user => user.role === 'admin';
const fail = (status, message) => { throw new CapaError(status, 'CAPA_V2_ERROR', message); };
const id = value => {
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) fail(400, 'Invalid CAPA record ID.');
  return Number(value);
};
const text = (value, name, max = 5000, required = true) => {
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) fail(400, `${name} is required and must contain at most ${max} characters.`);
  return value.trim();
};
const manualApprovalFields=['approvedBy','approvedById','approvalDate','approvalTimestamp','approvalDecision','approverName','approverId','review','reviewDetails'];
const rejectManualApproval = body => {
  if(manualApprovalFields.some(key=>Object.hasOwn(body,key)))fail(403,'Approval identity, date and decision are recorded only by the authenticated Administrator workflow.');
};
const rejectReviewFields = body => {
  rejectManualApproval(body);
  if(['closureRemarks','approverComments'].some(key=>Object.hasOwn(body,key)))fail(403,'Only the authorized Administrator review workflow may save closure remarks and approver comments.');
};
function fields(body, incomplete = false) {
  const title = text(body.title ?? '', 'Title', 200, !incomplete);
  const description = text(body.description ?? '', 'Description', 20000, !incomplete);
  const department = text(body.department ?? '', 'Impacted Department', 5000, !incomplete);
  const capaType = body.capaType || (incomplete ? 'Corrective' : undefined);
  if (!TYPES.includes(capaType)) fail(400, 'Choose Corrective or Preventive CAPA.');
  const dateIssued = dateFilter(body.dateIssued, 'Date issued');
  const proposedDates = (Array.isArray(body.proposedActions) ? body.proposedActions : []).filter(a=>!(a?.actionType==='Preventive'&&body.reportFields?.preventiveRequired==='NO')).map(a => a?.dueDate).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d || '')).sort();
  const dueDate = dateFilter(body.dueDate || proposedDates.at(-1) || dateIssued, 'Due date');
  if (!incomplete && (!dateIssued || !dueDate || dueDate < dateIssued)) fail(400, 'Valid issue and due dates are required; due date cannot precede issue date.');
  const rootCause = text(body.rootCause ?? '', 'Root cause', 5000, false);
  const values = { title, description, department, capaType, dateIssued: dateIssued || '', dueDate: dueDate || '', rootCause };
  if (!incomplete) return values;
  // Existing non-null/length/date constraints remain intact. The exact incomplete
  // inputs are saved separately, and always used for Draft forms and PDFs.
  const issued = dateIssued || dueDate || new Date().toISOString().slice(0,10);
  return { ...values, title: title || ' ', description: description || ' ', dateIssued: issued, dueDate: dueDate&&dueDate>=issued?dueDate:issued, draftInputs: values };
}

export function createCapaV2Router({ db, resolveUser = async user => user, listUsers, activePerson, testSeedApproved = false, officialFieldsAvailable = false, proposedActionsAvailable = false }) {
  const router = Router();
  const renderReport=report=>generateCapaReport(report);
  router.use(asyncHandler(async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!req.user || req.session?.userId !== req.user.id) return res.status(401).json({ code: 'CAPA_SESSION_REQUIRED', error: 'Sign in to LENOG Management System to view CAPA.' });
    if (req.get('X-LENOG-CAPA-Test-Scenario')) return res.status(400).json({ error: 'Simulation scenarios are unavailable in native CAPA.' });
    req.capaUser = await resolveUser(req.user);
    if (!req.capaUser) return res.status(403).json({ code: 'CAPA_ACCOUNT_UNMAPPED', error: 'Your Management account has no unambiguous CAPA database identity. Contact an administrator.' });
    const owner=req.get('X-LENOG-CAPA-Owner');
    if(owner!==undefined&&String(req.capaUser.id)!==owner)return res.status(403).json({code:'CAPA_IDENTITY_CHANGED',error:'This CAPA work belongs to the original account. Sign in with that account to continue.'});
    next();
  }));
  const scope = (user, alias = 'r') => staff(user)
    ? { sql: '1 = 1', params: [] }
    : { sql: `(${alias}.created_by = ? OR EXISTS (SELECT 1 FROM capa_v2_actions scoped WHERE scoped.capa_id = ${alias}.id AND scoped.assigned_to = ?${proposedActionsAvailable ? " AND scoped.proposal_state = 'Assigned'" : ''}))`, params: [user.id, user.id] };
  const active = "NOT EXISTS (SELECT 1 FROM capa_v2_events retirement WHERE retirement.capa_id = r.id AND retirement.action = 'retire_test')";
  const requireActive = record => { if (record.retired === 1) fail(409, 'This test CAPA has been retired and is read-only.'); };
  const row = async (recordId, user, lock = false) => {
    const access = scope(user);
    const sql = `SELECT r.*, u.name AS creator_name, u.department AS issuing_department, CASE WHEN ${active} THEN 0 ELSE 1 END AS retired FROM capa_v2_records r JOIN users u ON u.id = r.created_by WHERE r.id = ? AND ${access.sql}`;
    let record = await db.prepare(`${sql}${lock && db.kind === 'postgres' ? ' FOR UPDATE OF r' : ''}`).get(id(recordId), ...access.params);
    // A waiting writer rechecks visibility against the committed assignment,
    // as well as the current version, after acquiring the PostgreSQL row lock.
    if (record && lock && db.kind === 'postgres') record = await db.prepare(sql).get(id(recordId), ...access.params);
    if (!record) fail(404, 'CAPA record not found.');
    return record;
  };
  const actions = async recordId => {
    const list=await db.prepare(officialFieldsAvailable
      ? 'SELECT a.*, u.name AS assigned_name, COALESCE(t.action_type,r.capa_type) AS action_type FROM capa_v2_actions a JOIN users u ON u.id = a.assigned_to JOIN capa_v2_records r ON r.id = a.capa_id LEFT JOIN capa_v2_action_types t ON t.action_id = a.id WHERE a.capa_id = ? ORDER BY a.id'
      : 'SELECT a.*, u.name AS assigned_name FROM capa_v2_actions a JOIN users u ON u.id = a.assigned_to WHERE a.capa_id = ? ORDER BY a.id').all(recordId);
    // Count retained withdrawn rows too: removing a draft proposal never
    // renumbers the already-saved actions that follow it in the ISO table.
    const numbers={};return list.map(action=>({...action,action_number:numbers[action.action_type]=(numbers[action.action_type]||0)+1})).filter(action=>action.proposal_state!=='Withdrawn');
  };
  const saveDetails = async (recordId, value, draftInputs) => {
    if (value === undefined) return;
    if (!officialFieldsAvailable) fail(503, 'Official report fields are not available yet. Existing CAPA functions remain available.');
    const json = JSON.stringify({ ...validateReportFields(value), ...(draftInputs ? { _draftInputs: draftInputs } : {}) });
    const previous = await db.prepare('SELECT capa_id FROM capa_v2_report_details WHERE capa_id = ?').get(recordId);
    if (previous) await db.prepare('UPDATE capa_v2_report_details SET fields_json = ? WHERE capa_id = ?').run(json, recordId);
    else await db.prepare('INSERT INTO capa_v2_report_details(capa_id,fields_json) VALUES (?,?)').run(recordId, json);
  };
  const actionType = (value, fallback) => {
    if (value === undefined) return fallback;
    if (!officialFieldsAvailable) fail(503, 'Action categories are not available yet.');
    if (!TYPES.includes(value)) fail(400, 'Choose Corrective or Preventive action.');
    return value;
  };
  const saveActionType = async (actionId, type) => {
    if (!officialFieldsAvailable) return;
    const previous = await db.prepare('SELECT action_id FROM capa_v2_action_types WHERE action_id = ?').get(actionId);
    if (previous) await db.prepare('UPDATE capa_v2_action_types SET action_type = ? WHERE action_id = ?').run(type, actionId);
    else await db.prepare('INSERT INTO capa_v2_action_types(action_id,action_type) VALUES (?,?)').run(actionId, type);
  };
  const permissions = (record, user, assigned) => {
    if (record.retired === 1) return Object.fromEntries(['submit','edit','assign','submitReview','approve','reject','close','reopen','editReview','comment','retire','classifyTest'].map(key => [key,false]));
    const writable = ['Open', 'In Progress'].includes(record.status);
    const independent = staff(user) && record.created_by !== user.id && !assigned.some(action => action.proposal_state!=='Proposed'&&action.assigned_to === user.id);
    return { submit: record.status === 'Draft' && record.created_by === user.id, edit: record.status === 'Draft' && record.created_by === user.id, assign: writable && staff(user),
      submitReview: writable && (staff(user) || record.created_by === user.id) && assigned.length > 0 && assigned.every(action => action.proposal_state!=='Proposed'&&action.status === 'Completed'),
      approve: independent && record.status === 'Pending Review', reject: independent && record.status === 'Pending Review',
      close: independent && record.status === 'Approved', reopen: user.role === 'admin' && record.status === 'Closed',
      editReview: independent && ['Approved','Closed'].includes(record.status),
      comment: record.status !== 'Closed', retire: staff(user) && record.is_test_data === 1, classifyTest: staff(user) && record.is_test_data === 0 };
  };
  const decorate = async (record, user, full = false) => {
    const assigned = (await actions(record.id)).map(action=>action.proposal_state==='Proposed'?{...action,assigned_to:null,assigned_name:action.proposed_personnel,description:action.description.trim(),due_date:action.proposed_due_date,status:'Proposed'}:action);
    const details = officialFieldsAvailable ? await db.prepare('SELECT fields_json FROM capa_v2_report_details WHERE capa_id = ?').get(record.id) : null;
    const draftInputs = record.status === 'Draft' ? parseDraftInputs(details?.fields_json) : null;
    const result = { ...record, isTestData: record.is_test_data === 1, testLabel: record.is_test_data === 1 ? 'TEST DATA' : '', capaNo: unnumbered(record.capa_no) ? '' : record.capa_no, capaType: record.capa_type, dateIssued: record.date_issued,
      issuingDepartment: record.issuing_department || '', issuingDepartmentSource: record.issuing_department ? 'issuer_account' : 'missing',
      issuedBy: record.creator_name, issuedTo: record.department, nonconformityDescription: record.description,
      responsiblePersonnel: [...new Set(assigned.map(action => `${action.assigned_name||'Not recorded'}${action.proposal_state==='Proposed'?' (proposed)':''}`))].join(', '),
      rootCause: record.root_cause, createdAt: record.created_at, updatedAt: record.updated_at,
      correctiveActions: assigned.map(action => ({ action: action.description, byWhom: action.assigned_name, byDate: action.due_date })),
      reportFields: parseReportFields(details?.fields_json),
      nativeActions: assigned.map(action => ({ ...action, action_type: action.action_type || record.capa_type, canUpdate: action.proposal_state!=='Proposed'&&record.retired !== 1 && ['Open', 'In Progress'].includes(record.status) && (action.assigned_to === user.id || user.role === 'admin') })),
      permissions: permissions(record, user, assigned) };
    if (draftInputs) Object.assign(result, draftInputs, { capaType:draftInputs.capaType, dateIssued:draftInputs.dateIssued, date_issued:draftInputs.dateIssued, due_date:draftInputs.dueDate, issuedTo:draftInputs.department, nonconformityDescription:draftInputs.description, rootCause:draftInputs.rootCause, root_cause:draftInputs.rootCause });
    if (full) {
      result.comments = await db.prepare('SELECT c.*, u.name AS author_name FROM capa_v2_comments c JOIN users u ON u.id = c.author_id WHERE c.capa_id = ? ORDER BY c.id').all(record.id);
      result.history = await db.prepare('SELECT e.*, u.name AS actor_name FROM capa_v2_events e JOIN users u ON u.id = e.actor_id WHERE e.capa_id = ? ORDER BY e.id').all(record.id);
      for (const action of result.nativeActions) {
        const event = [...result.history].reverse().find(event => {
          try { return event.action === 'update_action' && JSON.parse(event.after_json).action?.id === action.id; } catch { return false; }
        });
        if (event && action.status === 'Completed') {
          const saved = JSON.parse(event.after_json).action;
          action.actual_completion_date = saved.actual_completion_date || null;
        }
      }
      const review=reportDecisions(result);
      result.reviewDetails={closureRemarks:review.closureRemarks,approverComments:review.approverComments,approvedBy:review.approvedBy,approvedById:review.approvedById,approvalDate:review.approvalDate,approvalTimestamp:review.approvalTimestamp,decision:review.decision,decisionBy:review.decisionBy,decisionTimestamp:review.decisionTimestamp};
      result.issuedReports = officialFieldsAvailable ? await db.prepare('SELECT record_version, issued_at, issue_event, template_document FROM capa_v2_issued_reports WHERE capa_id = ? ORDER BY record_version').all(record.id) : [];
    }
    return result;
  };
  const envelope = data => ({ data, integration: { mode: 'native' }, capabilities: { native: true, version: 2 } });
  const audit = (recordId, user, action, before, after, note = '') => db.prepare('INSERT INTO capa_v2_events(capa_id,actor_id,action,before_json,after_json,note) VALUES (?,?,?,?,?,?)')
    .run(recordId, user.id, action, before === null ? null : JSON.stringify(before), JSON.stringify(after), note);
  const saveProposals = async (record, user, body, previousFields={}) => {
    if(proposedActionsAvailable&&body.reportFields?.preventiveRequired==='NO'&&previousFields.preventiveRequired!=='NO'&&(await actions(record.id)).some(a=>a.action_type==='Preventive')&&body.confirmPreventiveNo!==true)fail(409,'Confirm that existing preventive actions will be retained when choosing NO.');
    if(body.proposedActions===undefined&&body.removedActionIds===undefined)return;
    if(!proposedActionsAvailable||!officialFieldsAvailable)fail(503,'Proposed action entry is not available until the additive CAPA schema is installed.');
    const proposals=validateProposals(body.proposedActions??[]), existing=await actions(record.id);
    const removals=body.removedActionIds??[];
    if(!Array.isArray(removals)||removals.length>100||removals.some(actionId=>!Number.isSafeInteger(actionId)||actionId<1)||new Set(removals).size!==removals.length)fail(400,'Invalid removed action IDs.');
    for(const proposal of proposals){
      const prior=existing.find(a=>proposal.id!==undefined?a.id===proposal.id:a.proposal_key===proposal.clientKey);
      if(proposal.id!==undefined&&!prior)fail(404,'Proposed action not found on this CAPA.');
      if(prior&&(prior.proposal_state!=='Proposed'||prior.proposal_key!==proposal.clientKey))fail(403,'Only unconfirmed proposed actions can be edited with a draft.');
      if(prior&&removals.includes(prior.id))fail(400,'An action cannot be edited and removed in the same save.');
      // Existing schemas require an assigned_to FK and a valid DATE. Until an
      // Administrator confirms assignment these backing values confer NO access:
      // all authorization checks require proposal_state=Assigned, and responses
      // expose assigned_to=null and the separately saved proposed target date.
      let actionId=prior?.id;
      if(prior)await db.prepare("UPDATE capa_v2_actions SET description=?, proposed_personnel=?, proposed_due_date=?, updated_at=datetime('now') WHERE id=?").run(proposal.description||' ',proposal.proposedPersonnel,proposal.dueDate,prior.id);
      else actionId=(await db.prepare('INSERT INTO capa_v2_actions(capa_id,description,assigned_to,due_date,proposal_state,proposed_personnel,proposed_due_date,proposal_key) VALUES (?,?,?,?,?,?,?,?)').run(record.id,proposal.description||' ',record.created_by,record.date_issued,'Proposed',proposal.proposedPersonnel,proposal.dueDate,proposal.clientKey)).lastInsertRowid;
      await saveActionType(actionId,proposal.actionType);
      const after=await db.prepare('SELECT * FROM capa_v2_actions WHERE id=?').get(actionId);
      if(!prior||prior.description!==after.description||prior.proposed_personnel!==after.proposed_personnel||prior.proposed_due_date!==after.proposed_due_date||prior.action_type!==proposal.actionType)await audit(record.id,user,prior?'edit_proposed_action':'propose_action',prior??null,{...after,action_type:proposal.actionType});
    }
    for(const actionId of removals){
      const prior=existing.find(action=>action.id===actionId);
      if(!prior||prior.proposal_state!=='Proposed')fail(403,'Only unconfirmed proposed actions on this draft may be removed.');
      await db.prepare("UPDATE capa_v2_actions SET proposal_state='Withdrawn', updated_at=datetime('now') WHERE id=?").run(actionId);
      await audit(record.id,user,'withdraw_proposed_action',prior,{...prior,proposal_state:'Withdrawn'});
    }
  };
  const validateSavedActions = async (record, reportFields) => {
    if(proposedActionsAvailable)requireCompleteActions((await actions(record.id)).map(action=>({...action,action_type:action.action_type||record.capa_type})),reportFields,record.date_issued);
  };
  const version = (record, body) => {
    if (!Number.isSafeInteger(body.version) || body.version !== record.version) fail(409, 'CAPA changed. Refresh its details before saving; your draft is retained.');
  };
  const bump = recordId => db.prepare("UPDATE capa_v2_records SET version = version + 1, updated_at = datetime('now') WHERE id = ?").run(recordId);
  // Submission, comment and action retries are atomic and cannot duplicate rows.
  const once = async (req, operation, payload, create) => {
    const key = req.get('Idempotency-Key');
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(key)) fail(400, 'A valid Idempotency-Key is required.');
    if (db.kind === 'postgres') {
      await db.prepare('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))').get(`capa-v2:${req.capaUser.id}:${key}`);
    }
    const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const prior = await db.prepare('SELECT * FROM capa_v2_receipts WHERE user_id = ? AND request_key = ?').get(req.capaUser.id, key);
    if (prior) {
      if (prior.operation !== operation || prior.payload_hash !== hash) fail(409, 'This submission key was already used for different content.');
      return prior.resource_id;
    }
    const resourceId = await create();
    await db.prepare('INSERT INTO capa_v2_receipts(user_id,request_key,operation,payload_hash,resource_id) VALUES (?,?,?,?,?)').run(req.capaUser.id, key, operation, hash, resourceId);
    return resourceId;
  };
  const update = (path, operation) => router.patch(path, objectBody, async (req, res) => {
    await db.transaction(async () => {
      const record = await row(req.params.id, req.capaUser, true);
      requireActive(record);
      version(record, req.body);
      await bump(record.id);
      await operation(req, record);
    })();
    res.json(envelope(await decorate(await row(req.params.id, req.capaUser), req.capaUser, true)));
  });
  router.post('/test-data/seed', objectBody, async (req, res) => {
    if (!testSeedApproved || !staff(req.capaUser)) fail(403, 'CAPA test seeding is not approved for this account or environment.');
    if (req.body.confirm !== 'CREATE 60 CAPA V2 TEST RECORDS') fail(400, 'Explicit TEST DATA confirmation required.');
    res.json(await seedCapaV2TestData(db, req.capaUser.id));
  });
  router.get('/config', (req, res) => res.json({ mode: 'native', version: 2, statuses: CAPA_STATUSES, actionStatuses: ACTION_STATUSES, types: TYPES, pdfFormat:'automatic-continuation', currentPerson: req.user.name || '', currentDepartment: req.user.department || '', proposedActionsAvailable:proposedActionsAvailable&&officialFieldsAvailable, requiredReportFields: REQUIRED_REPORT_FIELDS, officialReportFields: officialFieldsAvailable ? REPORT_FIELDS : null }));
  router.get('/next-number', async (_req, res) => res.json({capaNo:await nextNumber(db),series:'official-numeric'}));
  router.get('/number-availability', async (req, res) => {
    const number = manualNumber(req.query.number, true);
    const exclude = req.query.recordId ? await row(req.query.recordId, req.capaUser) : null;
    await checkNumber(db, number, exclude?.id);
    res.json({ available: true, capaNo: number });
  });
  router.get('/options', async (req, res) => res.json({ users: staff(req.capaUser)
    ? (listUsers ? await listUsers() : await db.prepare("SELECT id, name FROM users WHERE status = 'active' AND deleted_at IS NULL ORDER BY name, id").all()) : [] }));
  const dashboardData = async user => {
    const access = scope(user);
    const groups = await db.prepare(`SELECT r.status, count(*) AS total FROM capa_v2_records r WHERE ${access.sql} AND ${active} GROUP BY r.status`).all(...access.params);
    const byStatus = Object.fromEntries(CAPA_STATUSES.map(status => [status, groups.find(group => group.status === status)?.total || 0]));
    const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
    const sets = await db.prepare(`SELECT r.is_test_data, count(*) AS total FROM capa_v2_records r WHERE ${access.sql} AND ${active} GROUP BY r.is_test_data`).all(...access.params);
    const dataSets = { real: sets.find(set => set.is_test_data === 0)?.total || 0, test: sets.find(set => set.is_test_data === 1)?.total || 0 };
    return { dataSets, ...envelope(undefined), counts: { total, open: total - byStatus.Closed - byStatus.Draft, closed: byStatus.Closed }, byStatus, consistency: 'native_database', source: 'LENOG Management System' };
  };
  router.get('/dashboard', async (req, res) => res.json(await dashboardData(req.capaUser)));
  router.get('/dashboard/summary.pdf', (req, res) => sendSummary(res, async () => {
    if (Object.keys(req.query).length) throw reportError(400, 'CAPA dashboard summary has no filters.');
    const access = scope(req.capaUser);
    const read = async () => ({
      records: await db.prepare(`SELECT r.id, r.capa_no, r.title, r.capa_type, r.status, r.date_issued, r.due_date,
        r.version, r.is_test_data, ${officialFieldsAvailable ? 'details.fields_json' : 'NULL AS fields_json'}
        FROM capa_v2_records r ${officialFieldsAvailable ? 'LEFT JOIN capa_v2_report_details details ON details.capa_id = r.id' : ''}
        WHERE ${access.sql} AND ${active} ORDER BY r.id`).all(...access.params),
      actions: await db.prepare(`SELECT a.id, a.capa_id, a.status, a.progress, a.due_date, u.name AS assigned_name,
        ${proposedActionsAvailable ? 'a.proposal_state' : "'Assigned' AS proposal_state"},
        ${officialFieldsAvailable ? 'COALESCE(types.action_type, r.capa_type)' : 'r.capa_type'} AS action_type
        FROM capa_v2_actions a JOIN capa_v2_records r ON r.id = a.capa_id JOIN users u ON u.id = a.assigned_to
        ${officialFieldsAvailable ? 'LEFT JOIN capa_v2_action_types types ON types.action_id = a.id' : ''}
        WHERE ${access.sql} AND ${active}${proposedActionsAvailable ? " AND a.proposal_state <> 'Withdrawn'" : ''} ORDER BY a.id`).all(...access.params),
    });
    return stableSummary({ db, user: req.capaUser, read,
      summarize: async ({ records, actions }) => capaSummary(records, actions, await dashboardData(req.capaUser), req.capaUser, officialFieldsAvailable),
      render: renderCapaSummary });
  }, 'LENOG-CAPA-Dashboard-Summary.pdf'));
  router.get('/reports', async (req, res) => {
    const allowed = new Set(['page', 'pageSize', 'q', 'status', 'capaType', 'issuedBy', 'issuedTo', 'dateIssuedFrom', 'dateIssuedTo', 'dataSet']);
    for (const [key, value] of Object.entries(req.query)) if (!allowed.has(key) || typeof value !== 'string') fail(400, 'Invalid CAPA query.');
    const page = req.query.page === undefined ? 1 : id(req.query.page);
    const pageSize = req.query.pageSize === undefined ? 25 : id(req.query.pageSize);
    if (pageSize > 100 || page > 100000) fail(400, 'Invalid CAPA page size or page number.');
    const access = scope(req.capaUser), clauses = [access.sql, active], params = [...access.params];
    if (req.query.dataSet) {
      if (!['real', 'test'].includes(req.query.dataSet)) fail(400, 'Invalid data set.');
      clauses.push('r.is_test_data = ?'); params.push(req.query.dataSet === 'test' ? 1 : 0);
    }
    for (const [key, column, values] of [['status', 'r.status', CAPA_STATUSES], ['capaType', 'r.capa_type', TYPES]]) {
      const value = queryText(req.query[key], key);
      if (value) { if (!values.includes(value)) fail(400, 'Invalid CAPA status or type.'); clauses.push(`${column} = ?`); params.push(value); }
    }
    for (const [key, columns] of [['q', ['r.capa_no', 'r.title', 'r.description', 'r.department']], ['issuedBy', ['u.name']], ['issuedTo', ['r.department']]]) {
      const value = queryText(req.query[key], key);
      if (value) {
        const match = key === 'q' && value.match(/^(TEST-)?CAPA-(?:V2-)?(\d+)$/i);
        if (match) {
          const digits=match[2].replace(/^0+(?=\d)/,'');
          const refs=[`${match[1]||''}CAPA-${digits.padStart(3,'0')}`,`${match[1]||''}CAPA-V2-${digits.padStart(match[1]?3:6,'0')}`,digits];
          clauses.push(`(${columns.map(column => `${column} LIKE ?`).join(' OR ')} OR r.capa_no IN (?,?,?))`);params.push(...columns.map(()=>`%${value}%`),...refs);
        } else { clauses.push(`(${columns.map(column => `${column} LIKE ?`).join(' OR ')})`); params.push(...columns.map(() => `%${value}%`)); }
      }
    }
    const from = dateFilter(req.query.dateIssuedFrom, 'Issued from'), to = dateFilter(req.query.dateIssuedTo, 'Issued to');
    if (from && to && from > to) fail(400, 'Issued date range is invalid.');
    if (from) { clauses.push('r.date_issued >= ?'); params.push(from); }
    if (to) { clauses.push('r.date_issued <= ?'); params.push(to); }
    const where = clauses.join(' AND ');
    const { total } = await db.prepare(`SELECT count(*) AS total FROM capa_v2_records r JOIN users u ON u.id=r.created_by WHERE ${where}`).get(...params);
    const totalPages = Math.ceil(total / pageSize), actualPage = Math.min(page, Math.max(1, totalPages));
    const rows = await db.prepare(`SELECT r.*, u.name AS creator_name, u.department AS issuing_department, 0 AS retired FROM capa_v2_records r JOIN users u ON u.id=r.created_by WHERE ${where} ORDER BY r.id DESC LIMIT ? OFFSET ?`).all(...params, pageSize, (actualPage - 1) * pageSize);
    res.json({ ...envelope(await Promise.all(rows.map(record => decorate(record, req.capaUser)))), pagination: { page: actualPage, pageSize, total, totalPages } });
  });
  router.patch('/reports/:id/classify-test', objectBody, async (req, res) => {
    if (!staff(req.capaUser)) fail(403, 'Only System Administrators may verify test CAPAs.');
    await db.transaction(async () => {
      const record = await row(req.params.id, req.capaUser, true);
      requireActive(record);
      version(record, req.body);
      if (record.is_test_data !== 0) fail(409, 'This CAPA is already classified as TEST DATA.');
      if (req.body.confirm !== displayCapaReference(record.capa_no) || req.body.confirmedTestData !== true) fail(400, 'Explicit verification of this CAPA as test data is required.');
      const reviewed = await decorate(record, req.capaUser);
      if (req.body.reviewedTitle !== reviewed.title || req.body.reviewedOwnerId !== record.created_by) fail(409, 'CAPA title or ownership changed. Review the saved record again.');
      const reason = text(req.body.reason, 'Test classification reason', 1000);
      await db.prepare('UPDATE capa_v2_records SET is_test_data = 1 WHERE id = ? AND is_test_data = 0').run(record.id);
      await bump(record.id);
      await audit(record.id, req.capaUser, 'classify_test',
        { isTestData:false, version:record.version },
        { isTestData:true, version:record.version+1, recordId:record.id, capaNo:record.capa_no, reviewedTitle:reviewed.title, reviewedOwnerId:record.created_by, reviewedOwnerName:record.creator_name }, reason);
    })();
    res.json(envelope(await decorate(await row(req.params.id, req.capaUser), req.capaUser, true)));
  });
  router.patch('/reports/:id/retire', objectBody, async (req, res) => {
    if (!staff(req.capaUser)) fail(403, 'Only System Administrators may retire test CAPAs.');
    await db.transaction(async () => {
      const record = await row(req.params.id, req.capaUser, true);
      // Eligibility comes exclusively from the saved, explicitly verified test-data flag.
      if (record.is_test_data !== 1) fail(403, 'Only verified TEST DATA CAPAs may be retired.');
      requireActive(record);
      version(record, req.body);
      if (req.body.confirm !== displayCapaReference(record.capa_no)) fail(400, 'Explicit confirmation for this CAPA is required.');
      const reason = text(req.body.reason, 'Retirement reason', 1000);
      await bump(record.id);
      await audit(record.id, req.capaUser, 'retire_test', { retired:false, version:record.version }, { retired:true, version:record.version+1, capaNo:record.capa_no, isTestData:true }, reason);
    })();
    res.json(envelope(await decorate(await row(req.params.id, req.capaUser), req.capaUser, true)));
  });
  router.get('/draft-recovery/:key', async (req,res)=>{
    if(!/^[A-Za-z0-9_-]{16,100}$/.test(req.params.key))fail(400,'Invalid draft recovery reference.');
    const receipt=await db.prepare('SELECT * FROM capa_v2_receipts WHERE user_id = ? AND request_key = ?').get(req.capaUser.id,req.params.key);
    if(!receipt||receipt.operation!=='create')fail(404,'No saved draft is available for this account.');
    const record=await row(receipt.resource_id,req.capaUser);
    if(record.created_by!==req.capaUser.id||record.status!=='Draft'||record.retired===1)fail(404,'No editable saved draft is available for this account.');
    res.json(envelope(await decorate(record,req.capaUser,true)));
  });
  router.get('/reports/:id', async (req, res) => res.json(envelope(await decorate(await row(req.params.id, req.capaUser), req.capaUser, true))));
  router.get('/reports/:id/pdf', async (req, res) => {
    if (Object.keys(req.query).some(key => key !== 'preview') || (req.query.preview !== undefined && req.query.preview !== '1')) fail(400, 'Invalid PDF request.');
    // Every CAPA mutation increments version in its transaction. Recheck both
    // version and visibility after the reads, avoiding a mixed-version export
    // without locking or writing records, receipts, or audit events.
    let report;
    for (let attempt = 0; attempt < 3; attempt++) {
      const record = await row(req.params.id, req.capaUser);
      const candidate = await decorate(record, req.capaUser, true);
      const latest = await row(req.params.id, req.capaUser);
      if (latest.version === record.version) { report = candidate; break; }
    }
    if (!report) fail(409, 'CAPA is being updated. Please generate the report again.');
    let rendered;
    try { rendered = await renderReport(report); }
    catch (error) { if (error instanceof CapaError) throw error; fail(503, 'Unable to generate the CAPA PDF. Please try again.'); }
    // Visibility or saved content may have changed while rendering a long report.
    const latest = await row(req.params.id, req.capaUser);
    if (latest.version !== report.version) fail(409, 'CAPA changed while generating the PDF. Please generate it again.');
    const filename = `${displayCapaReference(report.capa_no).replace(/[^A-Za-z0-9_-]/g, '_')}_Report.pdf`;
    res.set('Content-Type', 'application/pdf');
    res.set('X-CAPA-Document-Status',rendered.proposed?'proposed-pending-document-control':'controlled-rev0');
    res.set('X-CAPA-Page-Count',String(rendered.pageCount));
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Disposition', `${req.query.preview === '1' ? 'inline' : 'attachment'}; filename="${filename}"`).send(rendered.bytes);
  });
  router.get('/reports/:id/issued/:version/pdf', async (req, res) => {
    const record = await row(req.params.id, req.capaUser);
    if (!officialFieldsAvailable) fail(404, 'Issued CAPA report not found.');
    const issued = await db.prepare('SELECT pdf_base64, template_document FROM capa_v2_issued_reports WHERE capa_id = ? AND record_version = ?').get(id(req.params.id), id(req.params.version));
    if (!issued) fail(404, 'Issued CAPA report not found.');
    await row(req.params.id, req.capaUser);
    res.set('Content-Type', 'application/pdf');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-CAPA-Document-Status',issued.template_document.startsWith('PROPOSED')?'proposed-pending-document-control':'controlled-rev0');
    const reference = displayCapaReference(record.capa_no).replace(/[^A-Za-z0-9_-]/g, '_');
    res.set('Content-Disposition', `inline; filename="${reference}_Version-${req.params.version}.pdf"`).send(Buffer.from(issued.pdf_base64, 'base64'));
  });
  router.post('/reports', objectBody, async (req, res) => {
    rejectReviewFields(req.body);
    const values = { ...fields(req.body, officialFieldsAvailable && req.body.draft === true), draft: req.body.draft === true, capaNumber: manualNumber(req.body.capaNumber, req.body.draft !== true),
      ...(req.body.proposedActions!==undefined?{proposedActions:validateProposals(req.body.proposedActions)}:{}),
      ...(req.body.reportFields !== undefined ? { reportFields: validateReportFields(req.body.reportFields) } : {}) };
    if(req.body.removedActionIds?.length)fail(400,'New CAPAs cannot remove saved actions.');
    if (!values.draft && !values.rootCause) fail(400, 'Root cause is required before submitting. Save a draft to finish later.');
    if (!values.draft && officialFieldsAvailable) requireInitialReportFields(values.reportFields);
    const recordId = await db.transaction(() => once(req, 'create', values, async () => {
      const number = values.capaNumber || `DRAFT-${randomUUID()}`;
      await checkNumber(db, number);
      const result = await db.prepare('INSERT INTO capa_v2_records(capa_no,title,description,capa_type,department,date_issued,due_date,root_cause,created_by,status) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(number, values.title, values.description, values.capaType, values.department, values.dateIssued, values.dueDate, values.rootCause, req.capaUser.id, values.draft ? 'Draft' : 'Open');
      const record = await row(result.lastInsertRowid, req.capaUser);
      await saveDetails(record.id, values.reportFields || (values.draftInputs ? {} : undefined), values.draftInputs);
      await saveProposals(record,req.capaUser,values);
      if(!values.draft) { await validateSavedActions(record,values.reportFields||{}); await renderReport(await decorate(record,req.capaUser,true)); }
      await audit(record.id, req.capaUser, 'create', null, { ...record, ...(values.reportFields ? { reportFields: values.reportFields } : {}), ...(values.draftInputs ? {draftInputs:values.draftInputs} : {}) });
      return record.id;
    }))();
    res.status(201).json(envelope(await decorate(await row(recordId, req.capaUser), req.capaUser, true)));
  });
  update('/reports/:id', async (req, record) => {
    rejectReviewFields(req.body);
    if (!permissions(record, req.capaUser, []).edit) fail(403, 'CAPA details cannot be edited by this account or in this status.');
    const values = fields(req.body, officialFieldsAvailable);
    const before = await decorate(record, req.capaUser, true);
    if (Object.hasOwn(req.body, 'capaNumber')) {
      const entered = manualNumber(req.body.capaNumber);
      if (!unnumbered(record.capa_no) && !numericSeries(record.capa_no)) {
        const historicalDigits=record.capa_no.match(/(\d+)$/)?.[1];
        if(entered && entered!==manualNumber(historicalDigits))fail(400,'Historical CAPA references are retained and cannot be renumbered.');
      } else {
        const number = entered || (unnumbered(record.capa_no) ? record.capa_no : `DRAFT-${randomUUID()}`);
        if(number!==record.capa_no){
          await checkNumber(db,number,record.id);
          await db.prepare("UPDATE capa_v2_records SET capa_no=? WHERE id=? AND status='Draft'").run(number,record.id);
        }
      }
    }
    await db.prepare('UPDATE capa_v2_records SET title=?, description=?, capa_type=?, department=?, date_issued=?, due_date=?, root_cause=? WHERE id=?')
      .run(values.title, values.description, values.capaType, values.department, values.dateIssued, values.dueDate, values.rootCause, record.id);
    const reportFields=req.body.reportFields ?? before.reportFields;
    const nextReportFields=validateReportFields(reportFields);
    // Older clients omit these optional keys; omission must not erase saved notes.
    for(const key of ['closureRemarks','comments'])if(!Object.hasOwn(reportFields,key))nextReportFields[key]=before.reportFields[key]||'';
    await saveDetails(record.id, nextReportFields, values.draftInputs);
    await saveProposals(record,req.capaUser,req.body,before.reportFields);
    const after = await row(record.id, req.capaUser);
    await audit(record.id, req.capaUser, 'edit', { ...record, reportFields: before.reportFields, draftInputs:{title:before.title,description:before.description,department:before.department,capaType:before.capaType,dateIssued:before.dateIssued,dueDate:before.due_date,rootCause:before.rootCause} }, { ...after, reportFields: (await decorate(after, req.capaUser)).reportFields, ...(values.draftInputs ? {draftInputs:values.draftInputs} : {}) });
  });
  router.post('/reports/:id/actions', objectBody, async (req, res) => {
    const recordId = id(req.params.id);
    await db.transaction(async () => {
      const record = await row(recordId, req.capaUser, true);
      requireActive(record);
      if (!permissions(record, req.capaUser, []).assign) fail(403, 'Management must assign actions on an open CAPA.');
      const description = text(req.body.description, 'Action description');
      const type = actionType(req.body.actionType, record.capa_type);
      const dueDate = dateFilter(req.body.dueDate, 'Action due date');
      if (!dueDate || dueDate < record.date_issued) fail(400, 'A valid action due date is required.');
      const assignedTo = id(req.body.assignedTo);
      const person = activePerson ? await activePerson(assignedTo) : await db.prepare("SELECT id FROM users WHERE id=? AND status='active' AND deleted_at IS NULL").get(assignedTo);
      if (!person) fail(400, 'Choose an active responsible person.');
      await once(req, `action:${recordId}`, { description, dueDate, assignedTo, ...(officialFieldsAvailable ? { actionType: type } : {}) }, async () => {
        version(record, req.body);
        const result = await db.prepare('INSERT INTO capa_v2_actions(capa_id,description,assigned_to,due_date) VALUES (?,?,?,?)').run(recordId, description, assignedTo, dueDate);
        const action = await db.prepare('SELECT * FROM capa_v2_actions WHERE id=?').get(result.lastInsertRowid);
        await saveActionType(action.id, type);
        await audit(recordId, req.capaUser, 'assign_action', null, { ...action, ...(officialFieldsAvailable ? { action_type: type } : {}) });
        await bump(recordId);
        return action.id;
      });
    })();
    res.status(201).json(envelope(await decorate(await row(recordId, req.capaUser), req.capaUser, true)));
  });
  update('/reports/:id/actions/:actionId', async (req, record) => {
    const action = await db.prepare('SELECT * FROM capa_v2_actions WHERE id=? AND capa_id=?').get(id(req.params.actionId), record.id);
    if (!action) fail(404, 'CAPA action not found.');
    if(action.proposal_state==='Proposed'||action.proposal_state==='Withdrawn')fail(403,'An Administrator must confirm the action assignment before progress can be updated.');
    if (!['Open', 'In Progress'].includes(record.status) || (action.assigned_to !== req.capaUser.id && req.capaUser.role !== 'admin')) fail(403, 'Only the responsible person or Admin may update an open action.');
    if (!ACTION_STATUSES.includes(req.body.status) || !Number.isInteger(req.body.progress) || req.body.progress < 0 || req.body.progress > 100) fail(400, 'Choose a valid action status and progress from 0 to 100.');
    const completedDate = dateFilter(req.body.actualCompletionDate, 'Actual completion date');
    if (completedDate && (req.body.status !== 'Completed' || completedDate < record.date_issued || completedDate > new Date().toISOString().slice(0,10))) fail(400, 'Actual completion date must be between the issue date and today, and requires Completed status.');
    const previous = (await decorate(record,req.capaUser,true)).nativeActions.find(item=>item.id===action.id);
    const actualCompletionDate = req.body.status === 'Completed' ? completedDate || previous?.actual_completion_date || new Date().toISOString().slice(0,10) : null;
    const note = text(req.body.note ?? '', 'Completion note', 5000, req.body.status === 'Completed');
    if ((req.body.status === 'Completed') !== (req.body.progress === 100)) fail(400, 'Completed actions require 100% progress; other actions must be below 100%.');
    const evidence = text(req.body.evidence ?? '', 'Evidence URL', 2000, false);
    const exception = text(req.body.evidenceException ?? '', 'Administrator evidence exception', 5000, false);
    if (evidence) {
      let url; try { url = new URL(evidence); } catch { fail(400, 'Evidence must be an HTTPS URL.'); }
      if (url.protocol !== 'https:' || url.username || url.password) fail(400, 'Evidence must be an HTTPS URL without credentials.');
    }
    if (exception && !staff(req.capaUser)) fail(403, 'Only System Administrators may document evidence exceptions.');
    if (req.body.status === 'Completed' && !evidence && !exception) fail(400, 'Supporting evidence or a documented Administrator exception is required.');
    await db.prepare("UPDATE capa_v2_actions SET status=?, progress=?, completion_note=?, evidence_url=?, evidence_exception=?, updated_at=datetime('now') WHERE id=?")
      .run(req.body.status, req.body.progress, note, evidence, exception, action.id);
    if (record.status === 'Open') await db.prepare("UPDATE capa_v2_records SET status='In Progress' WHERE id=?").run(record.id);
    await audit(record.id, req.capaUser, 'update_action', { action, recordStatus: record.status },
      { action: {...await db.prepare('SELECT * FROM capa_v2_actions WHERE id=?').get(action.id), actual_completion_date:actualCompletionDate}, recordStatus: (await row(record.id, req.capaUser)).status }, note);
  });
  update('/reports/:id/actions/:actionId/assignment', async (req, record) => {
    if (!permissions(record, req.capaUser, []).assign) fail(403, 'Management must edit assignments on an open CAPA.');
    const action = await db.prepare('SELECT * FROM capa_v2_actions WHERE id=? AND capa_id=?').get(id(req.params.actionId), record.id);
    if (!action) fail(404, 'CAPA action not found.');
    if(action.proposal_state==='Withdrawn')fail(409,'Withdrawn proposals are retained as history and cannot be assigned.');
    if (action.status === 'Completed') fail(409, 'Completed assignments are retained. Reopen action progress before reassigning.');
    const description = text(req.body.description, 'Action description');
    const priorType = (await actions(record.id)).find(item => item.id === action.id)?.action_type || record.capa_type;
    const type = actionType(req.body.actionType, priorType);
    const dueDate = dateFilter(req.body.dueDate, 'Action due date'), assignedTo = id(req.body.assignedTo);
    if (!dueDate || dueDate < record.date_issued) fail(400, 'A valid action due date is required.');
    if (!(activePerson ? await activePerson(assignedTo) : await db.prepare("SELECT id FROM users WHERE id=? AND status='active' AND deleted_at IS NULL").get(assignedTo))) fail(400, 'Choose an active responsible person.');
    await db.prepare("UPDATE capa_v2_actions SET description=?, assigned_to=?, due_date=?, updated_at=datetime('now') WHERE id=?").run(description, assignedTo, dueDate, action.id);
    if(proposedActionsAvailable)await db.prepare("UPDATE capa_v2_actions SET proposal_state='Assigned' WHERE id=?").run(action.id);
    await saveActionType(action.id, type);
    await audit(record.id, req.capaUser, action.proposal_state==='Proposed'?'confirm_assignment':'edit_assignment', { ...action, action_type: priorType }, { ...await db.prepare('SELECT * FROM capa_v2_actions WHERE id=?').get(action.id), action_type: type });
  });
  router.post('/reports/:id/comments', objectBody, async (req, res) => {
    const recordId = id(req.params.id), body = text(req.body.body, 'Comment');
    await db.transaction(async () => {
      const record = await row(recordId, req.capaUser, true);
      requireActive(record);
      if (record.status === 'Closed') fail(409, 'Reopen this CAPA before commenting.');
      await once(req, `comment:${recordId}`, { body }, async () => {
        const result = await db.prepare('INSERT INTO capa_v2_comments(capa_id,author_id,body) VALUES (?,?,?)').run(recordId, req.capaUser.id, body);
        await audit(recordId, req.capaUser, 'comment', null, { id: result.lastInsertRowid, body });
        await bump(recordId);
        return result.lastInsertRowid;
      });
    })();
    res.status(201).json(envelope(await decorate(await row(recordId, req.capaUser), req.capaUser, true)));
  });
  update('/reports/:id/workflow', async (req, record) => {
    const assigned = await actions(record.id), allowed = permissions(record, req.capaUser, assigned);
    const transition = { submit: 'Open', submitReview: 'Pending Review', approve: 'Approved', reject: 'In Progress', close: 'Closed', reopen: 'In Progress', editReview:record.status };
    const action = req.body.action;
    if (!Object.hasOwn(transition, action) || !allowed[action]) fail(403, 'This CAPA workflow action is not permitted.');
    rejectManualApproval(req.body);
    const reviewing=['approve','reject','close','editReview'].includes(action);
    if(!reviewing)rejectReviewFields(req.body);
    let note = text(req.body.note ?? '', 'Workflow note', 5000, action==='reopen');
    let review;
    if(reviewing){
      const previous=reportDecisions(await decorate(record,req.capaUser,true));
      const comments=text(req.body.approverComments??(['approve','reject'].includes(action)?note:previous.approverComments),'Approver Comments',5000,action==='reject');
      const closureRemarks=text(req.body.closureRemarks??(action==='close'?(note||previous.closureRemarks):previous.closureRemarks),'Closure Remarks',5000,action==='close'||action==='editReview'&&record.status==='Closed');
      if(['approve','close'].includes(action)){
        if(!assigned.length||assigned.some(item=>item.proposal_state==='Proposed'||item.status!=='Completed'||item.progress!==100||!item.completion_note.trim()||(!item.evidence_url&&!item.evidence_exception)))fail(400,'All mandatory corrective and preventive actions must have confirmed assignments, completed progress and accepted completion evidence before approval or closure.');
        const details=(await decorate(record,req.capaUser)).reportFields;
        if(details.preventiveRequired==='YES'&&!assigned.some(item=>item.action_type==='Preventive'))fail(400,'A completed preventive action is required before approval or closure.');
        if(action==='close'&&!previous.approval)fail(400,'An actual Administrator approval is required before final closure.');
      }
      const actor=await db.prepare('SELECT name FROM users WHERE id=?').get(req.capaUser.id);
      review={closureRemarks:action==='reject'?'':closureRemarks,approverComments:comments,actorName:actor.name,actorId:req.capaUser.id,decision:action==='approve'?'Approved':action==='reject'?'Rejected':previous.decision};
      note=['close','editReview'].includes(action)?closureRemarks:comments;
    }
    if (action === 'submit') {
      if (unnumbered(record.capa_no)) manualNumber('', true);
      await checkNumber(db, record.capa_no, record.id);
    }
    if (['submit', 'submitReview'].includes(action) && !record.root_cause.trim()) fail(400, 'Record the root cause before submitting for review.');
    if (action === 'submit' && officialFieldsAvailable) {
      const draft = await decorate(record, req.capaUser, true);
      const values = fields({ title:draft.title, description:draft.description, department:draft.department, capaType:draft.capaType, dateIssued:draft.dateIssued, dueDate:draft.due_date, rootCause:draft.rootCause });
      if (!values.rootCause) fail(400, 'Root cause is required before submitting.');
      requireInitialReportFields(draft.reportFields);
      await validateSavedActions(record,draft.reportFields);
      await db.prepare('UPDATE capa_v2_records SET title=?, description=?, capa_type=?, department=?, date_issued=?, due_date=?, root_cause=? WHERE id=?').run(values.title,values.description,values.capaType,values.department,values.dateIssued,values.dueDate,values.rootCause,record.id);
      await saveDetails(record.id,draft.reportFields);
      await renderReport(await decorate(await row(record.id,req.capaUser),req.capaUser,true));
    }
    await db.prepare('UPDATE capa_v2_records SET status=? WHERE id=?').run(transition[action], record.id);
    await audit(record.id, req.capaUser, action, record, {...await row(record.id, req.capaUser),...(review?{review}:{})}, note);
    if (officialFieldsAvailable && ['approve', 'close'].includes(action)) {
      const saved = await decorate(await row(record.id, req.capaUser), req.capaUser, true);
      const rendered = await renderReport(saved);
      await db.prepare('INSERT INTO capa_v2_issued_reports(capa_id,record_version,issued_by,issued_at,issue_event,template_document,pdf_base64) VALUES (?,?,?,?,?,?,?)')
        .run(record.id, saved.version, req.capaUser.id, saved.history.at(-1).created_at, action, rendered.document, rendered.bytes.toString('base64'));
    }
  });
  router.use((req, res) => res.status(req.method === 'DELETE' ? 405 : 404).json({ error: req.method === 'DELETE' ? 'CAPA records and history are permanently retained.' : 'CAPA endpoint not found.' }));
  router.use((error, _req, res, _next) => {
    if ((error.code === '23505' && /capa.*(?:number|no)/i.test(error.constraint || '')) || /UNIQUE constraint failed: (?:index 'idx_capa_v2_number_key'|capa_v2_records.capa_no)/.test(error.message || '')) return res.status(409).json({code:'CAPA_NUMBER_CONFLICT',error:'This CAPA Number is already used. Choose a different number.'});
    const status = [400, 403, 404, 409, 503].includes(error.status) ? error.status : 500;
    res.status(status).json({ code: error.code || 'CAPA_V2_ERROR', error: status === 500 ? 'CAPA could not be saved. Please retry with the same submission key.' : error.message });
  });
  return router;
}
