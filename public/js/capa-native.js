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
  const reference = value => String(value ?? '').replace(/^DRAFT-.*$/, '').replace(/^(TEST-)?CAPA-(?:V2-)?(\d+)$/, (_match, test, digits) => `${test || ''}CAPA-${digits.replace(/^0+(?=\d)/, '').padStart(3, '0')}`);
  const visibleHistory = (screen, value) => screen.config.version === 2
    ? String(value).replace(/DRAFT-[a-f0-9-]+/g,'Not assigned (Draft)').replace(/(?:TEST-)?CAPA-V2-\d+/g, reference) : value;
  const dirty = screen => [...screen.nativeDrafts.values()].some(draft => draft.dirty||draft.persistence);
  function form(screen, host, { key, title, values, fields, save, recordId, assignedActions = [], requiredFields, onSaved, onCancel }) {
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
    for (const [name, label, kind = 'text', choices] of fields) {
      const type=isoRecord&&name==='department'?'textarea':kind;
      const isoLabels = {title:'CAPA Title / Event Title',description:'Detailed Problem Description',department:'Impacted Department',rootCause:'Root Cause(s) — one per line'};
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
      const sectionGroup = (label, entries) => {const group=node('fieldset',undefined,'native-capa-iso-section');group.append(node('legend',label));for(const name of entries){const field=baseNodes.get(name)||reportNodes.get(name);if(field)group.append(field);}element.append(group);return group;};
      const general=sectionGroup('STEP 1 — GENERAL INFORMATION',['dateIssued','sourceOfProblem','capaType','department','title']);
      const issuingDepartment=draft.values.issuingDepartment ?? screen.config.currentDepartment ?? '';
      const issuing=node('p',issuingDepartment?`Issuing Department (issuer’s account): ${issuingDepartment}`:'Issuing Department is not recorded on the issuer’s account. The report header will remain blank; impacted departments are recorded separately.','muted');issuing.dataset.capaIssuingDepartment='true';general.insertBefore(issuing,general.children[1]);
      const number=node('label','CAPA Number', 'native-capa-number');number.dataset.capaNumber='true';
      const control=node('span',undefined,'native-capa-number-control');
      const numberInput=node('input');numberInput.name='capaNumber';numberInput.type='text';numberInput.inputMode='numeric';numberInput.pattern='[0-9]{3,9}';numberInput.maxLength=9;numberInput.placeholder='001';numberInput.setAttribute('aria-label','CAPA Number');
      const digits=value=>String(value||'').match(/^(?:(?:TEST-)?CAPA-(?:V2-)?)?(\d+)$/)?.[1]?.replace(/^0+(?=\d)/,'').padStart(3,'0')||'';
      if(draft.values.capaNumber===undefined)draft.values.capaNumber=digits(draft.values.capaNo);
      numberInput.value=draft.values.capaNumber;
      // Preserve historical draft references under their original numbering scheme.
      numberInput.readOnly=Boolean(values.capaNo&&!/^\d+$/.test(values.capaNo));
      const feedback=node('span','','muted native-capa-number-feedback');feedback.setAttribute('role','status');
      let numberCheck=0;
      const updateNumber=()=>{numberCheck++;numberInput.setCustomValidity('');feedback.textContent='';draft.values.capaNumber=numberInput.value;draft.dirty=true;draft.key=crypto.randomUUID();};
      numberInput.addEventListener('input',updateNumber);
      numberInput.addEventListener('blur',async()=>{
        if(!numberInput.value||numberInput.readOnly)return;
        if(!/^[0-9]{1,9}$/.test(numberInput.value)||!/[1-9]/.test(numberInput.value)){numberInput.setCustomValidity('Enter digits starting from 001.');feedback.textContent=numberInput.validationMessage;return;}
        numberInput.value=digits(numberInput.value);updateNumber();const revision=numberCheck;
        try{await screen.api(`/capa/number-availability?number=${encodeURIComponent(numberInput.value)}${recordId||draft.persistence?.recordId?`&recordId=${recordId||draft.persistence.recordId}`:''}`);if(revision===numberCheck)feedback.textContent='Number available.';}
        catch(error){if(revision!==numberCheck)return;feedback.textContent=error.code==='CAPA_NUMBER_CONFLICT'?'Number already used. Choose another number.':error.message;if(error.code==='CAPA_NUMBER_CONFLICT')numberInput.setCustomValidity(error.message);}
      });
      control.append(numberInput);number.append(control,feedback);if(numberInput.readOnly)number.append(node('span',`Historical reference: ${reference(values.capaNo)} (retained)`,'muted'));general.insertBefore(number,general.children[1]);
      const problem=sectionGroup('STEP 2 — PROBLEM DESCRIPTION',['description','errorDetectedBy','namesInvolved','occurrenceDate','identificationDate','eventType','impact']);
      const eventTitle=node('p',`Event Title: ${draft.values.title||'Enter the CAPA Title in General Information'}`);eventTitle.dataset.capaEventTitle='true';problem.insertBefore(eventTitle,reportNodes.get('eventType'));
      sectionGroup('STEP 3 — EXECUTIVE SUMMARY AND ROOT CAUSE',['executiveSummary','issueSummary','rootCause']);
      const actions=sectionGroup('STEP 4 — ACTION MANAGEMENT',[...(screen.config.proposedActionsAvailable?[]:['preventiveRequired'])]);
      if(screen.config.proposedActionsAvailable){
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
      baseNodes.get('dueDate')?.remove();
      const closure=sectionGroup('STEP 5 — CLOSURE INFORMATION',['closureRemarks','comments']);
      for(const [label,type] of [['Approved By (KIV)','text'],['Date (KIV)','date']]){
        const wrapper=node('label',label),input=node('input');
        input.type=type;input.disabled=true;input.readOnly=true;input.value='';
        if(type==='text')input.placeholder='Reserved for future development';
        wrapper.append(input);closure.append(wrapper);
      }
      const approval=sectionGroup('STEP 6 — REVIEW AND SUBMIT',[]);
      if(screen.config.pdfFormat==='automatic-continuation')approval.append(node('p','PDF rows expand and additional pages are added when needed. Expanded reports carry a continuation-format notice pending document-control approval.','muted'));
      const reviewSummary=node('div',undefined,'capa-review-summary');approval.append(reviewSummary);
      const note=node('p','* Required before final submission. Save as Draft allows incomplete information.');element.prepend(note);
    }
    const error = node('p', '', 'error'); error.setAttribute('role','alert');
    let saveDraft, wizard;
    if (key === 'create' && screen.config.version === 2) {
      const label = node('label', 'Save as draft'); saveDraft = node('input'); saveDraft.type = 'checkbox';
      saveDraft.checked = draft.values.draft === true; saveDraft.addEventListener('change', () => { draft.values.draft = saveDraft.checked; draft.dirty = true; draft.key = crypto.randomUUID(); });
      label.append(saveDraft); if(!isoRecord)element.append(label);
    }
    let protection;
    if(isoRecord&&screen.config.version===2&&window.CapaDraftProtection){
      const status=node('p','','muted capa-draft-status');status.setAttribute('role','status');element.append(status);
      protection=window.CapaDraftProtection.attach(screen,draft,element,status,{kind:key,recordId,restored:Boolean(values.restoredDraft)});
    }
    const submit = node('button', key === 'create' && screen.config.version === 2 ? 'Save CAPA' : 'Save', 'btn primary'); submit.type = 'submit';
    element.append(error, submit);
    if (isoRecord) {
      const steps=[...element.querySelectorAll(':scope > .native-capa-iso-section')];
      const labels=['General Information','Problem Description','Summary & Root Cause','Action Management','Closure Information','Review & Submit'];
      const navigation=node('nav',undefined,'capa-step-navigation');navigation.setAttribute('aria-label','CAPA submission steps');
      let current=draft.step||0;
      const stepButtons=labels.map((label,index)=>{const control=button(`${index+1}. ${label}`,()=>show(index));navigation.append(control);return control;});
      element.prepend(navigation);
      const review=()=>{
        const host=element.querySelector('.capa-review-summary');host.replaceChildren();
        const f=draft.values.reportFields||{};
        const date=value=>/^\d{4}-\d{2}-\d{2}$/.test(value||'')?value.split('-').reverse().join('/'):value;
        const detailList=(values)=>{
          const list=node('dl',undefined,'capa-report capa-review-fields');
          for(const[label,value,full]of values){const row=node('div',undefined,full?'capa-review-wide':undefined);row.append(node('dt',label),node('dd',value||'Not entered'));list.append(row);}return list;
        };
        const group=(heading,values)=>{const section=node('section',undefined,'capa-review-section');section.append(node('h4',heading),detailList(values));host.append(section);return section;};
        group('General Information',[
          ['CAPA Number',valuesNumber()],['Date Issued',date(draft.values.dateIssued)],['CAPA Title / Event Title',draft.values.title,true],
          ['Source of Problem',f.sourceOfProblem],['CAPA Type',draft.values.capaType],['Issuing Department',draft.values.issuingDepartment ?? screen.config.currentDepartment],['Impacted Department',draft.values.department]
        ]);
        group('Problem Description',[
          ['Detailed Problem Description',draft.values.description,true],['Error Detected By',f.errorDetectedBy],['Personnel Involved',f.namesInvolved],
          ['Date of Occurrence',date(f.occurrenceDate)],['Date of Problem Identified By',date(f.identificationDate)],['Event Type',f.eventType],['Impact',f.impact,true]
        ]);
        group('Summary & Root Cause',[
          ['Executive Summary',f.executiveSummary,true],['Issue Summary',f.issueSummary,true],['Root Cause',draft.values.rootCause,true]
        ]);
        const actions=group('Action Management',[['Preventive Action Required',f.preventiveRequired]]);
        const proposalCards=[];
        const proposed=(draft.values.proposedActions||[]).map(a=>{
          const saved=assignedActions.find(item=>item.id===a.id);
          return {...a,number:saved?.action_number,status:'Proposed'};
        });
        const assigned=assignedActions.filter(a=>a.proposal_state!=='Proposed').map(a=>({actionType:a.action_type,description:a.description,proposedPersonnel:a.assigned_name,dueDate:a.due_date,number:a.action_number,status:a.status}));
        for(const type of ['Corrective','Preventive']){
          const entries=[...proposed,...assigned].filter(a=>a.actionType===type).sort((a,b)=>(a.number??Infinity)-(b.number??Infinity));
          if(!entries.length)continue;
          actions.append(node('h5',`${type} Actions`));
          if(type==='Preventive'&&f.preventiveRequired==='NO')actions.append(node('p','Previously entered preventive actions are retained; Preventive Action Required is NO.','muted'));
          const used=new Set(entries.map(a=>a.number).filter(Boolean));let next=Math.max(0,...assignedActions.filter(a=>a.action_type===type).map(a=>a.action_number||0))+1;
          for(const action of entries){
            while(used.has(next))next++;
            const number=action.number||next++;used.add(number);
            const card=node('article',undefined,'capa-review-action');card.dataset.actionType=type;card.dataset.actionNumber=number;
            card.append(node('h6',`${type} Action ${number}`),detailList([
              ['Action Number',action.number?number:`${number} (proposed)`],['Current Status',action.status],['Description',action.description,true],
              ['Proposed Responsible Personnel',action.proposedPersonnel],['Target Completion Date',date(action.dueDate)]
            ]));actions.append(card);if(action.clientKey)proposalCards.push([card,action.clientKey]);
          }
        }
        group('Closure Information',[['Closure Remarks',f.closureRemarks,true],['Comments',f.comments,true],['Approved By (KIV)','Reserved for future development'],['Date (KIV)','Reserved for future development']]);
        // Read saved row numbers, including gaps retained by withdrawn actions.
        // This only updates displayed metadata; draft values and saves are untouched.
        if(protection?.recordId)screen.api(`/capa/reports/${protection.recordId}`).then(result=>{
          for(const[card,key]of proposalCards){
            const saved=result.data.nativeActions.find(a=>a.proposal_key===key);
            if(!saved||!card.isConnected)continue;
            card.dataset.actionNumber=saved.action_number;
            card.querySelector('h6').textContent=`${saved.action_type} Action ${saved.action_number}`;
            card.querySelector('dd').textContent=saved.action_number;
          }
        }).catch(()=>{});
      };
      const valuesNumber=()=>draft.values.capaNo&&!/^\d+$/.test(draft.values.capaNo)?reference(draft.values.capaNo):draft.values.capaNumber?.padStart(3,'0')||'Not entered (Draft)';
      const commands=node('div',undefined,'ticket-actions capa-wizard-commands');
      const previous=button('Previous Section',()=>show(current-1)),next=button('Next Section',()=>show(current+1));
      let savingDraft=false;
      const saveCurrentDraft=async()=>{await protection.commit(true);};
      const lockDraft=()=>{const controls=[...section.querySelectorAll('input,textarea,select,button')].map(input=>[input,input.disabled]);for(const[input]of controls)input.disabled=true;return()=>{for(const[input,disabled]of controls)input.disabled=disabled;};};
      const saveIncomplete=button('Save as Draft',async()=>{if(savingDraft)return;savingDraft=true;error.textContent='';const unlock=lockDraft();try{if(protection){await saveCurrentDraft();if(current===steps.length-1)review();}else{saveDraft.checked=true;unlock();element.requestSubmit(submit);}}catch(failure){error.textContent=failure.message;}finally{unlock();savingDraft=false;}});
      const preview=button('Preview CAPA Report',async()=>{if(savingDraft)return;savingDraft=true;error.textContent='';const unlock=lockDraft();try{if(!protection)throw new Error('Saved draft preview is unavailable.');await saveCurrentDraft();if(!protection.recordId)throw new Error('Save this draft before previewing.');await screen.openPdf(protection.recordId);}catch(failure){error.textContent=failure.message;}finally{unlock();savingDraft=false;}});
      submit.textContent='Submit CAPA';
      commands.append(previous,saveIncomplete,preview,next,submit);element.append(commands);
      function show(index){
        current=Math.max(0,Math.min(steps.length-1,index));draft.step=current;
        steps.forEach((step,i)=>{step.hidden=i!==current;});
        stepButtons.forEach((control,i)=>{control.setAttribute('aria-current',i===current?'step':'false');});
        previous.disabled=current===0;next.hidden=current===steps.length-1;submit.hidden=current!==steps.length-1;
        const eventTitle=element.querySelector('[data-capa-event-title]');if(eventTitle)eventTitle.textContent=`Event Title: ${draft.values.title||'Enter the CAPA Title in General Information'}`;
        if(current===steps.length-1)review();
        steps[current].querySelector('input,textarea,select')?.focus({preventScroll:true});
      }
      wizard={show,steps};show(current);
    }
    element.addEventListener('submit', async event => {
      event.preventDefault(); if (submit.disabled) return;
      const numberInput=element.querySelector('[name="capaNumber"]');if(numberInput)numberInput.required=true;
      const incomplete = isoRecord && Boolean(saveDraft?.checked);
      if (isoRecord && !incomplete && !element.checkValidity()) { const invalid=element.querySelector('input:invalid,select:invalid,textarea:invalid');const index=wizard.steps.findIndex(step=>step.contains(invalid));if(index>=0)wizard.show(index);invalid?.reportValidity();error.textContent = 'Complete the required ISO fields, or choose Save as draft.'; return; }
      if (!screen.isCurrent() || window.TicketContinuity.paused) { error.textContent = 'Sign in with the original account to save. Your draft is retained.'; return; }
      submit.disabled = true; error.textContent = '';
      const disabled=protection||onSaved?[...section.querySelectorAll('input,textarea,select,button')].map(input=>[input,input.disabled]):[];
      for(const[input]of disabled)input.disabled=true;
      draft.dirty = true;
      try {
        const { reportFields, ...values } = draft.values;
        const result = protection?await protection.commit(incomplete):await save({ ...values, ...(screen.config.officialReportFields && ['create','edit'].includes(key) ? { reportFields: reportFields || {} } : {}), version: draft.version }, draft.key);
        if (!screen.isCurrent()) return;
        screen.nativeDrafts.delete(key);
        protection?.stop();
        screen.nativeNotice = result?.data?.capaNo ? `${screen.config.version === 2 ? reference(result.data.capaNo) : result.data.capaNo} saved successfully.` : 'Saved successfully.';
        if(onSaved){await onSaved(result.data);return;}
        if (result?.data?.id) screen.detailId = result.data.id;
        await screen.reload();
      } catch (failure) {
        error.textContent = failure.message;
        const targetId=recordId||protection?.recordId;
        if (failure.status === 409 && failure.code !== 'CAPA_NUMBER_CONFLICT' && targetId && !section.querySelector('[data-rebase]')) {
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
      if(submit.disabled)return;
      if((draft.persistence?.unsaved||draft.dirty&&!draft.persistence)&&!window.confirm('Discard unsaved changes?'))return;
      screen.nativeDrafts.delete(key); section.remove();
      protection?.stop();
      if(onCancel){onCancel();return;}
      if(isoRecord&&recordId&&screen.detailId){screen.reload();return;}
      if (screen.view === 'capa-submit' && !screen.detailId) screen.reload();
    }));
    for(const area of element.querySelectorAll('textarea'))area.addEventListener('input',()=>{area.style.height='auto';area.style.height=`${Math.min(400,area.scrollHeight)}px`;});
    host.append(section);
    return section;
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
    issuingDepartment:record?.issuingDepartment,capaNo:record?.capaNo, capaType: record?.capaType || 'Corrective', dateIssued: record ? record.dateIssued : new Date().toISOString().slice(0,10), dueDate: record?.due_date || '', rootCause: record?.rootCause || '', reportFields: record?.reportFields || {}, version: record?.version,updatedAt:record?.updatedAt,
    ...(record?.nativeActions?.some(a=>a.proposal_state==='Proposed')?{proposedActions:(record.nativeActions||[]).filter(a=>a.proposal_state==='Proposed').map(a=>({id:a.id,clientKey:a.proposal_key,actionType:a.action_type,description:a.description,proposedPersonnel:a.proposed_personnel,dueDate:a.due_date}))}:{}) });
  async function submit(screen) {
    let recovered;
    if(screen.config.version===2&&!screen.nativeDrafts.has('create'))recovered=await window.CapaDraftProtection?.restoreCreate(screen);
    let suggestion;
    if(screen.config.version===2&&!recovered&&!screen.nativeDrafts.has('create'))suggestion=(await screen.api('/capa/next-number')).capaNo;
    if(!screen.isCurrent())return;
    screen.body.replaceChildren(); screen.body.dataset.state='ready'; screen.body.setAttribute('aria-busy','false');
    const initial=recordValues(recovered?.record),existingNumber=screen.nativeDrafts.get('create')?.values.capaNumber;
    if(suggestion!==undefined||existingNumber!==undefined)initial.capaNumber=suggestion??existingNumber;
    form(screen, screen.body, { key:'create', title:'Submit CAPA',recordId:recovered?.record.id, values:{...initial,restoredDraft:Boolean(recovered)}, fields:recordFields,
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
    const openWorkflow=(action,label)=> {
        const key=`workflow-${action}`; if(editing(key)) return;
        const reviewing=screen.config.version===2&&['approve','reject','close','editReview'].includes(action);
        const required=action==='reject'?['approverComments']:action==='close'||action==='editReview'&&record.status==='Closed'?['closureRemarks']:[];
        const reviewFields=[...(action==='reject'?[]:[['closureRemarks',`Closure Remarks${required.includes('closureRemarks')?' *':' (optional)'}`,'textarea']]),['approverComments',`Approver Comments${required.includes('approverComments')?' *':' (optional)'}`,'textarea']];
        form(screen,draftHost,{key,title:label,recordId:record.id,values:reviewing?{closureRemarks:record.reviewDetails?.closureRemarks||'',approverComments:record.reviewDetails?.approverComments||'',version:record.version}:{note:'',version:record.version},fields:reviewing?reviewFields:[['note',action==='close'?'Closure remarks':action==='approve'?'Administrator comments':'Workflow note','textarea']],...(reviewing?{requiredFields:required}:{}),
          save:body=>screen.api(`/capa/reports/${record.id}/workflow`,{method:'PATCH',body:{...body,action}})});
    };
    const recordCommands=new Set();
    for(const [action,label]of [['submit','Submit CAPA'],['submitReview','Submit for review'],['approve','Approve CAPA'],['reject','Return for changes'],['close','Close CAPA'],['reopen','Reopen CAPA'],['editReview','Edit closure and approver comments']]){if(record.permissions[action]){const control=button(label,()=>openWorkflow(action,label));control.dataset.workflowAction=action;commands.append(control);recordCommands.add(action);}}

    if (screen.config.version === 2 && screen.view === 'capa-submit') commands.append(button('Submit another CAPA', () => { screen.detailId = null; screen.reload(); }));
    card.append(commands,draftHost);
    if(screen.nativeDrafts.has('edit') && record.permissions.edit) openEdit();
    if(screen.nativeDrafts.has('assign') && record.permissions.assign) openAssign();
    const actionBox=node('section',undefined,'native-capa-actions'); actionBox.append(node('h3','CAPA actions'));
    const paintAction = action => {
      const item=node('section',undefined,'card native-capa-action');
      item.dataset.actionId=action.id;
      const overdue=action.status!=='Completed'&&action.proposal_state!=='Proposed'&&action.due_date<new Date().toISOString().slice(0,10);
      item.append(node('h4',`${action.action_type||record.capaType} Action ${action.action_number||record.nativeActions.indexOf(action)+1}`),node('p',action.description),node('p',`${screen.config.officialReportFields ? `${action.action_type || record.capaType} · ` : ''}${action.assigned_name} · Due ${action.due_date} · ${action.status} · ${action.progress}%`));
      if(overdue)item.append(node('span','Overdue','capa-overdue'));
      const expanded=node('details',undefined,'capa-action-details');expanded.append(node('summary','Progress, evidence and history'));
      expanded.append(node('p',`Actual completion date: ${action.actual_completion_date||'Not recorded'}`),node('p',`Progress remarks: ${action.completion_note||'Not recorded'}`));
      for(const event of record.history||[]){try{const after=JSON.parse(event.after_json),before=JSON.parse(event.before_json||'null');if((after.action?.id||after.id||before?.id)===action.id&&['update_action','assign_action','confirm_assignment','edit_assignment','propose_action','edit_proposed_action','withdraw_proposed_action'].includes(event.action))expanded.append(node('p',`${event.created_at} · ${event.actor_name} · ${event.action}: ${event.note||after.action?.completion_note||''}`));}catch{}}
      item.append(expanded);
      if(action.evidence_url) { const link=node('a','Supporting evidence'); link.href=action.evidence_url; link.target='_blank'; link.rel='noopener noreferrer'; expanded.append(link); }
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
        const key=`action-${action.id}`; if(screen.actionDialog?.open)return;
        if(screen.config.version!==2){
          if(editing(key))return;
          form(screen,draftHost,{key,title:`Update action: ${action.description}`,recordId:record.id,values:{status:action.status,progress:action.progress,note:action.completion_note,version:record.version},fields:[['status','Action status','select',['Pending','In Progress','Completed']],['progress','Progress (%)','number'],['note','Progress / completion remarks','textarea']],save:body=>screen.api(`/capa/reports/${record.id}/actions/${action.id}`,{method:'PATCH',body:{...body,progress:Number(body.progress)}})});return;
        }
        const dialog=node('dialog',undefined,'capa-action-dialog');dialog.setAttribute('aria-label','Update Action');screen.actionDialog=dialog;
        const info=node('dl',undefined,'capa-report');
        for(const[label,value]of [['CAPA Number',reference(record.capaNo)],['Action Number',action.action_number],['Action Type',action.action_type],['Assigned Action Description',action.description],['Responsible Personnel',action.assigned_name],['Target Completion Date',action.due_date]]){const entry=node('div');entry.append(node('dt',label),node('dd',value||'Not recorded'));info.append(entry);}dialog.append(node('h2','Update Action'),info);
        const editor=form(screen,dialog,{key,title:'Action progress',recordId:record.id,
          values:{status:action.status,progress:action.progress,note:action.completion_note,evidence:action.evidence_url||'',evidenceException:action.evidence_exception||'',actualCompletionDate:action.actual_completion_date||'',version:record.version},
          fields:[['status','Action Status','select',['Pending','In Progress','Completed']],['progress','Progress (%)','number'],['note','Action Taken / Progress Remarks','textarea'],['actualCompletionDate','Actual Completion Date','date'],...(screen.config.version===2?[['evidence','Supporting Evidence HTTPS URL'],...(record.permissions.assign?[['evidenceException','Administrator evidence exception','textarea']]:[])]:[])],
          requiredFields:['status','progress'],
          save:body=>screen.api(`/capa/reports/${record.id}/actions/${action.id}`,{method:'PATCH',body:{...body,progress:Number(body.progress)}}),
          onCancel:()=>dialog.close(),
          onSaved:async latest=>{
            const scroll=screen.reportDrawer?.scrollTop;
            Object.assign(record,latest);
            for(const other of screen.nativeDrafts.values())if(!other.dirty){other.version=latest.version;other.values.version=latest.version;}
            const next=paintAction(latest.nativeActions.find(item=>item.id===action.id));
            const wasOpen=expanded.open;next.querySelector('details').open=wasOpen;item.replaceWith(next);
            // Refresh audit/status and workflow permissions without replacing the
            // register, other cards or the scrolling report container.
            const status=(screen.reportDrawer||screen.body).querySelector('.capa-report-status');if(status)status.textContent=latest.status;
            history.replaceChildren(node('summary','Audit history'));appendHistory();
            for(const [name,label]of [['submitReview','Submit for review']]){if(latest.permissions[name]&&!recordCommands.has(name)){const control=button(label,()=>openWorkflow(name,label));control.dataset.workflowAction=name;commands.append(control);recordCommands.add(name);}else if(!latest.permissions[name]&&recordCommands.has(name)){commands.querySelector(`[data-workflow-action="${name}"]`)?.remove();recordCommands.delete(name);}}
            dialog.close();if(screen.reportDrawer)screen.reportDrawer.scrollTop=scroll;
            next.querySelector('button')?.focus({preventScroll:true});
          }});
        editor.querySelector('button[type="submit"]').textContent='Save Update';
        const cancel=editor.querySelector(':scope > button');cancel.textContent='Cancel';
        const state=editor.querySelector('[name="status"]'),progress=editor.querySelector('[name="progress"]'),completed=editor.querySelector('[name="actualCompletionDate"]');
        const sync=()=>{completed.required=state.value==='Completed';completed.disabled=state.value!=='Completed';if(state.value==='Completed'){if(!completed.value)completed.value=new Date().toISOString().slice(0,10);progress.value='100';}else{completed.value='';if(progress.value==='100')progress.value='0';}for(const input of [progress,completed])input.dispatchEvent(new Event('input',{bubbles:true}));};
        state.addEventListener('change',sync);completed.disabled=state.value!=='Completed';completed.required=state.value==='Completed';
        dialog.addEventListener('cancel',event=>{event.preventDefault();if(editor.querySelector('button[type="submit"]').disabled)return;cancel.click();});
        dialog.addEventListener('close',()=>{if(dialog.dataset.sessionPaused)return;dialog.remove();if(screen.actionDialog===dialog)screen.actionDialog=null;});
        document.body.append(dialog);dialog.showModal();
      };
      if(action.canUpdate) item.append(button(screen.config.version===2?'Update Action':'Update progress',openProgress));
      if(screen.nativeDrafts.has(`action-${action.id}`) && action.canUpdate)queueMicrotask(openProgress);
      return item;
    };
    if(record.reportFields?.preventiveRequired==='NO')actionBox.append(node('p','Preventive Action Required: NO'));
    const populatedActions=record.nativeActions.filter(action=>[action.description,action.assigned_name,action.proposed_personnel,action.due_date,action.proposed_due_date].some(value=>String(value??'').trim()));
    for(const action of populatedActions)actionBox.append(paintAction(action));
    if(!populatedActions.length) actionBox.append(node('p','No actions recorded.'));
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
    const appendHistory=()=>{for(const event of record.history) {
      const entry=node('details'); entry.append(node('summary',`${event.created_at} · ${event.actor_name} · ${event.action}`),node('p',event.note));
      entry.append(node('pre',`Before: ${visibleHistory(screen, event.before_json || 'None')}\nAfter: ${visibleHistory(screen, event.after_json)}`));history.append(entry);
    }};appendHistory();
    card.append(history);
    if (record.issuedReports?.length) {
      const issued = node('details', undefined, 'native-capa-history'); issued.append(node('summary', 'Retained approved / closed reports'));
      for (const report of record.issuedReports) {
        const link = node('a', `${report.template_document?.startsWith('PROPOSED')?'Snapshot · Proposed format pending document-control approval · ':''}Version ${report.record_version} · ${report.issue_event === 'close' ? 'Closed' : 'Approved'} · ${report.issued_at}`);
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
