import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
export const fields = { title:'Inspect lifting equipment',description:'Investigate inspection gaps',department:'Operations',capaType:'Corrective',dateIssued:'2026-10-22',dueDate:'2026-11-22',rootCause:'Missed checklist control' };
export const isoFields = {sourceOfProblem:'Internal equipment check',errorDetectedBy:'Test Inspector',namesInvolved:'Test Employee',occurrenceDate:'2026-10-20',identifiedBy:'Test Inspector',identificationDate:'2026-10-21',eventType:'Process nonconformity',impact:'Inspection delayed',executiveSummary:'An inspection gap was identified and the equipment was isolated for follow-up.',issueSummary:'Backup ownership was missing.',preventiveRequired:'NO'};
export async function fillIsoFields(form, values = isoFields) {
  for (const [name,value] of Object.entries(values)) {
    if (name === 'identifiedBy') continue; // Preserved legacy metadata has no form input.
    if (name === 'namesInvolved') {
      const names=value.split('\n');for(let i=0;i<names.length;i++){if(i)await form.getByRole('button',{name:'Add person',exact:true}).click();await form.locator(`[name="personnel-${i}"]`).fill(names[i]);}
    } else if(name==='preventiveRequired') { const control=form.locator(`[name="reportFields.${name}"]`); if(await control.first().getAttribute('type')==='radio')await form.locator(`[name="reportFields.${name}"][value="${value}"]`).check();else await control.selectOption(value); }
    else await form.locator(`[name="reportFields.${name}"]`).fill(value);
  }
  for(const entry of await form.locator('.native-capa-proposed-action').all()){
    for(const [name,value]of Object.entries({description:'Proposed inspection control',proposedPersonnel:'Test Inspector',dueDate:fields.dueDate}))if(!await entry.locator(`[data-action-field="${name}"]`).inputValue())await entry.locator(`[data-action-field="${name}"]`).fill(value);
  }
}
export async function capaV2App(t) {
  const app = await isolatedApp(t,{developmentPreview:true});
  app.db.exec(readFileSync(new URL('../schema/capa-v2-development.sql',import.meta.url),'utf8'));
  const users = {};
  for (const [name,role] of [['owner','user'],['assignee','user'],['manager','personnel'],['admin','admin'],['reviewer','admin'],['outsider','user']]) {
    const id = app.db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,?)').run(name,`${name}@v2.test`,'unused',role).lastInsertRowid;
    users[name] = { id,cookie:issueFixtureSession(app.db,id,app.secret) };
  }
  const startV2 = (extra={}) => app.start({NODE_ENV:'development',TICKETING_DEV_PREVIEW:'1',TICKETING_DEV_CAPA_V2:'1',...extra});
  await startV2();
  const request = async (path,{actor='owner',method='GET',body,key=randomUUID(),headers={}}={}) => {
    // Routine workflow fixtures represent complete initial ISO submissions.
    // Validation tests pass an explicit empty/partial reportFields object.
    if(path==='/reports'&&method==='POST'&&body&&body.reportFields===undefined) body={...body,reportFields:isoFields};
    const response = await fetch(`${app.origin}/api/capa${path}`,{method,headers:{...(actor?{Cookie:users[actor].cookie}:{}),'Content-Type':'application/json','Idempotency-Key':key,...headers},body:body?JSON.stringify(body):undefined});
    return {status:response.status,body:await response.json()};
  };
  return {...app,users,request,startV2};
}
