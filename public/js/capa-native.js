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
  function form(screen, host, { key, title, values, fields, save, recordId }) {
    let draft = screen.nativeDrafts.get(key);
    if (!draft) {
      draft = { values: { ...values }, dirty: false, key: crypto.randomUUID(), version: values.version };
      screen.nativeDrafts.set(key, draft);
    }
    if (!draft.dirty) { draft.values = { ...values }; draft.version = values.version; }
    const section = node('section', undefined, 'card native-capa-editor');
    section.append(node('h3', title));
    const element = node('form', undefined, 'ticket-form'); element.dataset.capaDraft = key;
    for (const [name, label, type = 'text', choices] of fields) {
      const wrapper = node('label', label);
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
      if (type === 'number') { input.min = '0'; input.max = '100'; }
      if (type === 'textarea') { input.rows = 3; input.maxLength = name === 'description' ? 20000 : 5000; }
      if (type === 'text') input.maxLength = name === 'evidence' ? 2000 : name === 'title' ? 200 : 100;
      const update = () => { draft.values[name] = input.value; draft.dirty = true; draft.key = crypto.randomUUID(); };
      input.addEventListener('input', update); input.addEventListener('change', update);
      wrapper.append(input); element.append(wrapper);
    }
    if (screen.config.officialReportFields && ['create','edit'].includes(key)) {
      const group = node('details', undefined, 'native-capa-report-fields');
      group.append(node('summary', 'Official report details (optional)'), node('p', 'Title, problem description, department, dates and root cause use the information above. Approval and closure come from the Administrator workflow.', 'muted'));
      for (const [name, [label, type, max]] of Object.entries(screen.config.officialReportFields)) {
        const wrapper = node('label', label), input = node(type === 'textarea' ? 'textarea' : type === 'select' ? 'select' : 'input');
        if (type === 'select') for (const value of ['','YES','NO']) { const option = node('option', value || 'Not recorded'); option.value = value; input.append(option); }
        else if (type !== 'textarea') input.type = type;
        if (type === 'textarea') input.rows = 3;
        if (max) input.maxLength = max;
        input.name = `reportFields.${name}`; input.value = draft.values.reportFields?.[name] || '';
        const update = () => { draft.values.reportFields = { ...draft.values.reportFields, [name]: input.value }; draft.dirty = true; draft.key = crypto.randomUUID(); };
        input.addEventListener('input', update); input.addEventListener('change', update);
        wrapper.append(input); group.append(wrapper);
      }
      element.append(group);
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
  const recordFields = [ ['title','Title'], ['description','Description','textarea'], ['department','Department'],
    ['capaType','CAPA type','select',['Corrective','Preventive']], ['dateIssued','Date issued','date'],
    ['dueDate','Due date','date'], ['rootCause','Root cause','textarea'] ];
  const recordValues = record => ({ title: record?.title || '', description: record?.description || '', department: record?.department || '',
    capaType: record?.capaType || 'Corrective', dateIssued: record?.dateIssued || new Date().toISOString().slice(0,10), dueDate: record?.due_date || '', rootCause: record?.rootCause || '', reportFields: record?.reportFields || {}, version: record?.version });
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
      form(screen,draftHost,{key:'edit',title:'Edit CAPA',recordId:record.id,values:recordValues(record),fields:recordFields,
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
  window.NativeCapa={dirty,submit,controls,reference};
})();
