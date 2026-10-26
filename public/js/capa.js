// LENOG CAPA presentation. Responses are never persisted in browser storage.
(() => {
  let mounted = null;
  // Retain navigation controls in this document only, never CAPA responses.
  const viewState = new Map();
  let ownerId = null;
  const supports = view => ['capa-register', 'capa-dashboard', 'capa-submit', 'capa-actions'].includes(view);
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const button = (label, action) => {
    const element = node('button', label, 'btn ghost');
    element.type = 'button';
    element.addEventListener('click', action);
    return element;
  };
  const labels = {
    id: 'CAPA record ID', capaNo: 'CAPA number', runningNumber: 'Running number', dateIssued: 'Date issued',
    capaType: 'CAPA type', issuedBy: 'Issued by', issuedTo: 'Issued to', nonconformityDescription: 'Nonconformity description',
    status: 'Status', dateClosed: 'Date closed', sourceOfProblem: 'Source of problem', reportDate: 'Report date',
    problemDescription: 'Problem description', impactDepartment: 'Impacted department', errorDetectedBy: 'Error detected by',
    clientPicNames: 'Client persons in charge', dateOfOccurrence: 'Date of occurrence', problemIdentifiedBy: 'Problem identified by',
    eventTitle: 'Event title', eventType: 'Event type', impactsForClient: 'Impacts for client', impactsForLenog: 'Impacts for LENOG',
    teamTenureCapacity: 'Team tenure and capacity', executiveSummary: 'Executive summary', controlFailures: 'Control failures',
    rootCause: 'Root cause', correctiveActions: 'Corrective actions', preventiveRequired: 'Preventive action required',
    preventiveActions: 'Preventive actions', closureRemarks: 'Closure remarks', closureBullets: 'Closure details',
    approvedByName: 'Recorded approver name', approvedByTitle: 'Recorded approver title', approvedDate: 'Recorded approval date',
    approverComments: 'Recorded approver comments', createdAt: 'Created at', updatedAt: 'Updated at',
  };
  const reference = (screen, report) => screen.config?.version === 2 ? window.NativeCapa.reference(report.capaNo) : report.capaNo;
  const actionLabels = { action: 'Action', byWhom: 'Responsible party', byDate: 'Target date', specific: 'Specific', measurable: 'Measurable',
    achievable: 'Achievable', relevant: 'Relevant', timeBound: 'Time bound' };
  function unmount() {
    window.CapaDraftProtection?.unbind();
    if (mounted) {
      const currentDetailId=mounted.detailId;
      for(const dialog of [mounted.pdfPreview,mounted.actionDialog,mounted.reportDrawer])if(dialog){delete dialog.dataset.sessionPaused;if(dialog.open)dialog.close();else dialog.dispatchEvent(new Event('close'));}
      mounted.retirementDialog?.close();
      mounted.classificationDialog?.close();
      viewState.set(mounted.view, {
        query: mounted.query.toString(), scenario: mounted.scenario, detailId: currentDetailId,
        fields: [...(mounted.filters?.querySelectorAll('input, select') || [])].map(input => [input.name, input.value]),
        scroll: [scrollX, scrollY],
        tables: [...mounted.body.querySelectorAll('.table-wrap')].map(table => [table.scrollLeft, table.scrollTop]),
        nativeDrafts: mounted.nativeDrafts,
        nativeDraftGroups: mounted.nativeDraftGroups,
      });
      mounted.controller?.abort(); mounted.body.replaceChildren(); mounted = null;
    }
  }
  function showSimulation(screen, info) {
    if (info?.mode !== 'simulation') {
      screen.simulation = false;
      screen.testControls.replaceChildren();
      screen.scenario = 'normal';
      return;
    }
    screen.simulation = true;
    if (screen.testControls.childElementCount) return;
    const banner = node('section', undefined, 'card capa-test-banner');
    banner.setAttribute('role', 'note');
    banner.append(node('h2', 'TEST DATA — Simulated OPS CAPA API'),
      node('p', 'Fictional development fixtures only. No real OPS endpoint, database, or user permissions are being tested.'));
    const label = node('label', 'Test scenario');
    const select = node('select'); select.id = 'capa-test-scenario';
    for (const scenario of info.scenarios || []) {
      const option = node('option', scenario.label); option.value = scenario.value; select.append(option);
    }
    select.value = screen.scenario || 'normal';
    select.addEventListener('change', () => {
      screen.scenario = select.value;
      screen.detailId = null;
      screen.query.set('page', '1');
      load(screen);
    });
    label.append(select); banner.append(label); screen.testControls.append(banner);
  }
  function state(screen, kind, title, message, retry = true) {
    if (screen.view === 'capa-dashboard') window.LENOGDashboard?.setState(screen.panel,
      kind === 'loading' ? 'Loading data' : kind === 'not-connected' ? 'Not connected' : kind === 'unauthorized' ? 'Sign in required' : 'Data unavailable');
    screen.body.replaceChildren();
    screen.body.dataset.state = kind;
    screen.body.setAttribute('aria-busy', String(kind === 'loading'));
    screen.filters?.classList.add('hidden');
    const box = node('section', undefined, 'card capa-state');
    box.setAttribute('role', kind === 'loading' ? 'status' : 'alert');
    box.append(node('h2', title), node('p', message, 'muted'));
    if (retry) box.append(button('Try again', () => load(screen, { force: Boolean(screen.native) })));
    screen.body.append(box);
  }
  function integrationPending(screen) {
    state(screen, 'not-connected', 'CAPA awaiting activation',
      'Standalone LENOG CAPA is awaiting approved Production commissioning.');
  }
  function failure(screen, error) {
    if(screen.reportDrawer){let alert=screen.reportDrawer.querySelector('.capa-form-alert');if(!alert){alert=node('p','','error capa-form-alert');alert.setAttribute('role','alert');screen.reportDrawer.prepend(alert);}alert.textContent=error.message;return;}
    if(screen.body.querySelector('[data-capa-draft]')){
      let notice=screen.body.querySelector('.capa-form-alert');if(!notice){notice=node('p','','error capa-form-alert');notice.setAttribute('role','alert');screen.body.prepend(notice);}
      notice.textContent=error.status===401?'Session expired — please sign in again. Your CAPA work is retained.':`${error.message} Your CAPA work is retained on this page.`;
      screen.body.setAttribute('aria-busy','false');return;
    }
    screen.integrationDisabled = error.code === 'CAPA_NOT_CONNECTED';
    if (screen.integrationDisabled) integrationPending(screen);
    else if (screen.native) state(screen, [401, 403].includes(error.status) ? 'unauthorized' : 'connection-error',
      [401, 403].includes(error.status) ? 'CAPA Access Unavailable' : 'Unable to Load CAPA', error.message);
    else if ([401, 403].includes(error.status)) state(screen, 'unauthorized', 'CAPA Access Unavailable',
      error.code === 'CAPA_FORBIDDEN' ? 'Your Management account is not authorized to view CAPA. Contact your administrator.'
        : 'Sign in with your authorized LENOG Management account to view CAPA.');
    else state(screen, 'connection-error', 'Unable to Load CAPA',
      error.status === 400 ? 'Check the filters and date range, then try again.' : 'CAPA is currently unavailable. Try again later.');
    if (error.status === 400 && !screen.detailId) screen.filters?.classList.remove('hidden');
    if (screen.simulation && error.status !== 401) {
      const heading = screen.body.querySelector('h2');
      if (heading) heading.textContent = `TEST DATA — ${heading.textContent}`;
      const explanation = screen.body.querySelector('p');
      if (explanation) explanation.textContent = 'This is a simulated test response. Choose Normal or Transient failure then recovery to continue testing. Your Management System login and roles are unchanged.';
    }
  }
  function filters(screen) {
    const box = node('div', undefined, 'card capa-filters hidden');
    const fields = [ ['q', 'Search', 'search'], ['status', 'Status', 'status'], ['capaType', 'CAPA type'],
      ['issuedBy', 'Issued by'], ['issuedTo', 'Issued to'], ['dateIssuedFrom', 'Issued from', 'date'], ['dateIssuedTo', 'Issued to date', 'date'] ];
    for (const [key, label, type] of fields) {
      const wrapper = node('label', label);
      let input;
      if (type === 'status') {
        input = node('select');
        for (const value of ['', 'Open', 'Closed']) {
          const option = node('option', value || 'All statuses'); option.value = value; input.append(option);
        }
      } else {
        input = node('input'); input.type = type || 'text'; input.maxLength = 200;
      }
      input.name = key;
      input.addEventListener('keydown', event => { if (event.key === 'Enter') apply(); });
      wrapper.append(input); box.append(wrapper);
    }
    function apply() {
      screen.query = new URLSearchParams({ page: '1', pageSize: '25' });
      box.querySelectorAll('input, select').forEach(input => { if (input.value.trim()) {
        const value = input.value.trim();
        screen.query.set(input.name, value);
      } });
      screen.detailId = null;
      load(screen);
    }
    box.append(button('Apply filters', apply), button('Clear filters', () => {
      box.querySelectorAll('input, select').forEach(input => { input.value = ''; }); apply();
    }));
    return box;
  }
  function register(screen, result) {
    screen.body.replaceChildren();
    screen.filters.classList.remove('hidden');
    screen.body.dataset.state = result.data.length ? 'ready' : 'empty';
    const card = node('section', undefined, 'card');
    card.append(node('h2', screen.view === 'capa-actions' ? 'CAPA Action Tracking' : 'CAPA Register'));
    if (!result.data.length) card.append(node('p', result.pagination.total ? 'No CAPA records on this page.' : 'No CAPA records match these filters.', 'muted'));
    else {
      const wrap = node('div', undefined, 'table-wrap');
      const table = node('table', undefined, 'data capa-table');
      const head = node('thead'); const row = node('tr');
    for (const title of ['CAPA number', 'Date issued', 'Type', 'Issued by', 'Issued to', ...(screen.native ? ['Responsible personnel'] : []), 'Status', screen.config?.version === 2 ? 'Action' : 'Report']) row.append(node('th', title));
      head.append(row); table.append(head);
      const body = node('tbody');
      for (const report of result.data) {
        const tr = node('tr'); tr.dataset.capaId = report.id;
        for (const key of ['capaNo', 'dateIssued', 'capaType', 'issuedBy', 'issuedTo', ...(screen.native ? ['responsiblePersonnel'] : []), 'status']) tr.append(node('td', key === 'responsiblePersonnel' ? report[key] || 'Unassigned' : key === 'capaNo' ? `${reference(screen, report)}${report.isTestData ? ' — TEST DATA' : ''}` : report[key]));
        const action = node('td'); action.append(button('View report', () => { screen.detailId = report.id; load(screen); }));
        if (screen.config?.version === 2 && screen.view === 'capa-register' && (report.permissions?.retire || report.permissions?.classifyTest)) {
          const commands = node('div',undefined,'capa-register-actions');
          commands.append(...action.childNodes);
          if(report.permissions.retire) commands.append(button('Delete',()=>window.NativeCapa.retire(screen,report)));
          else if(report.permissions.classifyTest) commands.append(button('Verify test data',()=>window.NativeCapa.classifyTest(screen,report)));
          action.append(commands);
        }
        tr.append(action); body.append(tr);
      }
      table.append(body); wrap.append(table); card.append(wrap);
    }
    const { page, totalPages, total } = result.pagination;
    const pages = node('div', undefined, 'pagination');
    const previous = button('Previous', () => { screen.query.set('page', page - 1); load(screen); }); previous.disabled = page <= 1;
    const next = button('Next', () => { screen.query.set('page', page + 1); load(screen); }); next.disabled = page >= totalPages;
    pages.append(previous, node('span', `${total} matching ${screen.simulation ? 'TEST DATA ' : ''}CAPA records${totalPages ? ` · Page ${page} of ${totalPages}` : ''}`), next);
    card.append(pages); screen.body.append(card);
  }
  function dashboard(screen, result) {
    screen.body.replaceChildren();
    window.LENOGDashboard?.setState(screen.panel, screen.simulation ? 'TEST DATA' : 'Live data');
    window.LENOGDashboard?.pdfAvailability(screen.panel, screen.native && screen.config?.version === 2,
      'PDF unavailable: dashboard summaries require native CAPA V2 records; simulated or legacy sources are not exported.');
    const empty = Object.values(result.counts).every(value => value === 0);
    screen.body.dataset.state = empty ? 'empty' : 'ready';
    const card = node('section', undefined, 'card');
    card.append(node('h2', 'CAPA Overview'));
    if (empty) card.append(node('p', screen.simulation ? 'No TEST DATA records are returned in the selected scenario.' : 'No CAPA records match your current access and filters.', 'muted'));
    const kpis = node('div', undefined, 'kpis capa-kpis');
    for (const [key, label] of (screen.native ? [['total', 'Total CAPA']] : [['total', 'Total CAPA'], ['open', 'Open'], ['closed', 'Closed']])) {
      const item = node('div', undefined, 'kpi');
      item.append(node('div', String(result.counts[key]), 'kpi-value'), node('div', label, 'kpi-label')); kpis.append(item);
    }
    if (screen.native) {
      for (const [status, total] of Object.entries(result.byStatus || {})) {
        const item = node('div', undefined, 'kpi'); item.append(node('div', String(total), 'kpi-value'), node('div', status, 'kpi-label')); kpis.append(item);
      }
      if (result.dataSets) card.append(node('p', `Real CAPA records: ${result.dataSets.real} · TEST DATA: ${result.dataSets.test}`));
      card.append(kpis, node('p', 'Live CAPA records from LENOG Management System, scoped to your access.', 'muted'));
      window.LENOGDashboard?.kpis(card);
      screen.body.append(card); return;
    }
    card.append(kpis, node('p', screen.simulation ? 'Counts come from isolated in-memory TEST DATA only. Live OPS remains disconnected.'
      : 'Counts reflect the CAPA records available to your account.', 'muted'),
      node('p', 'Approval progress, linked attachments, discussions, and audit history are not available through this connection.', 'muted'));
    window.LENOGDashboard?.kpis(card);
    screen.body.append(card);
  }
  function actions(value) {
    const box = node('div');
    if (value === null) return node('span', 'Not recorded');
    if (!Array.isArray(value)) return node('p', 'Action details are stored in a legacy format and cannot be displayed as a structured list.', 'muted');
    if (!value.length) return node('span', 'No actions recorded');
    for (const item of value) {
      const dl = node('dl', undefined, 'capa-action');
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        for (const [key, field] of Object.entries(item)) {
          dl.append(node('dt', actionLabels[key] || key), node('dd', typeof field === 'string' ? field : 'Legacy value'));
        }
      } else dl.append(node('dd', typeof item === 'string' ? item : 'Legacy action entry'));
      box.append(dl);
    }
    return box;
  }
  async function openPdf(screen, id, mode = 'preview') {
    if (!screen.isCurrent() || window.TicketContinuity.paused) throw new Error('Sign in to preview this report.');
    const response = await window.TicketContinuity.request(`/api/capa/reports/${encodeURIComponent(id)}/pdf?preview=1`, {credentials:'same-origin',cache:'no-store'});
    if (!response.ok) { const error=await response.json().catch(()=>({}));throw new Error(error.error||'Unable to generate PDF.'); }
    if(!response.headers.get('Content-Type')?.startsWith('application/pdf'))throw new Error('The server did not return a valid PDF.');
    const blob=await response.blob();
    if (!screen.isCurrent() || window.TicketContinuity.paused) return;
    const url=URL.createObjectURL(blob);
    const download=()=>{const link=node('a');link.href=url;link.download=response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1]||`CAPA-${id}_Report.pdf`;link.click();};
    if(mode==='download'){download();setTimeout(()=>URL.revokeObjectURL(url),1000);return;}
    screen.pdfPreview?.close();
    const proposed=response.headers.get('X-CAPA-Document-Status')==='proposed-pending-document-control';
    const reportLabel=proposed?'Proposed CAPA format - document-control approval pending':'Official saved CAPA report';
    const dialog=node('dialog',undefined,'capa-pdf-preview');dialog.setAttribute('aria-label',proposed?'Proposed CAPA PDF preview':'Official CAPA PDF preview');
    const toolbar=node('div',undefined,'ticket-actions capa-pdf-toolbar'),pages=node('div',undefined,'capa-pdf-pages');
    const status=node('p','Rendering official report…','muted');status.setAttribute('role','status');
    const counter=node('span','Page 1');counter.setAttribute('aria-live','polite');
    let task,pdf,current=1,zoom=1,busy=false,printFrame,observer,renderEpoch=0;const renderTasks=new Set();
    const print=async()=>{
      if(!pdf||busy)return;
      printButton.disabled=true;status.textContent=`Preparing all ${pdf.numPages} pages for printing…`;
      try{
        // Print the same PDF bytes as the preview/download. Render at 180 DPI,
        // without browser page headers or changes to the controlled PDF.
        printFrame?.remove();printFrame=node('iframe');printFrame.className='capa-print-frame';printFrame.title='Print official CAPA PDF';document.body.append(printFrame);
        const doc=printFrame.contentDocument;const style=doc.createElement('style');style.textContent='@page { size: A4; margin: 0; } body {margin:0} img {display:block;width:210mm;height:297mm;break-after:page} img:last-child {break-after:auto}';doc.head.append(style);
        for(let i=1;i<=pdf.numPages;i++){if(!dialog.open||window.TicketContinuity.paused)return;const page=await pdf.getPage(i),view=page.getViewport({scale:2.5}),canvas=node('canvas');canvas.width=Math.ceil(view.width);canvas.height=Math.ceil(view.height);await page.render({canvasContext:canvas.getContext('2d'),viewport:view}).promise;const img=doc.createElement('img');img.src=canvas.toDataURL();doc.body.append(img);await img.decode();}
        printFrame.contentWindow.focus();printFrame.contentWindow.print();status.textContent='Print prepared from the previewed PDF.';
      }catch(error){status.textContent=error.message;}finally{printButton.disabled=false;}
    };
    const printButton=button('Print PDF',print);
    const scrollToPage=number=>{const target=pages.children[number-1];if(target)pages.scrollTo({top:target.getBoundingClientRect().top-pages.getBoundingClientRect().top+pages.scrollTop-12,behavior:'smooth'});};
    const previous=button('Previous page',()=>scrollToPage(Math.max(1,current-1))),next=button('Next page',()=>scrollToPage(Math.min(pdf.numPages,current+1)));
    const less=button('Zoom out',()=>{zoom=Math.max(.5,zoom-.25);draw();}),more=button('Zoom in',()=>{zoom=Math.min(3,zoom+.25);draw();});
    toolbar.append(button('Close Preview',()=>dialog.close()),previous,counter,next,less,more,button('Download PDF',download),printButton);
    const controls=[previous,next,less,more,printButton];controls.forEach(control=>control.disabled=true);
    const updatePage=()=>{
      if(!pdf||busy)return;
      const midpoint=pages.getBoundingClientRect().top+pages.clientHeight/2;
      const index=[...pages.children].findIndex(canvas=>canvas.getBoundingClientRect().bottom>midpoint);
      current=index<0?pdf.numPages:index+1;
      counter.textContent=`Page ${current} of ${pdf.numPages}`;
      previous.disabled=current===1;next.disabled=current===pdf.numPages;
    };
    pages.addEventListener('scroll',updatePage,{passive:true});
    dialog.append(toolbar,status,pages);document.body.append(dialog);screen.pdfPreview=dialog;
    dialog.addEventListener('close',()=>{if(dialog.dataset.sessionPaused)return;observer?.disconnect();renderEpoch++;for(const renderTask of renderTasks)renderTask.cancel();task?.destroy().catch(()=>{});URL.revokeObjectURL(url);printFrame?.remove();dialog.remove();if(screen.pdfPreview===dialog)screen.pdfPreview=null;});
    dialog.showModal();
    async function draw(){
      if(busy||!pdf||!dialog.open)return;busy=true;controls.forEach(control=>control.disabled=true);
      observer?.disconnect();const epoch=++renderEpoch;for(const job of renderTasks)job.cancel();
      try{
        const anchor=pages.children[current-1],offset=anchor?(pages.getBoundingClientRect().top-anchor.getBoundingClientRect().top)/Math.max(1,anchor.clientHeight):0;
        const left=pages.scrollLeft,width=Math.max(200,pages.clientWidth-24),ratio=Math.max(1.5,Math.min(devicePixelRatio||2,2));
        const base=(await pdf.getPage(1)).getViewport({scale:1}),scale=width/base.width*zoom;
        if(epoch!==renderEpoch||!dialog.open)return;
        const shells=[],queue=new Set();let active=0;
        const pump=()=>{
          if(epoch!==renderEpoch||!dialog.open)return;
          while(active<2&&queue.size){
            const shell=queue.values().next().value;queue.delete(shell);
            if(!shell.near||shell.rendering||shell.querySelector('canvas'))continue;
            shell.rendering=true;active++;
            (async()=>{
              const p=await pdf.getPage(Number(shell.dataset.page));if(epoch!==renderEpoch||!shell.near||!dialog.open)return;const view=p.getViewport({scale:scale*ratio}),canvas=node('canvas');canvas.width=Math.ceil(view.width);canvas.height=Math.ceil(view.height);canvas.style.width=`${view.width/ratio}px`;canvas.setAttribute('role','img');canvas.setAttribute('aria-label',`Report page ${shell.dataset.page} of ${pdf.numPages}`);
              const job=p.render({canvasContext:canvas.getContext('2d'),viewport:view});renderTasks.add(job);
              try{await job.promise;if(epoch===renderEpoch&&shell.near&&shell.isConnected)shell.replaceChildren(canvas);}finally{renderTasks.delete(job);}
            })().catch(error=>{if(epoch===renderEpoch&&error.name!=='RenderingCancelledException')status.textContent=`Page ${shell.dataset.page}: ${error.message}`;}).finally(()=>{shell.rendering=false;active--;pump();});
          }
        };
        for(let i=1;i<=pdf.numPages;i++){
          const shell=node('div',undefined,'capa-pdf-page');shell.dataset.page=i;shell.style.width=`${base.width*scale}px`;shell.style.height=`${base.height*scale}px`;shell.setAttribute('aria-label',`Page ${i} of ${pdf.numPages}`);shells.push(shell);
        }
        pages.replaceChildren(...shells);pages.scrollLeft=left;
        const target=shells[current-1];pages.scrollTop=target.offsetTop-pages.offsetTop+offset*target.clientHeight;
        observer=new IntersectionObserver(entries=>{
          for(const entry of entries){const shell=entry.target;shell.near=entry.isIntersecting;if(shell.near)queue.add(shell);else{queue.delete(shell);shell.replaceChildren();}}
          pump();
        },{root:pages,rootMargin:'1000px 0px'});
        shells.forEach(shell=>observer.observe(shell));
        status.textContent=`${reportLabel} · ${pdf.numPages} pages · Zoom ${Math.round(zoom*100)}%`;
      }catch(error){if(dialog.open)status.textContent=error.message;}finally{busy=false;controls.forEach(control=>control.disabled=false);updatePage();}
    }
    try{
      const pdfjs=await import('/vendor/pdfjs/pdf.mjs');if(!dialog.open)return;pdfjs.GlobalWorkerOptions.workerSrc='/vendor/pdfjs/pdf.worker.mjs';
      task=pdfjs.getDocument({data:new Uint8Array(await blob.arrayBuffer()),disableFontFace:true,isEvalSupported:false});pdf=await task.promise;await draw();if(mode==='print'&&dialog.open)await print();
    }catch(error){if(dialog.open)status.textContent='Unable to render the PDF preview. Download the PDF or retry.';}
  }
  function detail(screen, result) {
    screen.pdfPreview?.close();
    const useDrawer=screen.native&&screen.config.version===2&&['capa-register','capa-actions'].includes(screen.view);
    let host=screen.body;
    if(useDrawer){
      let dialog=screen.reportDrawer;
      if(!dialog){
        dialog=node('dialog',undefined,'capa-report-drawer');dialog.setAttribute('aria-label','CAPA Report');screen.reportDrawer=dialog;
        dialog.addEventListener('cancel',event=>{if(window.NativeCapa.dirty(screen)&&!window.confirm('Close this report? Unsaved work is retained in this session.'))event.preventDefault();});
        dialog.addEventListener('close',()=>{if(dialog.dataset.sessionPaused)return;dialog.remove();if(screen.reportDrawer===dialog)screen.reportDrawer=null;screen.detailId=null;screen.snapshot=screen.registerSnapshot;screen.filters?.classList.remove('hidden');});
        document.body.append(dialog);dialog.showModal();
      }
      host=dialog;screen.drawerScroll=dialog.scrollTop;host.replaceChildren();
    }else screen.body.replaceChildren();
    screen.body.dataset.state = 'ready';
    if (result.data?.retired === 1) host.append(node('p','Retired TEST DATA CAPA — retained for reference. This record is read-only.','muted'));
    const card = node('section', undefined, 'card');
    const navigation = node('div', undefined, 'capa-detail-navigation');
    navigation.append(button('Back to CAPA Register', () => {
      if(screen.reportDrawer){screen.reportDrawer.close();return;}
      if (screen.view === 'capa-submit' && screen.navigate) screen.navigate('capa-register');
      else { screen.detailId = null; load(screen); }
    }));
    if(useDrawer)navigation.append(button('Refresh report',()=>screen.reload()));
    if (screen.native && screen.config.version === 2) {
      const notice=node('p','','error');notice.setAttribute('role','alert');card.append(notice);
      for(const [label,mode]of [['PDF Preview','preview'],['Download PDF','download'],['Print PDF','print']])navigation.append(button(label,async()=>{try{notice.textContent='';await openPdf(screen,result.data.id,mode);}catch(error){notice.textContent=error.message;}}));
    }
    card.append(navigation, node('h2', `${reference(screen, result.data)}${result.data.isTestData ? ' — TEST DATA' : ''}`, 'capa-detail-reference'));
    const dl = node('dl', undefined, 'capa-report');
    if(screen.native&&screen.config.version===2){
      const r=result.data,f=r.reportFields||{};
      card.append(node('h3',r.title),node('p',r.status,'capa-report-status'));
      const groups=[['General Information',[['CAPA Number',reference(screen,r)],['Date Issued',r.dateIssued],['Source of Problem',f.sourceOfProblem],['Impacted Department',r.department],['CAPA Type',r.capaType],['Issued By',r.issuedBy],['Issuing Department',r.issuingDepartment||'Not recorded on the issuer’s account; report header left blank.']]],['Problem Description',[['Description',r.description],['Error Detected By',f.errorDetectedBy],['Personnel Involved',f.namesInvolved],['Date of Occurrence',f.occurrenceDate],['Date of Problem Identified By',f.identificationDate],['Event Title',r.title],['Event Type',f.eventType],['Impact',f.impact]]],['Executive Summary',[['Executive Summary',f.executiveSummary]]],['Issue Summary and Root Causes',[['Issue Summary',f.issueSummary],['Root Causes',r.rootCause]]]];
      for(const [heading,values]of groups){const group=node('section',undefined,'capa-report-section');group.append(node('h3',heading));const list=node('dl',undefined,'capa-report');for(const[label,value]of values){const entry=node('div');entry.append(node('dt',label),node('dd',value||'Not recorded'));list.append(entry);}group.append(list);card.append(group);}
    }else{
    if (screen.native) card.append(node('h3', result.data.title), node('p', `Due ${result.data.due_date} · Version ${result.data.version}`));
    for (const [key, label] of Object.entries(labels)) {
      if (screen.native && !['id','capaNo','dateIssued','capaType','issuedBy','issuedTo','nonconformityDescription','status','rootCause','createdAt','updatedAt'].includes(key)) continue;
      const value = key === 'capaNo' ? reference(screen, result.data) : result.data[key];
      const wrapper = node('div'); const dd = node('dd');
      if (['correctiveActions', 'preventiveActions'].includes(key)) dd.append(actions(value));
      else dd.textContent = value === null ? 'Not recorded' : typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
      wrapper.append(node('dt', key === 'id' ? screen.simulation ? 'TEST DATA record ID' : screen.native ? 'CAPA record ID' : label : label), dd); dl.append(wrapper);
    }
    card.append(dl);
    }
    if (screen.native) window.NativeCapa.controls(screen, result.data, card);
    else card.append(node('p', 'Approval fields are recorded report information and do not establish authenticated approval or workflow progress. Linked attachments, discussions, and audit history are unavailable.', 'muted'));
    host.append(card);
    if(useDrawer)host.scrollTop=screen.drawerScroll||0;
  }
  async function load(screen, { background = false, force = false } = {}) {
    if (mounted !== screen || !screen.isCurrent()) return;
    const draftScope = screen.detailId ? String(screen.detailId) : screen.view === 'capa-submit' ? 'create' : 'list';
    const scopeChanged = screen.draftScope !== draftScope;
    screen.draftScope = draftScope;
    if (!screen.nativeDraftGroups.has(draftScope)) screen.nativeDraftGroups.set(draftScope, new Map());
    screen.nativeDrafts = screen.nativeDraftGroups.get(draftScope);
    if (screen.native && !scopeChanged && !force && window.NativeCapa.dirty(screen)) return;
    if(background&&(screen.reportDrawer?.open||screen.actionDialog?.open||screen.pdfPreview?.open))return;
    screen.controller?.abort();
    const controller = new AbortController(); screen.controller = controller;
    if (!background&&!(screen.native&&screen.config?.version===2&&screen.detailId&&screen.body.querySelector('.capa-table'))&&!screen.body.querySelector('[data-capa-draft]')) state(screen, 'loading', screen.simulation ? 'Loading TEST DATA…' : 'Loading CAPA…', 'Retrieving CAPA information.', false);
    try {
      if (!screen.config) {
        screen.config = await screen.api('/capa/config', { signal: controller.signal });
        if (mounted !== screen || screen.controller !== controller || !screen.isCurrent()) return;
        screen.native = screen.config.mode === 'native';
        if (screen.native) {
          screen.people = (await screen.api('/capa/options', { signal: controller.signal })).users;
          if (screen.config.version === 2 && screen.filters) {
            const label = node('label', 'Records'); const select = node('select'); select.name = 'dataSet';
            for (const [value, title] of [['','All records'],['real','Real records'],['test','TEST DATA']]) { const option = node('option',title); option.value = value; select.append(option); }
            select.value = screen.savedFields.get('dataSet') ?? screen.query.get('dataSet') ?? '';
            label.append(select); screen.filters.append(label);
          }
          const status = screen.filters?.querySelector('[name="status"]');
          if (status) {
            const previous = screen.savedFields.get('status') ?? status.value; status.replaceChildren();
            for (const value of ['', ...screen.config.statuses]) { const option = node('option', value || 'All statuses'); option.value = value; status.append(option); }
            status.value = previous;
          }
        }
      }
      if (mounted !== screen || screen.controller !== controller || !screen.isCurrent()) return;
      if (screen.view === 'capa-submit' && !screen.detailId) {
        if (screen.native) await window.NativeCapa.submit(screen);
        else state(screen, 'not-connected', 'CAPA submission unavailable', 'CAPA submission will be available after approved native activation.', false);
        return;
      }
      const path = screen.view === 'capa-dashboard' ? '/capa/dashboard'
        : screen.detailId ? `/capa/reports/${screen.detailId}` : `/capa/reports?${screen.query}`;
      const result = await screen.api(path, { signal: controller.signal,
        headers: screen.simulation ? { 'X-LENOG-CAPA-Test-Scenario': screen.scenario } : {} });
      if (mounted !== screen || screen.controller !== controller || !screen.isCurrent()) return;
      // Typing can start while a poll is in flight. Preserve that editor too.
      if (screen.native && !force && !scopeChanged && window.NativeCapa.dirty(screen)) return;
      if (window.TicketContinuity.paused) { suspend(); return; }
      screen.liveNotice.textContent = '';
      showSimulation(screen, result.integration);
      screen.integrationDisabled = false;
      if(screen.native&&screen.config.version===2&&screen.detailId&&['capa-register','capa-actions'].includes(screen.view)&&!screen.body.querySelector('.capa-table')){
        const list=await screen.api(`/capa/reports?${screen.query}`,{signal:controller.signal});
        if(mounted!==screen||screen.controller!==controller||!screen.isCurrent())return;
        register(screen,list);screen.registerSnapshot=JSON.stringify([list.data,list.counts,list.byStatus,list.pagination,list.integration]);
      }
      // Retrieval timestamps change on every poll; only redraw changed content.
      const snapshot = JSON.stringify([result.data, result.counts, result.byStatus, result.pagination, result.integration]);
      if (!background || screen.snapshot !== snapshot || !['ready', 'empty'].includes(screen.body.dataset.state)) {
        window.TicketContinuity.stable(() => {
          if (screen.view === 'capa-dashboard') dashboard(screen, result);
          else if (screen.detailId) detail(screen, result);
          else {register(screen, result);screen.registerSnapshot=snapshot;}
          if (screen.nativeNotice) { screen.body.prepend(node('p', screen.nativeNotice, 'success')); screen.nativeNotice = null; }
        });
        screen.snapshot = snapshot;
      }
      screen.body.setAttribute('aria-busy', 'false');
      if (screen.restoreScroll) {
        screen.body.querySelectorAll('.table-wrap').forEach((table, index) => {
          const [left, top] = screen.restoreTables?.[index] || [0, 0];
          table.scrollLeft = left; table.scrollTop = top;
        });
        window.scrollTo(...screen.restoreScroll); screen.restoreScroll = null; screen.restoreTables = null;
      }
    } catch (error) {
      if (mounted !== screen || screen.controller !== controller || error.name === 'AbortError' || !screen.isCurrent()) return;
      if (background && ![401, 403].includes(error.status) && ['ready', 'empty'].includes(screen.body.dataset.state)) {
        screen.liveNotice.textContent = 'Updates temporarily unavailable. Showing last loaded CAPA data; retrying automatically.';
        return false;
      }
      showSimulation(screen, error.integration);
      failure(screen, error);
    } finally { if (screen.controller === controller) screen.controller = null; }
  }
  function mount(panel, { view, api, isCurrent, userId, navigate }) {
    unmount(); panel.replaceChildren();
    if(!window.TicketContinuity.paused){panel.hidden=false;panel.inert=false;}
    if (ownerId !== userId) { viewState.clear(); ownerId = userId; }
    const saved = viewState.get(view),recovery=window.CapaDraftProtection?.pointer(userId);
    const screen = { view, api, isCurrent, navigate,userId,panel, body: node('div'), testControls: node('div'),
      scenario: saved?.scenario || 'normal', query: new URLSearchParams(saved?.query || { page: '1', pageSize: '25' }),
      detailId: saved?.detailId||(recovery?.kind==='edit'&&recovery.view===view?recovery.recordId:undefined),autoRestoreEdit:!saved&&recovery?.kind==='edit'&&recovery.view===view, restoreScroll: saved?.scroll, restoreTables: saved?.tables,
      savedFields: new Map(saved?.fields || []) };
    screen.nativeDrafts = saved?.nativeDrafts || new Map();
    screen.nativeDraftGroups = saved?.nativeDraftGroups || new Map();
    screen.reload = () => load(screen, { force: true });
    screen.openPdf=(id,mode)=>openPdf(screen,id,mode);
    // A saved scenario must also be sent on the first request after navigation.
    screen.simulation = screen.scenario !== 'normal';
    mounted = screen;
    window.CapaDraftProtection?.bind(screen);
    const heading = node('section', undefined, 'card list-header');
    heading.append(node('h1', ({'capa-dashboard':'CAPA Dashboard','capa-register':'CAPA Register','capa-submit':'Submit CAPA','capa-actions':'Action Tracking'})[view]), button('Refresh CAPA', () => load(screen)));
    screen.liveNotice = node('p', '', 'muted capa-live-notice');
    screen.liveNotice.setAttribute('role', 'status');
    panel.append(heading, screen.liveNotice, screen.testControls);
    if (view === 'capa-dashboard') window.LENOGDashboard?.header(panel, 'capa');
    if (view === 'capa-register' || view === 'capa-actions') {
      screen.filters = filters(screen);
      // V2-only controls are created after configuration loads. Restore only
      // controls present now; native status options and dataSet are restored above.
      for (const input of screen.filters.querySelectorAll('input, select')) {
        if (screen.savedFields.has(input.name)) input.value = screen.savedFields.get(input.name);
      }
      panel.append(screen.filters);
    }
    panel.append(screen.body);
    load(screen);
  }
  function suspend() {
    if (!mounted) return;
    for(const dialog of [mounted.pdfPreview,mounted.actionDialog,mounted.reportDrawer])if(dialog?.open){dialog.dataset.sessionPaused='true';dialog.close();}
    mounted.controller?.abort(); mounted.controller = null;
    mounted.restoreScroll ||= [scrollX, scrollY];
    mounted.restoreTables ||= [...mounted.body.querySelectorAll('.table-wrap')].map(table => [table.scrollLeft, table.scrollTop]);
    if (mounted.native && (mounted.reportDrawer||mounted.body.querySelector('[data-capa-draft]')||window.NativeCapa.dirty(mounted))) { mounted.body.setAttribute('aria-busy', 'false'); return; }
    if (mounted.integrationDisabled) { integrationPending(mounted); return; }
    state(mounted, 'unauthorized', mounted.native ? 'CAPA Access Unavailable' : 'CAPA Access Unavailable', 'Your session could not be verified. Sign in with your authorized account to continue.');
  }
  function refresh() { if (mounted && !mounted.controller && !window.TicketContinuity.paused) return load(mounted, { background: true }); }
  const dirtyGroups = groups => [...(groups?.values() || [])].some(drafts => [...drafts.values()].some(draft => draft.dirty&&(!draft.persistence||draft.persistence.unsaved)));
  const hasDrafts = () => (mounted && dirtyGroups(mounted.nativeDraftGroups))
    || [...viewState.values()].some(saved => dirtyGroups(saved.nativeDraftGroups));
  const lockIdentity=locked=>{if(mounted){mounted.panel.hidden=locked;mounted.panel.inert=locked;for(const dialog of [mounted.reportDrawer,mounted.actionDialog,mounted.pdfPreview])if(dialog){dialog.hidden=locked;dialog.inert=locked;if(locked&&dialog.open){dialog.dataset.sessionPaused='true';dialog.close();}else if(!locked&&!window.TicketContinuity.paused&&dialog.dataset.sessionPaused){delete dialog.dataset.sessionPaused;dialog.showModal();}}}};
  window.CapaViews = { supports, mount, unmount, suspend, refresh, hasDrafts,lockIdentity };
})();
