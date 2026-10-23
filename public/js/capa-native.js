// Native controls extend the existing CAPA cards/register. Drafts stay in this
// document's memory and are never persisted to browser storage or simulator data.
(() => {
  const node = (tag, value, className) => {
    const result = document.createElement(tag);
    if (value !== undefined) result.textContent = value;
    if (className) result.className = className;
    return result;
  };
  const button = (label, run) => {
    const result = node('button', label, 'btn small ghost'); result.type = 'button';
    result.addEventListener('click', run); return result;
  };
  const reference = value => String(value ?? '').replace(/^(TEST-)?CAPA-(?:V2-)?(\d+)$/, (_match, test, digits) => `${test || ''}CAPA-${digits.replace(/^0+(?=\d)/, '').padStart(3, '0')}`);
  const visibleHistory = (screen, value) => screen.config.version === 2
    ? String(value).replace(/(?:TEST-)?CAPA-V2-\d+/g, reference) : value;
  const dirty = screen => [...screen.nativeDrafts.values()].some(draft => draft.dirty||draft.persistence);
  function form(screen, host, { key, title, values, fields, save, recordId, assignedActions = [], requiredFields }) {
    let draft = screen.nativeDrafts.get(key);
    if (!draft) {
      draft = { values: { ...values }, dirty: false, key: crypto.randomUUID(), version: values.version };
      screen.nativeDrafts.set(key, draft);
    }
    if (!draft.dirty) { draft.values = { ...values }; draft.version = values.version; }
    const section = node('section', undefined, 'card native-capa-editor');
    section.append(node('h3', title));
    const element = node('form', undefined, 'ticket-form'); element.dataset.capaDraft = key;
    const isoRecord = screen.config.officialReportFields && ['create','edit'].includes(key);
    const baseNodes = new Map();
    if (isoRecord) element.noValidate = true;
    for (const [name, label, type = 'text', choices] of fields) {
      const isoLabels = {title:'CAPA Title',description:'Detailed Problem Description',department:'Impact Department',rootCause:'Root Cause(s) — one per line'};
      const wrapper = node('label', `${isoRecord ? isoLabels[name] || label : label}${isoRecord ? ' *' : ''}`);
      const input = node(type === 'textarea' ? 'textarea' : choices ? 'select' : 'input');
      if (choices) for (const choice of choices) {
        const option = node('option', typeof choice === 'object' ? choice.name : choice);
        option.value = typeof choice === 'object' ? choice.id : choice;
        input.append(option);
      }
      else if (type !== 'textarea') input.type = type;
      input.name = name;
      input.value = draft.values[name] ?? '';
      input.required = !['rootCause','note','evidence','evidenceException'].includes(name);
      if (isoRecord) input.required = true;
      if (requiredFields) input.required = requiredFields.includes(name);
      if (type === 'number') { input.min = '0'; input.max = '100'; }
      if (type === 'textarea') { input.rows = 3; input.maxLength = name === 'description' ? 20000 : 5000; }
      if (type === 'text') input.maxLength = name === 'evidence' ? 2000 : name === 'title' ? 200 : 100;
      const update = () => { draft.values[name] = input.value; draft.dirty = true; draft.key = crypto.randomUUID(); };
      input.addEventListener('input', update); input.addEventListener('change', update);
      wrapper.append(input); element.append(wrapper); baseNodes.set(name, wrapper);
    }
    if (isoRecord) {
      const reportNodes = new Map();
      if (key === 'create' && !draft.dirty) draft.values.reportFields = { errorDetectedBy:screen.config.currentPerson || '', ...draft.values.reportFields };
      for (const [name, [label, type, max]] of Object.entries(screen.config.officialReportFields)) {
        // Keep legacy person-name metadata in saved drafts without offering a duplicate date field.
        if (name === 'identifiedBy') continue;
        if (name === 'preventiveRequired' && screen.config.proposedActionsAvailable) continue;
        const required = screen.config.requiredReportFields.includes(name);
        if (name === 'namesInvolved') {
          const group = node('fieldset', undefined, 'native-capa-personnel'); group.append(node('legend','Names of Personnel Involved *'));
          let people = (draft.values.reportFields?.namesInvolved || '').split('\n');
          const list = node('div');
          const sync = () => { draft.values.reportFields = {...draft.values.reportFields,namesInvolved:people.join('\n')}; draft.dirty = true; draft.key = crypto.randomUUID(); };
          const paint = () => {
            list.replaceChildren(); people.forEach((person,index) => {
              const entry = node('div',undefined,'native-capa-personnel-entry');
              const input = node('input'); input.name = `personnel-${index}`; input.setAttribute('aria-label',`Personnel involved ${index+1}`); input.value = person; input.maxLength = 200; input.required = true;
              input.addEventListener('input',()=>{people[index]=input.value;sync();});
              const remove = button('Remove person',()=>{people.splice(index,1);if(!people.length)people=[''];sync();paint();}); entry.append(input,remove);list.append(entry);
            });
          };
          paint();group.append(list,button('Add person',()=>{people.push('');sync();paint();list.lastElementChild.querySelector('input').focus();}));
          reportNodes.set(name,group);continue;
        }
        const wrapper = node('label', `${label}${required ? ' *' : ' (if applicable)'}`), input = node(type === 'textarea' ? 'textarea' : type === 'select' ? 'select' : 'input');
        if (type === 'select') for (const value of ['','YES','NO']) { const option = node('option', value || 'Choose YES or NO'); option.value = value; input.append(option); }
        else if (type !== 'textarea') input.type = type;
        if (type === 'textarea') input.rows = 3;
        if (type === 'date') input.lang = 'en-GB';
        if (max) input.maxLength = max;
        input.name = `reportFields.${name}`; input.value = draft.values.reportFields?.[name] || '';
        input.required = required;
        const update = () => { draft.values.reportFields = { ...draft.values.reportFields, [name]: input.value }; draft.dirty = true; draft.key = crypto.randomUUID(); };
        input.addEventListener('input', update); input.addEventListener('change', update);
        if (type === 'date' && typeof input.showPicker === 'function') {
          // Native date segment order follows the browser's UI locale, not lang.
          // Keep a single native date value/picker and present it consistently.
          const control = node('span', undefined, 'native-capa-date-control');
          const display = node('span', '', 'native-capa-date-display');display.setAttribute('aria-hidden','true');
          input.classList.add('native-capa-date-input');input.title='Choose a date (DD/MM/YYYY)';
          const paintDate = () => {const match=input.value.match(/^(\d{4})-(\d{2})-(\d{2})$/);display.textContent=match?`${match[3]}/${match[2]}/${match[1]}`:'DD/MM/YYYY';};
          const openPicker = () => {try{input.showPicker();}catch{control.classList.remove('native-capa-date-control');display.hidden=true;}};
          input.addEventListener('click',openPicker);
          input.addEventListener('keydown',event=>{
            if (['Backspace','Delete'].includes(event.key)) {event.preventDefault();input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));}
            else if (['Enter',' ','ArrowDown'].includes(event.key)) {event.preventDefault();openPicker();}
            else if (!['Tab','Escape'].includes(event.key) && !event.ctrlKey && !event.metaKey) event.preventDefault();
          });
          input.addEventListener('input',paintDate);input.addEventListener('change',paintDate);paintDate();
          control.append(input,display);wrapper.append(control);
        } else wrapper.append(input);
        reportNodes.set(name,wrapper);
      }
      const sectionGroup = (label, entries) => {const group=node('fieldset',undefined,'native-capa-iso-section');group.append(node('legend',label));for(const name of entries)group.append(baseNodes.get(name)||reportNodes.get(name));element.append(group);return group;};
      const general=sectionGroup('SECTION A — GENERAL INFORMATION',['dateIssued','sourceOfProblem','capaType','department','title']);
      const number=node('p',`CAPA Number: ${recordId ? reference(values.capaNo) : 'Automatically assigned when saved'}`,'muted');general.insertBefore(number,general.children[1]);
      sectionGroup('SECTION B — PROBLEM DESCRIPTION',['description','errorDetectedBy','namesInvolved','occurrenceDate','identificationDate','eventType','impact']);
      sectionGroup('SECTION C — EXECUTIVE SUMMARY AND ISSUE SUMMARY',['executiveSummary','issueSummary','rootCause']);
      const actions=sectionGroup('SECTION D — ACTION SUMMARY',['dueDate',...(screen.config.proposedActionsAvailable?[]:['preventiveRequired'])]);
      if(screen.config.proposedActionsAvailable){
        baseNodes.get('dueDate').firstChild.textContent='Overall CAPA Due Date *';
        actions.append(node('p','Enter proposed actions below. A System Administrator will confirm responsible personnel before anyone can update action progress.','muted'));
        const fresh=actionType=>({clientKey:crypto.randomUUID(),actionType,description:'',proposedPersonnel:'',dueDate:''});
        if(!Array.isArray(draft.values.proposedActions))draft.values.proposedActions=recordId?[]:[fresh('Corrective')];
        draft.values.removedActionIds ||= [];
        const changed=()=>{draft.dirty=true;draft.key=crypto.randomUUID();};
        const choices=node('fieldset',undefined,'native-capa-preventive-choice');choices.append(node('legend','Whether Preventive Action Is Required *'));
        const radios=[];const preventive=node('section',undefined,'native-capa-proposal-group');preventive.dataset.actionType='Preventive';
        const retained=node('p','','muted');retained.setAttribute('role','status');
        const paintVisibility=()=>{
          const yes=draft.values.reportFields?.preventiveRequired==='YES';preventive.hidden=!yes;
          for(const input of preventive.querySelectorAll('input,textarea')){input.disabled=!yes;input.required=yes;}
          for(const input of radios)input.checked=input.value===draft.values.reportFields?.preventiveRequired;
          const count=draft.values.proposedActions.filter(a=>a.actionType==='Preventive').length+assignedActions.filter(a=>a.action_type==='Preventive'&&a.proposal_state!=='Proposed').length;
          retained.textContent=!yes&&count?'Preventive actions are retained. Choose YES to view or edit proposed preventive actions.':'';
        };
        const paintGroup=(type,host)=>{
          host.replaceChildren(node('h4',`${type} Actions`));
          const entries=draft.values.proposedActions.filter(a=>a.actionType===type);
          entries.forEach((action,index)=>{
            const number=assignedActions.find(saved=>saved.id===action.id)?.action_number||index+1;
            const entry=node('fieldset',undefined,'native-capa-proposed-action');entry.dataset.proposalKey=action.clientKey;entry.append(node('legend',`${type} Action ${number}${action.id?` · Saved action ${action.id}`:''}`));
            for(const[name,label,kind,max]of [['description',`${type} Action Description`,'textarea',5000],['proposedPersonnel','By Whom / Responsible Personnel (proposed)','text',200],['dueDate','By Date / Target Completion Date','date',10]]){
              const wrapper=node('label',`${label} *`),input=node(kind==='textarea'?'textarea':'input');if(kind!=='textarea')input.type=kind;else input.rows=3;
              input.name=`proposedActions.${action.clientKey}.${name}`;input.dataset.actionField=name;input.value=action[name];input.required=true;if(kind!=='date')input.maxLength=max;
              input.addEventListener('input',()=>{action[name]=input.value;changed();});input.addEventListener('change',()=>{action[name]=input.value;changed();});wrapper.append(input);entry.append(wrapper);
            }
            if(type==='Preventive'||index>0)entry.append(button('Remove Action',()=>{
              if(action.id&&!window.confirm('Remove this proposed action from the active CAPA? Its saved record and history will be retained.'))return;
              draft.values.proposedActions=draft.values.proposedActions.filter(a=>a!==action);if(action.id)draft.values.removedActionIds.push(action.id);changed();paintGroup(type,host);paintVisibility();
            }));
            host.append(entry);
          });
          for(const action of assignedActions.filter(a=>a.action_type===type&&a.proposal_state!=='Proposed'))host.append(node('p',`${action.description} · ${action.assigned_name} · ${action.due_date} · ${action.status} — Administrator assignment`));
          host.append(button(`+ Add ${type} Action`,()=>{draft.values.proposedActions.push(fresh(type));changed();paintGroup(type,host);paintVisibility();host.querySelector('fieldset:last-of-type textarea')?.focus();}));
        };
        const corrective=node('section',undefined,'native-capa-proposal-group');corrective.dataset.actionType='Corrective';paintGroup('Corrective',corrective);paintGroup('Preventive',preventive);
        for(const value of ['YES','NO']){
          const label=node('label',value),input=node('input');input.type='radio';input.name='reportFields.preventiveRequired';input.value=value;input.required=true;
          input.addEventListener('change',()=>{
            const previous=draft.values.reportFields?.preventiveRequired;
            if(value==='NO'&&previous!=='NO'&&assignedActions.some(a=>a.action_type==='Preventive')&&!window.confirm('Choose NO and hide preventive action inputs? All previously saved preventive actions and their history will be retained.')){paintVisibility();return;}
            draft.values.confirmPreventiveNo=value==='NO';draft.values.reportFields={...draft.values.reportFields,preventiveRequired:value};
            if(value==='YES'&&!draft.values.proposedActions.some(a=>a.actionType==='Preventive')&&!assignedActions.some(a=>a.action_type==='Preventive'&&a.proposal_state!=='Proposed')){draft.values.proposedActions.push(fresh('Preventive'));paintGroup('Preventive',preventive);}
            changed();paintVisibility();
          });label.prepend(input);choices.append(label);radios.push(input);
        }
        actions.append(corrective,choices,retained,preventive);paintVisibility();
      }else{
        actions.append(node('p','Administrators assign actions through Action Tracking.','muted'));
        for(const type of ['Corrective','Preventive']){actions.append(node('h4',`${type} Actions`));for(const action of assignedActions.filter(a=>a.action_type===type))actions.append(node('p',`${action.description} · ${action.assigned_name} · ${action.due_date} · ${action.status}`));}
      }
      const approval=sectionGroup('SECTION E — CLOSURE AND APPROVAL',[]);
      approval.append(node('p','Closure Remarks, Approved By, Approval Date and Administrator Comments are recorded only through the authorized Administrator workflow. They are not required at initial submission.','muted'));
      const workflowFields=node('dl',undefined,'native-capa-workflow-fields');for(const label of ['Closure Remarks','Approved By','Approval Date','Administrator Comments']){const field=node('div');field.append(node('dt',label),node('dd','Not recorded — Administrator workflow'));workflowFields.append(field);}approval.append(workflowFields);
      const note=node('p','* Required before final submission. Save as Draft allows incomplete information.');element.prepend(note);
    }
    const error = node('p', '', 'error'); error.setAttribute('role','alert');
    let saveDraft;
    if (key === 'create' && screen.config.version === 2) {
      const label = node('label', 'Save as draft'); saveDraft = node('input'); saveDraft.type = 'checkbox';
      saveDraft.checked = draft.values.draft === true; saveDraft.addEventListener('change', () => { draft.values.draft = saveDraft.checked; draft.dirty = true; draft.key = crypto.randomUUID(); });
      label.append(saveDraft); element.append(label);
    }
    let protection;
    if(isoRecord&&screen.config.version===2&&window.CapaDraftProtection){
      const status=node('p','','muted capa-draft-status');status.setAttribute('role','status');element.append(status);
      protection=window.CapaDraftProtection.attach(screen,draft,element,status,{kind:key,recordId,restored:Boolean(values.restoredDraft)});
      element.append(button('Save Draft now',()=>protection.flush(true).catch(failure=>{error.textContent=failure.message;})));
    }
    const submit = node('button', key === 'create' && screen.config.version === 2 ? 'Save CAPA' : 'Save', 'btn primary'); submit.type = 'submit';
    element.append(error, submit);
    element.addEventListener('submit', async event => {
      event.preventDefault(); if (submit.disabled) return;
      const incomplete = isoRecord && (key === 'edit' || saveDraft?.checked);
      if (isoRecord && !incomplete && !element.reportValidity()) { error.textContent = 'Complete the required ISO fields, or choose Save as draft.'; return; }
      if (!screen.isCurrent() || window.TicketContinuity.paused) { error.textContent = 'Sign in with the original account to save. Your draft is retained.'; return; }
      submit.disabled = true; error.textContent = '';
      const disabled=protection?[...element.querySelectorAll('input,textarea,select,button')].map(input=>[input,input.disabled]):[];
      if(protection)for(const[input]of disabled)input.disabled=true;
      draft.dirty = true;
      try {
        const { reportFields, ...values } = draft.values;
        const result = protection?await protection.commit(incomplete):await save({ ...values, ...(screen.config.officialReportFields && ['create','edit'].includes(key) ? { reportFields: reportFields || {} } : {}), version: draft.version }, draft.key);
        if (!screen.isCurrent()) return;
        screen.nativeDrafts.delete(key);
        protection?.stop();
        screen.nativeNotice = result?.data?.capaNo ? `${screen.config.version === 2 ? reference(result.data.capaNo) : result.data.capaNo} saved successfully.` : 'Saved successfully.';
        if (result?.data?.id) screen.detailId = result.data.id;
        await screen.reload();
      } catch (failure) {
        error.textContent = failure.message;
        const targetId=recordId||protection?.recordId;
        if (failure.status === 409 && targetId && !section.querySelector('[data-rebase]')) {
          const review = button('Review latest record version', async () => {
            try {
              const latest = (await screen.api(`/capa/reports/${targetId}`)).data;
              error.textContent = `Current record: ${latest.title}; status ${latest.status}; version ${latest.version}. Your draft is unchanged.`;
              const apply = button('Use this version and keep my draft', () => {
                draft.version = latest.version;protection?.acceptVersion(latest.version); error.textContent = 'Version updated. Review your draft before saving.'; apply.remove();
              }); section.append(apply);
            } catch (failure) { error.textContent = failure.message; }
          });
          review.dataset.rebase = 'true'; section.append(review);
        }
      } finally { for(const[input,wasDisabled]of disabled)input.disabled=wasDisabled;submit.disabled = false; }
    });
    section.append(element, button('Cancel editing', () => {
      screen.nativeDrafts.delete(key); section.remove();
      protection?.stop();
      if (screen.view === 'capa-submit' && !screen.detailId) screen.reload();
    }));
    host.append(section);
  }
  function retire(screen, report) {
    if (!report.permissions?.retire || !screen.isCurrent() || window.TicketContinuity.paused) return;
    if (screen.retirementDialog) return;
    const dialog = node('dialog', undefined, 'capa-retirement-dialog');
    screen.retirementDialog = dialog;
    const heading = node('h2','Delete test CAPA'); heading.id = 'capa-retirement-heading';
    dialog.setAttribute('aria-labelledby', heading.id);
    dialog.append(heading, node('p',`${reference(report.capaNo)} — ${report.title}`),
      node('p','This TEST DATA record will be removed from the active CAPA Register, Dashboard statistics and Action Tracking. Its saved information and audit history will be retained.'));
    const element = node('form', undefined, 'ticket-form');
    const label = node('label','Retirement reason *'), reason = node('textarea');
    reason.name = 'reason'; reason.required = true; reason.maxLength = 1000; reason.rows = 3;
    label.append(reason);
    const error = node('p','','error'); error.setAttribute('role','alert');
    const commands = node('div',undefined,'ticket-actions');
    let pending = false;
    const cancel = button('Cancel',()=>dialog.close());
    const confirm = node('button','Confirm Delete','btn primary'); confirm.type = 'submit';
    commands.append(cancel,confirm); element.append(label,error,commands);dialog.append(element);
    dialog.addEventListener('cancel',event=>{if(pending)event.preventDefault();});
    dialog.addEventListener('close',()=>{dialog.remove();if(screen.retirementDialog===dialog)screen.retirementDialog=null;},{once:true});
    element.addEventListener('submit',async event=>{
      event.preventDefault(); if(pending)return;
      if(!screen.isCurrent() || window.TicketContinuity.paused){error.textContent='Sign in with the original Administrator account to continue.';return;}
      if(!reason.value.trim()){error.textContent='Enter a retirement reason.';return;}
      pending=true;cancel.disabled=true;confirm.disabled=true;error.textContent='';
      try {
        await screen.api(`/capa/reports/${report.id}/retire`,{method:'PATCH',body:{version:report.version,confirm:reference(report.capaNo),reason:reason.value.trim()}});
        dialog.close();
        if(!screen.isCurrent())return;
        screen.nativeNotice=`${reference(report.capaNo)} retired from the active CAPA Register.`;
        await screen.reload();
      } catch(failure){error.textContent=failure.message;}
      finally {pending=false;cancel.disabled=false;confirm.disabled=false;}
    });
    document.body.append(dialog);dialog.showModal();cancel.focus();
  }
  async function classifyTest(screen, report) {
    if(!report.permissions?.classifyTest || !screen.isCurrent() || window.TicketContinuity.paused || screen.classificationDialog) return;
    const dialog=node('dialog',undefined,'capa-retirement-dialog');screen.classificationDialog=dialog;
    const heading=node('h2','Verify CAPA as test data');heading.id='capa-classification-heading';dialog.setAttribute('aria-labelledby',heading.id);
    const content=node('div','Loading the latest saved CAPA…');dialog.append(heading,content);
    const cancel=button('Cancel',()=>dialog.close());dialog.append(cancel);
    let pending=false;
    dialog.addEventListener('cancel',event=>{if(pending)event.preventDefault();});
    dialog.addEventListener('close',()=>{dialog.remove();if(screen.classificationDialog===dialog)screen.classificationDialog=null;},{once:true});
    document.body.append(dialog);dialog.showModal();cancel.focus();
    try {
      const latest=(await screen.api(`/capa/reports/${report.id}`)).data;
      if(!dialog.open || !screen.isCurrent())return;
      if(!latest.permissions?.classifyTest)throw new Error('This CAPA is no longer eligible for test-data verification. Refresh the Register.');
      content.replaceChildren();
      const details=node('dl',undefined,'capa-classification-details');
      for(const [label,value] of [['CAPA Number',reference(latest.capaNo)],['Record ID',latest.id],['CAPA Title',latest.title],['Owner',`${latest.issuedBy} (User ID ${latest.created_by})`],['Status',latest.status],['Problem Description',latest.description]])details.append(node('dt',label),node('dd',value));
      content.append(details,node('p','Review this saved record before continuing. Genuine operational CAPAs must not be classified as test data. Verification records your decision in audit history; retirement requires a separate Delete confirmation.'));
      const element=node('form',undefined,'ticket-form');
      const attestation=node('label','I reviewed the record ID, title and ownership and confirm this is test data, not a genuine operational CAPA.');
      const checked=node('input');checked.type='checkbox';checked.name='confirmedTestData';checked.required=true;attestation.prepend(checked);
      const confirmation=node('label',`Type ${reference(latest.capaNo)} to confirm`),confirm=node('input');confirm.name='confirm';confirm.required=true;confirm.maxLength=100;confirmation.append(confirm);
      const reasonLabel=node('label','Test classification reason *'),reason=node('textarea');reason.name='reason';reason.required=true;reason.maxLength=1000;reason.rows=3;reasonLabel.append(reason);
      const error=node('p','','error');error.setAttribute('role','alert');
      const commands=node('div',undefined,'ticket-actions'),save=node('button','Confirm Test Classification','btn primary');save.type='submit';commands.append(cancel,save);
      element.append(attestation,confirmation,reasonLabel,error,commands);content.append(element);
      element.addEventListener('submit',async event=>{
        event.preventDefault();if(pending)return;
        if(!screen.isCurrent() || window.TicketContinuity.paused){error.textContent='Sign in with the original Administrator account to continue.';return;}
        if(!checked.checked || confirm.value.trim()!==reference(latest.capaNo) || !reason.value.trim()){error.textContent='Confirm this is test data, enter the CAPA number exactly and provide a reason.';return;}
        pending=true;cancel.disabled=true;save.disabled=true;error.textContent='';
        try {
          await screen.api(`/capa/reports/${latest.id}/classify-test`,{method:'PATCH',body:{version:latest.version,confirm:confirm.value.trim(),confirmedTestData:true,reviewedTitle:latest.title,reviewedOwnerId:latest.created_by,reason:reason.value.trim()}});
          dialog.close();if(!screen.isCurrent())return;
          screen.nativeNotice=`${reference(latest.capaNo)} explicitly verified as TEST DATA. Delete is now available; the record remains active until separately confirmed.`;
          await screen.reload();
        } catch(failure){error.textContent=failure.message;}
        finally {pending=false;cancel.disabled=false;save.disabled=false;}
      });
    } catch(failure){if(dialog.open)content.textContent=failure.message;}
  }
  const recordFields = [ ['title','Title'], ['description','Description','textarea'], ['department','Department'],
    ['capaType','CAPA type','select',['Corrective','Preventive']], ['dateIssued','Date issued','date'],
    ['dueDate','Due date','date'], ['rootCause','Root cause','textarea'] ];
  const recordValues = record => ({ title: record?.title || '', description: record?.description || '', department: record?.department || '',
    capaNo:record?.capaNo, capaType: record?.capaType || 'Corrective', dateIssued: record ? record.dateIssued : new Date().toISOString().slice(0,10), dueDate: record?.due_date || '', rootCause: record?.rootCause || '', reportFields: record?.reportFields || {}, version: record?.version,updatedAt:record?.updatedAt,
    ...(record?.nativeActions?.some(a=>a.proposal_state==='Proposed')?{proposedActions:(record.nativeActions||[]).filter(a=>a.proposal_state==='Proposed').map(a=>({id:a.id,clientKey:a.proposal_key,actionType:a.action_type,description:a.description,proposedPersonnel:a.proposed_personnel,dueDate:a.due_date}))}:{}) });
  async function submit(screen) {
    let recovered;
    if(screen.config.version===2&&!screen.nativeDrafts.has('create'))recovered=await window.CapaDraftProtection?.restoreCreate(screen);
    if(!screen.isCurrent())return;
    screen.body.replaceChildren(); screen.body.dataset.state='ready'; screen.body.setAttribute('aria-busy','false');
    form(screen, screen.body, { key:'create', title:'Submit CAPA',recordId:recovered?.record.id, values:{...recordValues(recovered?.record),restoredDraft:Boolean(recovered)}, fields:recordFields,
      save:(body,key)=>screen.api('/capa/reports',{method:'POST',body,headers:{'Idempotency-Key':key}}) });
  }
  function controls(screen, record, card) {
    const draftHost = node('div');
    const commands = node('div', undefined, 'ticket-actions');
    const editing = key => !!draftHost.querySelector(`[data-capa-draft="${key}"]`);
    const openEdit = () => {
      if (editing('edit')) return;
      form(screen,draftHost,{key:'edit',title:'Edit CAPA',recordId:record.id,values:recordValues(record),fields:recordFields,assignedActions:record.nativeActions,
        save:body=>screen.api(`/capa/reports/${record.id}`,{method:'PATCH',body})});
    };
    if (record.permissions.edit) commands.append(button('Edit CAPA',openEdit));
    if(screen.autoRestoreEdit&&record.permissions.edit){screen.autoRestoreEdit=false;openEdit();}
    const openAssign = () => {
      if (editing('assign')) return;
      form(screen,draftHost,{key:'assign',title:'Assign action',recordId:record.id,values:{description:'',assignedTo:screen.people[0]?.id,dueDate:record.due_date,version:record.version,...(screen.config.officialReportFields ? {actionType:record.capaType} : {})},
        fields:[['description','Action description','textarea'],...(screen.config.officialReportFields ? [['actionType','Action category','select',['Corrective','Preventive']]] : []),['assignedTo','Responsible person','select',screen.people],['dueDate','Action due date','date']],
        save:(body,key)=>screen.api(`/capa/reports/${record.id}/actions`,{method:'POST',body,headers:{'Idempotency-Key':key}})});
    };
    if (record.permissions.assign) commands.append(button('Assign action',openAssign));
    for (const [action,label] of [['submit','Submit CAPA'],['submitReview','Submit for review'],['approve','Approve CAPA'],['reject','Return for changes'],['close','Close CAPA'],['reopen','Reopen CAPA'],['editReview','Edit closure and approver comments']]) {
      if (!record.permissions[action]) continue;
      commands.append(button(label,()=> {
        const key=`workflow-${action}`; if(editing(key)) return;
        const reviewing=screen.config.version===2&&['approve','reject','close','editReview'].includes(action);
        const required=action==='reject'?['approverComments']:action==='close'||action==='editReview'&&record.status==='Closed'?['closureRemarks']:[];
        const reviewFields=[...(action==='reject'?[]:[['closureRemarks',`Closure Remarks${required.includes('closureRemarks')?' *':' (optional)'}`,'textarea']]),['approverComments',`Approver Comments${required.includes('approverComments')?' *':' (optional)'}`,'textarea']];
        form(screen,draftHost,{key,title:label,recordId:record.id,values:reviewing?{closureRemarks:record.reviewDetails?.closureRemarks||'',approverComments:record.reviewDetails?.approverComments||'',version:record.version}:{note:'',version:record.version},fields:reviewing?reviewFields:[['note',action==='close'?'Closure remarks':action==='approve'?'Administrator comments':'Workflow note','textarea']],...(reviewing?{requiredFields:required}:{}),
          save:body=>screen.api(`/capa/reports/${record.id}/workflow`,{method:'PATCH',body:{...body,action}})});
      }));
    }
    if (screen.config.version === 2 && screen.view === 'capa-submit') commands.append(button('Submit another CAPA', () => { screen.detailId = null; screen.reload(); }));
    card.append(commands,draftHost);
    if(screen.nativeDrafts.has('edit') && record.permissions.edit) openEdit();
    if(screen.nativeDrafts.has('assign') && record.permissions.assign) openAssign();
    const actionBox=node('section',undefined,'native-capa-actions'); actionBox.append(node('h3','CAPA actions'));
    for(const action of record.nativeActions) {
      const item=node('section',undefined,'card native-capa-action');
      item.append(node('h4',action.description),node('p',`${screen.config.officialReportFields ? `${action.action_type || record.capaType} · ` : ''}${action.assigned_name} · Due ${action.due_date} · ${action.status} · ${action.progress}%`));
      if(action.completion_note) item.append(node('p',action.completion_note));
      if(action.evidence_url) { const link=node('a','Supporting evidence'); link.href=action.evidence_url; link.target='_blank'; link.rel='noopener noreferrer'; item.append(link); }
      if(action.evidence_exception) item.append(node('p', `Administrator evidence exception: ${action.evidence_exception}`));
      const openAssignment = () => {
        const key = `assignment-${action.id}`; if (editing(key)) return;
        form(screen,draftHost,{key,title:'Edit action assignment',recordId:record.id,
          values:{description:action.description,assignedTo:action.assigned_to,dueDate:action.due_date,version:record.version,...(screen.config.officialReportFields ? {actionType:action.action_type || record.capaType} : {})},
          fields:[['description','Action description','textarea'],...(screen.config.officialReportFields ? [['actionType','Action category','select',['Corrective','Preventive']]] : []),['assignedTo','Responsible person','select',screen.people],['dueDate','Action due date','date']],
          save:body=>screen.api(`/capa/reports/${record.id}/actions/${action.id}/assignment`,{method:'PATCH',body})});
      };
      if(record.permissions.assign && action.status !== 'Completed') item.append(button(action.proposal_state==='Proposed'?'Confirm assignment':'Edit assignment',openAssignment));
      if(screen.nativeDrafts.has(`assignment-${action.id}`) && record.permissions.assign && action.status !== 'Completed') openAssignment();
      const openProgress=()=>{
        const key=`action-${action.id}`; if(editing(key)) return;
        form(screen,draftHost,{key,title:`Update action: ${action.description}`,recordId:record.id,
          values:{status:action.status,progress:action.progress,note:action.completion_note,evidence:action.evidence_url || '',evidenceException:action.evidence_exception || '',version:record.version},
          fields:[['status','Action status','select',['Pending','In Progress','Completed']],['progress','Progress (%)','number'],['note','Progress / completion remarks','textarea'], ...(screen.config.version === 2 ? [['evidence','Supporting evidence HTTPS URL'], ...(record.permissions.assign ? [['evidenceException','Administrator evidence exception','textarea']] : [])] : [])],
          save:body=>screen.api(`/capa/reports/${record.id}/actions/${action.id}`,{method:'PATCH',body:{...body,progress:Number(body.progress)}})});
      };
      if(action.canUpdate) item.append(button('Update progress',openProgress));
      if(screen.nativeDrafts.has(`action-${action.id}`) && action.canUpdate) openProgress();
      actionBox.append(item);
    }
    if(!record.nativeActions.length) actionBox.append(node('p','No corrective actions assigned.'));
    card.append(actionBox);
    if(screen.config.version===2){
      const review=record.reviewDetails||{},box=node('section',undefined,'native-capa-review-details');box.append(node('h3','Closure and approval'));
      const values=[['Closure Remarks',review.closureRemarks],['Approver Comments',review.approverComments],['Approved By',review.approvedBy],['Approval Date',review.approvalDate],['Approval Timestamp',review.approvalTimestamp?`${review.approvalTimestamp} UTC`:''],['Approval Decision',review.decision||'Not recorded']];
      if(review.decision?.startsWith('Rejected'))values.push(['Review Decision By',review.decisionBy],['Review Decision Timestamp',review.decisionTimestamp?`${review.decisionTimestamp} UTC`:'']);
      const list=node('dl');for(const[label,value]of values){const entry=node('div');entry.append(node('dt',label),node('dd',value||'Not recorded'));list.append(entry);}box.append(list);card.append(box);
    }
    const comments=node('section');comments.append(node('h3','Comments'));
    for(const comment of record.comments) comments.append(node('p',`${comment.author_name} · ${comment.created_at}: ${comment.body}`));
    if(record.permissions.comment) form(screen,comments,{key:'comment',title:'Add CAPA comment',recordId:record.id,values:{body:'',version:record.version},fields:[['body','Comment','textarea']],
      save:(body,key)=>screen.api(`/capa/reports/${record.id}/comments`,{method:'POST',body,headers:{'Idempotency-Key':key}})});
    card.append(comments);
    const history=node('details',undefined,'native-capa-history');history.append(node('summary','Audit history'));
    for(const event of record.history) {
      const entry=node('details'); entry.append(node('summary',`${event.created_at} · ${event.actor_name} · ${event.action}`),node('p',event.note));
      entry.append(node('pre',`Before: ${visibleHistory(screen, event.before_json || 'None')}\nAfter: ${visibleHistory(screen, event.after_json)}`));history.append(entry);
    }
    card.append(history);
    if (record.issuedReports?.length) {
      const issued = node('details', undefined, 'native-capa-history'); issued.append(node('summary', 'Retained approved / closed reports'));
      for (const report of record.issuedReports) {
        const link = node('a', `Version ${report.record_version} · ${report.issue_event === 'close' ? 'Closed' : 'Approved'} · ${report.issued_at}`);
        link.href = `/api/capa/reports/${encodeURIComponent(record.id)}/issued/${report.record_version}/pdf`; link.target = '_blank'; link.rel = 'noopener';
        const entry = node('p'); entry.append(link); issued.append(entry);
      }
      card.append(issued);
    }
    // Workflow editors are restored after an authorization pause without losing drafts.
    for(const [key] of screen.nativeDrafts) if(key.startsWith('workflow-')) {
      const action=key.slice('workflow-'.length);
      if(record.permissions[action]) [...commands.querySelectorAll('button')].find(button=>button.textContent===({submit:'Submit CAPA',submitReview:'Submit for review',approve:'Approve CAPA',reject:'Return for changes',close:'Close CAPA',reopen:'Reopen CAPA',editReview:'Edit closure and approver comments'}[action]))?.click();
    }
  }
  window.NativeCapa={dirty,submit,controls,reference,retire,classifyTest};
})();
