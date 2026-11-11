import { readFileSync } from 'node:fs';
import { numberKey } from '../src/capa-v2/numbering.js';
import { randomUUID } from 'node:crypto';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
export const fields = { title:'Inspect lifting equipment',description:'Investigate inspection gaps',department:'Operations',capaType:'Corrective',dateIssued:'2026-10-22',dueDate:'2026-11-22',rootCause:'Missed checklist control' };
export const isoFields = {sourceOfProblem:'Internal equipment check',errorDetectedBy:'Test Inspector',namesInvolved:'Test Employee',occurrenceDate:'2026-10-20',identifiedBy:'Test Inspector',identificationDate:'2026-10-21',eventType:'Process nonconformity',impact:'Inspection delayed',executiveSummary:'An inspection gap was identified and the equipment was isolated for follow-up.',issueSummary:'Backup ownership was missing.',preventiveRequired:'NO'};
export async function showCapaField(form,name) {
  const input=form.locator(`[name="${name}"]`).first();
  if(!await input.count())return;
  const index=await input.evaluate(input=>{const form=input.closest('form'),step=input.closest('.native-capa-iso-section');return [...form.querySelectorAll(':scope > .native-capa-iso-section')].indexOf(step);});
  if(index>=0)await form.locator('.capa-step-navigation button').nth(index).click();
}
export async function fillCapaBase(form,values=fields) {
  const number=form.locator('[name="capaNumber"]');
  if(await number.count()&&!await number.inputValue()){
    await showCapaField(form,'capaNumber');
    let entered=values.capaNumber||'001';
    if(!values.capaNumber){for(let candidate=1;candidate<1000;candidate++){entered=String(candidate).padStart(3,'0');const response=await form.page().request.get(new URL(`/api/capa/number-availability?number=${entered}`,form.page().url()).href);if(response.status()===200)break;if(response.status()!==409)throw new Error('Fixture could not validate manual CAPA number.');}}
    await number.fill(entered);
  }
  for(const[name,value]of Object.entries(values)){
    if(name==='dueDate')continue;
    await showCapaField(form,name);
    if(name==='capaType')await form.locator(`[name="${name}"]`).selectOption(value);else await form.locator(`[name="${name}"]`).fill(value);
  }
}
export async function saveCapaDraft(form){await reviewCapa(form);await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('..').getByRole('button',{name:'Cancel editing',exact:true}).click();}
export async function reviewCapa(form){await form.locator('.capa-step-navigation button').last().click();}
export async function fillIsoFields(form, values = isoFields) {
  for (const [name,value] of Object.entries(values)) {
    if (name === 'identifiedBy') continue; // Preserved legacy metadata has no form input.
    await showCapaField(form,name==='namesInvolved'?'personnel-0':`reportFields.${name}`);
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
  let manualNumber = 0; const enteredNumbers = new Map(); // Routine fixtures explicitly enter unique manual numbers.
  const request = async (path,{actor='owner',method='GET',body,key=randomUUID(),headers={}}={}) => {
    // Routine workflow fixtures represent complete initial ISO submissions.
    // Validation tests pass an explicit empty/partial reportFields object.
    if(path==='/reports'&&method==='POST'&&body&&body.reportFields===undefined) body={...body,reportFields:isoFields};
    if(path==='/reports'&&method==='POST'&&body&&!Object.hasOwn(body,'capaNumber')) {if(!enteredNumbers.has(key)){const used=new Set(app.db.prepare('SELECT capa_no FROM capa_v2_records').all().map(row=>numberKey(row.capa_no)));let candidate;do{candidate=String(++manualNumber).padStart(3,'0');}while(used.has(numberKey(candidate)));enteredNumbers.set(key,candidate);}body={...body,capaNumber:enteredNumbers.get(key)};}
    const response = await fetch(`${app.origin}/api/capa${path}`,{method,headers:{...(actor?{Cookie:users[actor].cookie}:{}),'Content-Type':'application/json','Idempotency-Key':key,...headers},body:body?JSON.stringify(body):undefined});
    return {status:response.status,body:await response.json()};
  };
  return {...app,users,request,startV2};
}
