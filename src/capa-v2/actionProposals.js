import { CapaError } from '../capa/errors.js';

export const proposalColumns = {
  proposal_state: "TEXT NOT NULL DEFAULT 'Assigned' CHECK (proposal_state IN ('Assigned','Proposed','Withdrawn'))",
  proposed_personnel: "TEXT NOT NULL DEFAULT ''",
  proposed_due_date: "TEXT NOT NULL DEFAULT ''",
  proposal_key: "TEXT NOT NULL DEFAULT ''",
};
export async function actionProposalsReady(db) {
  try { await db.prepare('SELECT proposal_state, proposed_personnel, proposed_due_date, proposal_key FROM capa_v2_actions LIMIT 0').all(); return true; }
  catch { return false; }
}
const invalid = message => { throw new CapaError(400, 'CAPA_ACTION_PROPOSAL_INVALID', message); };
export function validateProposals(value) {
  if (!Array.isArray(value) || value.length > 100) invalid('Provide at most 100 proposed actions.');
  const keys=new Set(),ids=new Set();
  return value.map(entry=>{
    if(!entry||typeof entry!=='object'||Array.isArray(entry)||Object.keys(entry).some(key=>!['id','clientKey','actionType','description','proposedPersonnel','dueDate'].includes(key)))invalid('Invalid proposed action fields.');
    const {id,clientKey,actionType}=entry;
    if(id!==undefined&&(!Number.isSafeInteger(id)||id<1||ids.has(id)))invalid('Invalid or duplicate action ID.');
    if(typeof clientKey!=='string'||!/^[A-Za-z0-9_-]{16,100}$/.test(clientKey)||keys.has(clientKey))invalid('Each proposed action needs a unique client key.');
    if(!['Corrective','Preventive'].includes(actionType))invalid('Choose Corrective or Preventive action.');
    keys.add(clientKey);if(id!==undefined)ids.add(id);
    const result={...(id===undefined?{}:{id}),clientKey,actionType};
    for(const [key,max]of [['description',5000],['proposedPersonnel',200],['dueDate',10]]){
      const text=entry[key]??'';if(typeof text!=='string'||text.length>max)invalid(`Invalid action ${key}.`);result[key]=text.trim();
    }
    if(result.dueDate&&(!/^\d{4}-\d{2}-\d{2}$/.test(result.dueDate)||!Number.isFinite(Date.parse(result.dueDate))||new Date(result.dueDate).toISOString().slice(0,10)!==result.dueDate))invalid('Action target date must be valid.');
    return result;
  });
}
export function requireCompleteActions(actions,reportFields,dateIssued) {
  if(reportFields.preventiveRequired==='YES'&&!actions.some(action=>action.action_type==='Preventive'))invalid('Add at least one proposed preventive action when Preventive Action Is Required is YES.');
  for(const action of actions){
    if(action.action_type==='Preventive'&&reportFields.preventiveRequired==='NO')continue;
    const proposed=action.proposal_state==='Proposed';
    const due=proposed?action.proposed_due_date:action.due_date;
    if(!action.description.trim())invalid('Every action needs a description before submission. Save as Draft to finish later.');
    if(proposed&&!action.proposed_personnel.trim())invalid('Every proposed action needs responsible personnel before submission.');
    if(!due||due<dateIssued)invalid('Every applicable action needs a target date on or after the registration date before submission.');
  }
}
