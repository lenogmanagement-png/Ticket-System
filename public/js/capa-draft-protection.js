// CAPA content stays in page memory and authenticated server Draft records.
// sessionStorage contains only an owner-scoped, non-authorizing recovery pointer.
(() => {
  const engines=new Set(),prefix='lenog-capa-draft-pointer-v1:';
  let screen=null,lastInteraction=0,lastHeartbeat=0,heartbeatInFlight=null;
  const pointer=owner=>{try{const p=JSON.parse(sessionStorage.getItem(prefix+owner));return p&&['create','edit'].includes(p.kind)&&typeof p.creationKey==='string'&&/^[A-Za-z0-9_-]{16,100}$/.test(p.creationKey)&&(!p.recordId||Number.isSafeInteger(p.recordId))?p:null;}catch{return null;}};
  const remember=(owner,p)=>{try{sessionStorage.setItem(prefix+owner,JSON.stringify(p));}catch{/* Saved Draft remains available in the CAPA Register. */}};
  const forget=owner=>{try{sessionStorage.removeItem(prefix+owner);}catch{}};
  const permitted=owner=>window.TicketContinuity?.userId===owner&&!window.TicketContinuity.paused;
  const api=(target,path,options={})=>target.api(path,{...options,headers:{...options.headers,'X-LENOG-CAPA-Owner':String(target.userId)}});
  async function heartbeat(){
    if(!screen||!screen.isCurrent()||document.hidden||Date.now()-lastInteraction>90000||Date.now()-lastHeartbeat<20000)return;
    if(heartbeatInFlight)return heartbeatInFlight;
    const target=screen;lastHeartbeat=Date.now();
    heartbeatInFlight=(async()=>{
      if(!await window.refreshSessionRole?.()||!permitted(target.userId))return;
      const activity=()=>api(target,'/auth/activity',{method:'POST',body:{scope:'capa',userId:target.userId}});
      const result=await activity();
      if(!result)return;
      if(!window.TicketContinuity.validate(result.user))return;
      await window.TicketContinuity.renew(result.renewal,{leadMs:180000});
    })().catch(()=>{}).finally(()=>{heartbeatInFlight=null;});return heartbeatInFlight;
  }
  for(const type of ['input','change','pointerdown','keydown'])document.addEventListener(type,event=>{
    if(event.isTrusted&&screen?.isCurrent()&&event.target.closest?.('#information-view,.capa-report-drawer,.capa-action-dialog')){lastInteraction=Date.now();heartbeat();}
  },true);
  setInterval(()=>{heartbeat();for(const engine of engines)engine.tick();},5000);
  window.addEventListener('online',()=>{lastHeartbeat=0;heartbeat();for(const engine of engines)engine.retry();});
  window.addEventListener('ticketing-session-resumed',()=>{lastHeartbeat=0;for(const engine of engines)engine.retry();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)for(const engine of engines)engine.flush().catch(()=>{});else heartbeat();});
  const date=value=>value?`${new Date(String(value).replace(' ','T')+(String(value).includes('Z')?'':'Z')).toLocaleString('en-GB',{timeZone:'UTC'})} UTC`:'';
  const capture=draft=>{
    const body={};for(const key of ['capaNumber','title','description','department','capaType','dateIssued','dueDate','rootCause'])body[key]=draft.values[key]??'';
    body.reportFields=structuredClone(draft.values.reportFields||{});
    if(draft.values.proposedActions)body.proposedActions=structuredClone(draft.values.proposedActions);
    if(draft.values.removedActionIds)body.removedActionIds=[...draft.values.removedActionIds];
    if(draft.values.confirmPreventiveNo)body.confirmPreventiveNo=true;
    return body;
  };
  async function restoreCreate(target){
    const p=pointer(target.userId);if(!p||p.kind!=='create'||p.view!==target.view)return null;
    try{
      const result=await api(target,p.recordId?`/capa/reports/${p.recordId}`:`/capa/draft-recovery/${p.creationKey}`);
      if(!result.data.permissions.edit||result.data.status!=='Draft'){forget(target.userId);return null;}
      return {record:result.data,pointer:p};
    }catch(error){if(error.status===404){forget(target.userId);return null;}throw error;}
  }
  function attach(target,draft,element,status,{kind,recordId,restored=false}){
    if(draft.persistence){draft.persistence.mount(element,status,target);return draft.persistence;}
    let host=element,label=status,context=target,stopped=false,manual=false,inFlight=null,conflict=false,autoPaused=false,failedFingerprint=null,retryOnRecovery=false;
    const prior=pointer(target.userId);
    const state={recordId:recordId||null,creationKey:prior?.kind===kind&&(!recordId||prior.recordId===recordId)?prior.creationKey:crypto.randomUUID(),pendingCreation:null,pendingUpdate:null,lastSaved:recordId?draft.values.updatedAt||'':'',savedFingerprint:recordId?JSON.stringify(capture(draft)):null};
    let lastEdit=0,firstEdit=0;const boundHosts=new WeakSet();
    const persistPointer=()=>{
      const current=pointer(target.userId);
      if(!current||current.creationKey===state.creationKey||host.isConnected&&context.isCurrent())remember(target.userId,{kind,view:target.view,creationKey:state.creationKey,...(state.recordId?{recordId:state.recordId}:{})});
    };
    const savedText=()=>state.lastSaved?` Last saved ${date(state.lastSaved)}.`:'';
    const say=text=>{if(label&&label.textContent!==text)label.textContent=text;};
    const failed=error=>{
      autoPaused=true;failedFingerprint=JSON.stringify(capture(draft));
      retryOnRecovery=!error.status||[401,500,502,503,504].includes(error.status);
      if(error.code==='CAPA_IDENTITY_CHANGED'){window.TicketContinuity.expire();window.CapaViews?.lockIdentity(true);}
      if(error.status===409&&error.code!=='CAPA_NUMBER_CONFLICT'){conflict=true;say(`${error.message||'Draft changed elsewhere.'} Your work is retained on this page. Review the latest record before saving.`+savedText());}
      else if(error.code==='CAPA_NUMBER_CONFLICT'||error.status===400){state.pendingCreation=null;state.pendingUpdate=null;say(`Draft not saved: ${error.message} Your work is retained on this page. Correct the value and save again.`+savedText());}
      else say(`Draft not saved: ${window.TicketContinuity.paused||error.status===401?'Session expired — sign in again. ':''}${error.message||'The save request did not complete.'}${error.status?` (HTTP ${error.status})`:''} Work retained on this page. Automatic saving paused; use Save as Draft to retry.`+savedText());
    };
    function acknowledge(record,sent){
      autoPaused=false;failedFingerprint=null;retryOnRecovery=false;
      state.recordId=record.id;draft.values.capaNo=record.capaNo;draft.version=record.version;state.lastSaved=record.updated_at||record.updatedAt;
      const acknowledged=structuredClone(sent),returned=new Map(record.nativeActions.map(action=>[action.proposal_key,action]));
      for(const action of acknowledged.proposedActions||[]){const saved=returned.get(action.clientKey);if(saved)action.id=saved.id;}
      const live=draft.values.proposedActions||[];
      for(const action of live){const saved=returned.get(action.clientKey);if(saved)action.id=saved.id;}
      const removed=new Set(draft.values.removedActionIds||[]);for(const id of sent.removedActionIds||[])removed.delete(id);
      // A row can be removed locally while its first autosave is in flight.
      for(const action of acknowledged.proposedActions||[])if(action.id&&!live.some(item=>item.clientKey===action.clientKey))removed.add(action.id);
      if(draft.values.removedActionIds)draft.values.removedActionIds=[...removed];
      if(acknowledged.removedActionIds)acknowledged.removedActionIds=[];
      state.savedFingerprint=JSON.stringify(acknowledged);persistPointer();
      say(`Draft ${window.NativeCapa.reference(record.capaNo)} saved.${savedText()}${engine.unsaved?' New changes are waiting to save.':''}`);
    }
    const sameSavedInput=(record,sent)=>{
      if(record.status!=='Draft'||!record.permissions?.edit)return false;
      const trim=value=>String(value??'').trim();
      const derived=(sent.proposedActions||[]).filter(a=>!(a.actionType==='Preventive'&&sent.reportFields?.preventiveRequired==='NO')).map(a=>a.dueDate).filter(Boolean).sort().at(-1)||sent.dateIssued||'';
      const savedNumber=/^\d+$/.test(record.capaNo||'')?record.capaNo:(record.capaNo||'').match(/(\d+)$/)?.[1]||'';
      if(sent.capaNumber!==undefined && (!record.capaNo||/^\d+$/.test(record.capaNo)) && (savedNumber?savedNumber.replace(/^0+(?=\d)/,'').padStart(3,'0'):'') !== (sent.capaNumber?sent.capaNumber.replace(/^0+(?=\d)/,'').padStart(3,'0'):''))return false;
      for(const[key,field]of Object.entries({title:'title',description:'description',department:'department',capaType:'capaType',dateIssued:'dateIssued',dueDate:'due_date',rootCause:'rootCause'}))if(trim(record[field])!==trim(key==='dueDate'?(sent[key]||derived):sent[key]))return false;
      for(const[key,value]of Object.entries(record.reportFields||{}))if(trim(value)!==trim(sent.reportFields?.[key]))return false;
      for(const action of sent.proposedActions||[]){const saved=record.nativeActions.find(a=>a.proposal_key===action.clientKey);if(!saved||saved.proposal_state!=='Proposed'||saved.action_type!==action.actionType||trim(saved.description)!==trim(action.description)||trim(saved.proposed_personnel)!==trim(action.proposedPersonnel)||trim(saved.due_date)!==trim(action.dueDate))return false;}
      return !(sent.removedActionIds||[]).some(id=>record.nativeActions.some(a=>a.id===id));
    };
    async function reconcileUpdate(){
      const pending=state.pendingUpdate;if(!pending)return null;
      const latest=await api(context,`/capa/reports/${state.recordId}`);
      if(latest.data.version>pending.version&&sameSavedInput(latest.data,pending.body)){
        state.pendingUpdate=null;acknowledge(latest.data,pending.body);return latest;
      }
      if(latest.data.version!==pending.version)throw Object.assign(new Error('Draft changed elsewhere. Your local changes have been retained; review the latest record before saving.'),{status:409});
      return null;
    }
    async function sendUpdate(retryAuth=true){
      const pending=state.pendingUpdate;
      try{
        const result=await api(context,`/capa/reports/${state.recordId}`,{method:'PATCH',body:{...pending.body,version:pending.version}});
        state.pendingUpdate=null;acknowledge(result.data,pending.body);return result;
      }catch(error){
        // A lost response can follow a committed save. Read and compare the
        // exact intended values before acknowledging; never guess a version.
        if(!error.status||[401,409,500,502,503,504].includes(error.status)){
          try{const recovered=await reconcileUpdate();if(recovered)return recovered;if(error.status===401&&retryAuth)return await sendUpdate(false);}catch(recovery){if(recovery.status===409)throw recovery;}
        }
        throw error;
      }
    }
    async function saveDraft(){
      if(stopped)throw new Error('This draft editor is closed. Reopen the saved draft to continue.');
      if(conflict)throw Object.assign(new Error('Draft changed elsewhere. Review the latest record before saving; your local work is retained.'),{status:409});
      if(!permitted(target.userId))throw Object.assign(new Error('Sign in with the original account to save. Your work is retained.'),{status:401});
      if(!await window.refreshSessionRole?.()||!permitted(target.userId))throw new Error('Session or network unavailable.');
      if(!state.recordId){
        // The same immutable creation request/key is retained after an unknown
        // network outcome. A retry can never create a second CAPA record.
        if(state.pendingCreation){
          try{const recovered=await api(context,`/capa/draft-recovery/${state.creationKey}`);const sent=state.pendingCreation;state.pendingCreation=null;acknowledge(recovered.data,sent);}catch(error){if(error.status!==404)throw error;}
        }
        if(!state.recordId){
          state.pendingCreation ||= capture(draft);persistPointer();
          const result=await api(context,'/capa/reports',{method:'POST',body:{...state.pendingCreation,draft:true},headers:{'Idempotency-Key':state.creationKey}});
          const sent=state.pendingCreation;state.pendingCreation=null;acknowledge(result.data,sent);
        }
      }
      if(state.pendingUpdate){const recovered=await reconcileUpdate();if(!recovered)await sendUpdate();}
      const body=capture(draft);
      if(JSON.stringify(body)!==state.savedFingerprint){state.pendingUpdate={body:structuredClone(body),version:draft.version};return sendUpdate();}
      const latest=await api(context,`/capa/reports/${state.recordId}`);
      if(latest.data.version!==draft.version){
        if(!sameSavedInput(latest.data,body))throw Object.assign(new Error('Draft changed elsewhere. Your local work is retained; review the latest record before saving.'),{status:409});
        acknowledge(latest.data,body);
      }
      return latest;
    }
    const engine={
      get recordId(){return state.recordId;},get unsaved(){return !stopped&&(Boolean(state.pendingUpdate||state.pendingCreation)||JSON.stringify(capture(draft))!==state.savedFingerprint);},
      mount(nextHost,nextLabel,nextContext){host=nextHost;label=nextLabel;context=nextContext;say((restored?'Recovered saved Draft.':'Draft protection active.')+savedText());
        if(!boundHosts.has(host)){boundHosts.add(host);host.addEventListener('input',()=>engine.changed());host.addEventListener('change',()=>engine.changed());host.addEventListener('click',event=>{if(event.target.closest('button[type="button"]')&&!event.target.closest('.capa-step-navigation'))engine.changed();});}},
      changed(){if(stopped)return;if(autoPaused){if(JSON.stringify(capture(draft))===failedFingerprint)return;autoPaused=false;failedFingerprint=null;retryOnRecovery=false;}if(conflict){say('Draft changed elsewhere. Review the latest record before saving; your local work is retained.'+savedText());return;}if(!permitted(target.userId)){say('Authentication recovery pending. Your unsaved changes are retained on this page.'+savedText());return;}if(!engine.unsaved){say('All changes are saved as a Draft.'+savedText());return;}lastEdit=Date.now();firstEdit ||= lastEdit;say('Unsaved changes — automatic Draft save pending.'+savedText());},
      tick(){if(!stopped&&!manual&&!inFlight&&!conflict&&!autoPaused&&permitted(target.userId)&&engine.unsaved&&firstEdit&&(Date.now()-lastEdit>=2000||Date.now()-firstEdit>=10000))engine.flush().catch(()=>{});},
      retry(){if(autoPaused&&!retryOnRecovery)return;if(!conflict&&engine.unsaved){autoPaused=false;engine.flush().catch(()=>{});}},
      flush(force=false){if(stopped||manual||autoPaused||!force&&!firstEdit&&!state.recordId&&!state.pendingCreation)return Promise.resolve();if(inFlight)return inFlight;if(!engine.unsaved)return Promise.resolve();
        inFlight=saveDraft().then(result=>{firstEdit=engine.unsaved?Date.now():0;return result;}).catch(error=>{failed(error);throw error;}).finally(()=>{inFlight=null;});return inFlight;},
      acceptVersion(version){draft.version=version;state.pendingUpdate=null;conflict=false;autoPaused=false;failedFingerprint=null;},
      async commit(incomplete){
        manual=true;try{
          let result;
          try{if(inFlight)await inFlight;result=await saveDraft();}catch(error){failed(error);throw error;}
          if(!incomplete){
            try{return await api(context,`/capa/reports/${state.recordId}/workflow`,{method:'PATCH',body:{version:draft.version,action:'submit'}});}
            catch(error){say(`Draft ${window.NativeCapa.reference(draft.values.capaNo)} saved. Final submission blocked: ${error.message}`+savedText());throw error;}
          }
          return result;
        }finally{manual=false;}
      },
      stop(){stopped=true;engines.delete(engine);if(pointer(target.userId)?.creationKey===state.creationKey)forget(target.userId);},
    };
    draft.persistence=engine;engines.add(engine);engine.mount(host,label,context);
    if(recordId)persistPointer();
    return engine;
  }
  window.CapaDraftProtection={pointer,restoreCreate,attach,bind(target){screen=target;},unbind(){screen=null;for(const engine of engines)engine.flush().catch(()=>{});}};
})();
