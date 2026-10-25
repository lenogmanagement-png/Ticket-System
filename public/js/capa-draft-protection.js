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
  document.addEventListener('visibilitychange',()=>{if(document.hidden)for(const engine of engines)engine.flush().catch(()=>{});else heartbeat();});
  const date=value=>value?`${new Date(String(value).replace(' ','T')+(String(value).includes('Z')?'':'Z')).toLocaleString('en-GB',{timeZone:'UTC'})} UTC`:'';
  const capture=draft=>{
    const body={};for(const key of ['title','description','department','capaType','dateIssued','dueDate','rootCause'])body[key]=draft.values[key]??'';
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
    let host=element,label=status,context=target,stopped=false,manual=false,inFlight=null,conflict=false;
    const prior=pointer(target.userId);
    const state={recordId:recordId||null,creationKey:prior?.kind===kind&&(!recordId||prior.recordId===recordId)?prior.creationKey:crypto.randomUUID(),pendingCreation:null,lastSaved:recordId?draft.values.updatedAt||'':'',savedFingerprint:recordId?JSON.stringify(capture(draft)):null};
    let lastEdit=0,firstEdit=0;const boundHosts=new WeakSet();
    const persistPointer=()=>{
      const current=pointer(target.userId);
      if(!current||current.creationKey===state.creationKey||host.isConnected&&context.isCurrent())remember(target.userId,{kind,view:target.view,creationKey:state.creationKey,...(state.recordId?{recordId:state.recordId}:{})});
    };
    const savedText=()=>state.lastSaved?` Last saved ${date(state.lastSaved)}.`:'';
    const say=text=>{if(label&&label.textContent!==text)label.textContent=text;};
    const failed=error=>{
      if(error.code==='CAPA_IDENTITY_CHANGED'){window.TicketContinuity.expire();window.CapaViews?.lockIdentity(true);}
      if(error.status===409){conflict=true;say('Draft changed elsewhere. Review the latest record before saving; your work is retained on this page.'+savedText());}
      else say((window.TicketContinuity.paused||error.status===401?'Session expired — please sign in again. Work retained on this page.':'Draft not saved yet — connection or validation needs attention. Work retained on this page.')+savedText());
    };
    function acknowledge(record,sent){
      state.recordId=record.id;draft.values.capaNo=record.capaNo;const number=host.querySelector('[data-capa-number]');if(number)number.textContent=`CAPA Number: ${window.NativeCapa.reference(record.capaNo)}`;draft.version=record.version;state.lastSaved=record.updated_at||record.updatedAt;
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
    async function saveDraft(){
      if(stopped||conflict||!permitted(target.userId))throw Object.assign(new Error('Sign in with the original account to save. Your work is retained.'),{status:conflict?409:401});
      if(!await window.refreshSessionRole?.()||!permitted(target.userId))throw new Error('Session or network unavailable.');
      if(!state.recordId){
        // The same immutable creation request/key is retained after an unknown
        // network outcome. A retry can never create a second CAPA record.
        if(state.pendingCreation){
          try{const recovered=await api(context,`/capa/draft-recovery/${state.creationKey}`);acknowledge(recovered.data,state.pendingCreation);state.pendingCreation=null;}catch(error){if(error.status!==404)throw error;}
        }
        if(!state.recordId){
          state.pendingCreation ||= capture(draft);persistPointer();
          const result=await api(context,'/capa/reports',{method:'POST',body:{...state.pendingCreation,draft:true},headers:{'Idempotency-Key':state.creationKey}});
          acknowledge(result.data,state.pendingCreation);state.pendingCreation=null;
        }
      }
      const body=capture(draft);
      if(JSON.stringify(body)!==state.savedFingerprint){
        const result=await api(context,`/capa/reports/${state.recordId}`,{method:'PATCH',body:{...body,version:draft.version}});acknowledge(result.data,body);return result;
      }
      return api(context,`/capa/reports/${state.recordId}`);
    }
    const engine={
      get recordId(){return state.recordId;},get unsaved(){return !stopped&&JSON.stringify(capture(draft))!==state.savedFingerprint;},
      mount(nextHost,nextLabel,nextContext){host=nextHost;label=nextLabel;context=nextContext;say((restored?'Recovered saved Draft.':'Draft protection active.')+savedText());
        if(!boundHosts.has(host)){boundHosts.add(host);host.addEventListener('input',()=>engine.changed());host.addEventListener('change',()=>engine.changed());host.addEventListener('click',event=>{if(event.target.closest('button[type="button"]'))engine.changed();});}},
      changed(){if(stopped)return;if(!engine.unsaved){say('All changes are saved as a Draft.'+savedText());return;}lastEdit=Date.now();firstEdit ||= lastEdit;say('Unsaved changes — automatic Draft save pending.'+savedText());},
      tick(){if(!stopped&&!manual&&!inFlight&&!conflict&&permitted(target.userId)&&engine.unsaved&&firstEdit&&(Date.now()-lastEdit>=2000||Date.now()-firstEdit>=10000))engine.flush().catch(()=>{});},
      retry(){if(!conflict&&engine.unsaved)engine.flush().catch(()=>{});},
      flush(force=false){if(stopped||manual||!force&&!firstEdit&&!state.recordId&&!state.pendingCreation)return Promise.resolve();if(inFlight)return inFlight;if(!engine.unsaved)return Promise.resolve();
        inFlight=saveDraft().then(result=>{firstEdit=engine.unsaved?Date.now():0;return result;}).catch(error=>{failed(error);throw error;}).finally(()=>{inFlight=null;});return inFlight;},
      acceptVersion(version){draft.version=version;conflict=false;},
      async commit(incomplete){
        manual=true;try{if(inFlight)await inFlight;const result=await saveDraft();
          if(!incomplete)return await api(context,`/capa/reports/${state.recordId}/workflow`,{method:'PATCH',body:{version:draft.version,action:'submit'}});
          return result;
        }catch(error){failed(error);throw error;}finally{manual=false;}
      },
      stop(){stopped=true;engines.delete(engine);if(pointer(target.userId)?.creationKey===state.creationKey)forget(target.userId);},
    };
    draft.persistence=engine;engines.add(engine);engine.mount(host,label,context);
    if(recordId)persistPointer();
    return engine;
  }
  window.CapaDraftProtection={pointer,restoreCreate,attach,bind(target){screen=target;},unbind(){screen=null;for(const engine of engines)engine.flush().catch(()=>{});}};
})();
