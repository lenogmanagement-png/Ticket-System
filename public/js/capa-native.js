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
  const dirty = screen => [...screen.nativeDrafts.values()].some(draft => draft.dirty);
  function form(screen, host, { key, title, values, fields, save, recordId, assignedActions = [] }) {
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
      const actions=sectionGroup('SECTION D — ACTION SUMMARY',['dueDate','preventiveRequired']);
      actions.append(node('p','Actions use the existing CAPA Action Tracking records. After submission, authorized Administrators can assign multiple corrective and preventive actions. Their saved status is included automatically in the next PDF.','muted'));
      for(const type of ['Corrective','Preventive']){actions.append(node('h4',`${type} Actions`));const entries=assignedActions.filter(a=>a.action_type===type);if(!entries.length)actions.append(node('p','No actions assigned.','muted'));for(const action of entries)actions.append(node('p',`${action.description} · ${action.assigned_name} · ${action.due_date} · ${action.status}`));}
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
    const submit = node('button', key === 'create' && screen.config.version === 2 ? 'Save CAPA' : 'Save', 'btn primary'); submit.type = 'submit';
    element.append(error, submit);
    element.addEventListener('submit', async event => {
      event.preventDefault(); if (submit.disabled) return;
      const incomplete = isoRecord && (key === 'edit' || saveDraft?.checked);
      if (isoRecord && !incomplete && !element.reportValidity()) { error.textContent = 'Complete the required ISO fields, or choose Save as draft.'; return; }
      if (!screen.isCurrent() || window.TicketContinuity.paused) { error.textContent = 'Sign in with the original account to save. Your draft is retained.'; return; }
      submit.disabled = true; error.textContent = '';
      draft.dirty = true;
      try {
        const { reportFields, ...values } = draft.values;
        const result = await save({ ...values, ...(screen.config.officialReportFields && ['create','edit'].includes(key) ? { reportFields: reportFields || {} } : {}), version: draft.version }, draft.key);
        if (!screen.isCurrent()) return;
        screen.nativeDrafts.delete(key);
        screen.nativeNotice = result?.data?.capaNo ? `${screen.config.version === 2 ? reference(result.data.capaNo) : result.data.capaNo} saved successfully.` : 'Saved successfully.';
        if (result?.data?.id) screen.detailId = result.data.id;
        await screen.reload();
      } catch (failure) {
        error.textContent = failure.message;
        if (failure.status === 409 && recordId && !section.querySelector('[data-rebase]')) {
          const review = button('Review latest record version', async () => {
            try {
              const latest = (await screen.api(`/capa/reports/${recordId}`)).data;
              error.textContent = `Current record: ${latest.title}; status ${latest.status}; version ${latest.version}. Your draft is unchanged.`;
              const apply = button('Use this version and keep my draft', () => {
                draft.version = latest.version; error.textContent = 'Version updated. Review your draft before saving.'; apply.remove();
              }); section.append(apply);
            } catch (failure) { error.textContent = failure.message; }
          });
          review.dataset.rebase = 'true'; section.append(review);
        }
      } finally { submit.disabled = false; }
    });
    section.append(element, button('Cancel editing', () => {
      screen.nativeDrafts.delete(key); section.remove();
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
    capaNo:record?.capaNo, capaType: record?.capaType || 'Corrective', dateIssued: record ? record.dateIssued : new Date().toISOString().slice(0,10), dueDate: record?.due_date || '', rootCause: record?.rootCause || '', reportFields: record?.reportFields || {}, version: record?.version });
  function submit(screen) {
    screen.body.replaceChildren(); screen.body.dataset.state='ready'; screen.body.setAttribute('aria-busy','false');
    form(screen, screen.body, { key:'create', title:'Submit CAPA', values:recordValues(), fields:recordFields,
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
    const openAssign = () => {
      if (editing('assign')) return;
      form(screen,draftHost,{key:'assign',title:'Assign action',recordId:record.id,values:{description:'',assignedTo:screen.people[0]?.id,dueDate:record.due_date,version:record.version,...(screen.config.officialReportFields ? {actionType:record.capaType} : {})},
        fields:[['description','Action description','textarea'],...(screen.config.officialReportFields ? [['actionType','Action category','select',['Corrective','Preventive']]] : []),['assignedTo','Responsible person','select',screen.people],['dueDate','Action due date','date']],
        save:(body,key)=>screen.api(`/capa/reports/${record.id}/actions`,{method:'POST',body,headers:{'Idempotency-Key':key}})});
    };
    if (record.permissions.assign) commands.append(button('Assign action',openAssign));
    for (const [action,label] of [['submit','Submit CAPA'],['submitReview','Submit for review'],['approve','Approve CAPA'],['reject','Return for changes'],['close','Close CAPA'],['reopen','Reopen CAPA']]) {
      if (!record.permissions[action]) continue;
      commands.append(button(label,()=> {
        const key=`workflow-${action}`; if(editing(key)) return;
        form(screen,draftHost,{key,title:label,recordId:record.id,values:{note:'',version:record.version},fields:[['note',action === 'close' ? 'Closure remarks' : action === 'approve' ? 'Administrator comments' : 'Workflow note','textarea']],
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
      if(record.permissions.assign && action.status !== 'Completed') item.append(button('Edit assignment',openAssignment));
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
      if(record.permissions[action]) [...commands.querySelectorAll('button')].find(button=>button.textContent===({submit:'Submit CAPA',submitReview:'Submit for review',approve:'Approve CAPA',reject:'Return for changes',close:'Close CAPA',reopen:'Reopen CAPA'}[action]))?.click();
    }
  }
  window.NativeCapa={dirty,submit,controls,reference,retire,classifyTest};
})();
