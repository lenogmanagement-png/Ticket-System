// Report-only UI: independent controls and a single validated server snapshot.
(() => {
  const node=id=>document.getElementById(id),dialog=node('ticket-report-preview'),content=node('report-content');
  const status=node('report-status'),error=node('report-error'),download=node('report-download');
  const colors=['#17b89e','#1383a7','#d4ad08','#8b5cf6','#df4e86','#008563','#b45309','#2454d8'];
  const titles={volume:'Tickets Created vs Completed',resolution:'Average Resolution Time (days)',overdue:'Overdue Ticket Trend',backlog:'Ticket Backlog',sla:'SLA Compliance Rate (%)'};
  const names={created:'Created',completed:'Completed',resolution:'Resolution (days)',overdue:'Overdue',backlog:'Outstanding',sla:'SLA compliance (%)'};
  const format=n=>n===null||n===undefined?'Unavailable':Number(n).toLocaleString('en-GB',{maximumFractionDigits:2});
  const escText=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let report=null,owner=null,opener=null,sequence=0,registerPage=1,selected='volume',registerFilter='all',registerQuery='',busy=false,position={x:0,y:0};
  const tip=node('report-tooltip');
  const hideTip=()=>tip.classList.add('hidden');
  function tooltips(root) {
    root.querySelectorAll('[data-report-tip]').forEach(el=>{
      const show=()=>{tip.textContent=el.dataset.reportTip;tip.classList.remove('hidden');const rect=el.getBoundingClientRect();tip.style.left=`${Math.max(8,Math.min(rect.left,innerWidth-tip.offsetWidth-8))}px`;tip.style.top=`${Math.max(8,rect.top-tip.offsetHeight-8)}px`;};
      el.addEventListener('mouseenter',show);el.addEventListener('mouseleave',hideTip);el.addEventListener('focus',show);el.addEventListener('blur',hideTip);el.addEventListener('keydown',e=>{if(e.key==='Escape'){hideTip();e.preventDefault();e.stopPropagation();}});
    });
  }
  const kpi=(label,v,hint='')=>`<div class="kpi"><div class="kpi-label">${escText(label)}</div><div class="kpi-value">${escText(v)}</div>${hint?`<div class="kpi-hint">${escText(hint)}</div>`:''}</div>`;
  function legend(rows,total,rowColors) {
    return `<ul class="report-legend">${rows.map(([label,n],i)=>`<li><button type="button" class="report-legend-button" data-series="${i}" aria-pressed="false" data-report-tip="${escText(`${label}: ${format(n)} (${total?(n/total*100).toFixed(1):'0'}%)`)}"><i style="--report-color:${rowColors[i]}"></i><span>${escText(label)}</span><strong>${format(n)}</strong></button></li>`).join('')}</ul>`;
  }
  function distribution(key,title,donut=false) {
    const rows=report.distributions[key],total=rows.reduce((n,r)=>n+r[1],0);
    const rowColors=rows.map(([label],i)=>key==='priority'?({High:'#dc4545',Medium:'#d69a16',Low:'#17b89e'}[label]||'#0f766e'):donut?colors[i%colors.length]:'#0f766e');
    let svg='';
    if(donut){
      let angle=-Math.PI/2;const point=(r,a)=>`${110+r*Math.cos(a)},${110+r*Math.sin(a)}`;
      svg='<svg viewBox="0 0 220 220" class="report-donut" role="group" aria-label="'+title+'"><circle cx="110" cy="110" r="78" fill="none" stroke="var(--border)" stroke-width="30"/>';
      rows.forEach(([label,n],i)=>{
        if(!n||!total)return;const sweep=n/total*2*Math.PI,end=angle+sweep,tipText=`${label}: ${format(n)} (${(n/total*100).toFixed(1)}%)`;
        svg+=`<g tabindex="0" role="img" aria-label="${escText(tipText)}" data-report-tip="${escText(tipText)}" data-report-series="${i}">${n===total?`<circle cx="110" cy="110" r="78" fill="none" stroke="${rowColors[i]}" stroke-width="30"/>`:`<path d="M${point(93,angle)} A93,93 0 ${sweep>Math.PI?1:0},1 ${point(93,end)} L${point(63,end)} A63,63 0 ${sweep>Math.PI?1:0},0 ${point(63,angle)} Z" fill="${rowColors[i]}"/>`}<title>${escText(tipText)}</title></g>`;angle=end;
      });
      svg+=`<text x="110" y="110" text-anchor="middle" class="status-total">${format(total)}</text><text x="110" y="134" text-anchor="middle" class="axis">Tickets</text></svg>`;
    } else {
      const max=rows.reduce((n,r)=>Math.max(n,r[1]),1);
      svg=`<div class="report-bars">${rows.map(([label,n],i)=>`<div class="report-bar-row" tabindex="0" role="img" data-report-series="${i}" aria-label="${escText(`${label}: ${n}`)}" data-report-tip="${escText(`${label}: ${n}`)}"><span>${escText(label)}</span><div><i style="width:${n/max*100}%"></i></div><strong>${format(n)}</strong></div>`).join('')}</div>`;
    }
    return `<section class="card report-distribution" aria-label="${title}"><h2>${title}</h2>${!total?'<p class="muted">No tickets in this permitted scope.</p>':''}<div class="${donut?'report-donut-layout':''}">${svg}${legend(rows,total,rowColors)}</div></section>`;
  }
  function wireLegends(root) {
    root.querySelectorAll('.report-legend-button').forEach(button=>button.addEventListener('click',()=>{
      const card=button.closest('.card'),active=button.getAttribute('aria-pressed')==='true',series=button.dataset.series;
      card.querySelectorAll('.report-legend-button').forEach(b=>b.setAttribute('aria-pressed',String(!active&&b===button)));
      card.querySelectorAll('[data-report-series]').forEach(part=>part.classList.toggle('report-series-muted',!active&&part.dataset.reportSeries!==series));
    }));
  }
  function lineChart(points,keys,regression,label) {
    const W=720,H=215,L=46,R=20,T=16,B=38;
    const vals=points.flatMap(p=>keys.map(k=>p[k])).filter(Number.isFinite);
    if(regression)vals.push(...[regression.from,regression.to].map(i=>regression.intercept+regression.slope*i));
    const max=Math.max(1,...vals),min=Math.min(0,...vals),X=i=>L+(W-L-R)*(points.length<=1?.5:i/(points.length-1)),Y=n=>T+(H-T-B)*(1-(n-min)/(max-min));
    let svg=`<svg viewBox="0 0 ${W} ${H}" role="group" aria-label="${escText(label)}"><title>${escText(label)}</title>`;
    for(let i=0;i<=4;i++){const n=min+(max-min)*i/4;svg+=`<line class="grid" x1="${L}" x2="${W-R}" y1="${Y(n)}" y2="${Y(n)}"/><text class="axis" x="${L-8}" y="${Y(n)+4}" text-anchor="end">${format(n)}</text>`;}
    keys.forEach((key,k)=>{
      let path='',connected=false;
      points.forEach((p,i)=>{if(!Number.isFinite(p[key])){connected=false;return;}path+=`${connected?'L':'M'}${X(i)},${Y(p[key])} `;connected=true;});
      svg+=`<path data-report-series="${k}" d="${path}" fill="none" stroke="${colors[k]}" stroke-width="2.5"/>`;
      points.forEach((p,i)=>{if(!Number.isFinite(p[key]))return;const tooltip=`${p.label}${p.partial?' (partial)':''}: ${names[key]} ${format(p[key])}`;
        svg+=`<circle data-report-series="${k}" tabindex="0" role="img" aria-label="${escText(tooltip)}" data-report-tip="${escText(tooltip)}" cx="${X(i)}" cy="${Y(p[key])}" r="4" fill="${colors[k]}"><title>${escText(tooltip)}</title></circle>`;});
    });
    if(regression)svg+=`<path class="report-regression" d="M${X(regression.from)},${Y(regression.intercept+regression.slope*regression.from)} L${X(regression.to)},${Y(regression.intercept+regression.slope*regression.to)}" fill="none" stroke="${colors[3]}" stroke-width="2" stroke-dasharray="6 5"/>`;
    points.forEach((p,i)=>{svg+=`<text class="axis" x="${X(i)}" y="${H-13}" text-anchor="middle">${escText(p.label)}${p.partial?'*':''}</text>`;});
    svg+='</svg>';
    return svg+`<ul class="report-legend report-line-legend">${keys.map((key,i)=>`<li><button type="button" class="report-legend-button" data-series="${i}" aria-pressed="false"><i style="--report-color:${colors[i]}"></i>${names[key]}</button></li>`).join('')}${regression?`<li><span><i class="dashed" style="--report-color:${colors[3]}"></i>${keys.length===2?'Completed':'Performance'} regression</span></li>`:''}</ul>`;
  }
  function renderPerformance() {
    const card=node('report-performance'),key=selected==='volume'?'completed':selected,regression=report.performance.regressions[key];
    card.querySelector('.report-trend').innerHTML=lineChart(report.performance.points,selected==='volume'?['created','completed']:[selected],regression,titles[selected]);
    card.querySelector('.report-interpretation').textContent=regression
      ?selected==='volume'?`Completed volume ${Math.abs(regression.slope)<.01?'is steady':regression.slope>0?'is rising':'is falling'} across ${regression.samples} complete periods. Compare with created tickets to assess demand.`
        :`${regression.classification} across ${regression.samples} complete periods. Stable tolerance: ${format(regression.tolerance)} ${selected==='sla'?'percentage points':selected==='resolution'?'days':'tickets'} over the fitted range.`
      :'Insufficient history for regression: at least three complete observed periods with measurements are required.';
    tooltips(card);wireLegends(card);
  }
  function renderRegister() {
    const size=25,rows=report.register.slice((registerPage-1)*size,registerPage*size),pages=Math.max(1,Math.ceil(report.register.length/size));
    node('report-register-rows').innerHTML=rows.map(r=>`<tr><td>#${r.id}</td><td>${escText(r.title)}</td><td>${escText(r.department)}</td><td>${escText(r.priority)}</td><td>${escText(r.status)}</td><td>${escText(r.requested)}</td><td>${escText(r.resolved)}</td></tr>`).join('')||'<tr><td colspan="7">No records match this scope and these filters.</td></tr>';
    node('report-register-page').textContent=`Page ${registerPage} of ${pages} · ${report.register.length} matching records · PDF includes all pages`;
    node('report-register-prev').disabled=registerPage===1;node('report-register-next').disabled=registerPage>=pages;
  }
  function render() {
    const t=report.totals;
    content.innerHTML=`<header class="report-brand"><img src="/images/lenog-shell-logo.png" alt="LENOG"/><div><h1>LENOG TICKETING MANAGEMENT</h1><p>Ticketing Performance Summary</p><p class="muted">Reporting period: ${escText(report.period)} · ${escText(report.performance.group)} · ${escText(report.scope)}</p><p class="muted">Generated: ${escText(new Date(report.generated_at).toLocaleString('en-GB',{timeZone:'Asia/Kuching',hourCycle:'h23'}))} Asia/Kuching (UTC+8)</p></div></header>
      <p class="muted report-scope">All KPIs, charts and tables use tickets registered within the selected month. Register: ${escText(report.filters.register_filter)}; search: ${escText(report.filters.register_q||'none')}. Department: ${escText(report.filters.department||'All permitted departments')}. System: Ticketing.</p>
      <div id="report-kpis" class="kpis">${kpi('Total Tickets',format(t.total||0))}${kpi('Completed Tickets',format(t.completed||0))}${kpi('Outstanding Tickets',format(t.open||0))}${kpi('Overdue Tickets',format(t.overdue||0))}${kpi('Near Due Tickets',format(t.near_due||0))}${kpi('Average Resolution Time',t.avg_hours_to_complete===null?'Unavailable':`${format(t.avg_hours_to_complete/24)} days`)}</div>
      <p class="muted">Select a legend to highlight its values. Hover or focus a chart point for details.</p>
      <div class="report-chart-grid">${distribution('status','Tickets by Status',true)}${distribution('priority','Tickets by Priority',true)}${distribution('category','Tickets by Category')}${distribution('department','Tickets by Department')}</div>
      <section class="card"><h2>Ticket Completion Performance</h2><p class="muted">${report.completions.month}/${report.completions.year} · Verified weekly completions · ${report.completions.excluded_unverified} unverified completions excluded</p><div id="report-completion-chart" class="chart">${lineChart(report.completions.weeks.map(p=>({label:`${p.start_day}–${p.end_day}`,completed:p.completed})),['completed'],null,'Verified weekly completions')}</div></section>
      <section id="report-performance" class="card"><h2>Ticket Performance Trend</h2><label>Indicator<select id="report-indicator">${Object.entries(titles).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select></label><p class="muted">${escText(report.period)} · ${report.performance.excluded} historical ticket(s) excluded for incomplete evidence · * partial period</p><div class="chart report-trend"></div><p class="muted report-interpretation"></p></section>
      <section class="card"><h2>SLA Performance · selected month</h2><div class="kpis">${kpi('SLA Compliance',report.sla.compliance===null?'Unavailable':`${format(report.sla.compliance)}%`,`${report.sla.assessed} verified resolved tickets`)}${kpi('Resolved on Time',format(report.sla.on_time))}${kpi('Resolved Late',format(report.sla.late))}${kpi('Verified Resolution',report.sla.average_verified_days===null?'Unavailable':`${format(report.sla.average_verified_days)} days`)}</div><p class="muted">High: 5 days · Medium: 10 days · Low: 30 days. ${report.sla.unavailable} resolved and ${report.sla.outstanding_unavailable} outstanding ticket(s) cannot be assessed. Overdue and near-due use the dashboard’s current SLA monitor.</p></section>
      <section class="card"><h2>Ticket Register Summary</h2><p class="muted">All matching permitted tickets registered in the selected month; the PDF includes every matching row. Dates: Asia/Kuching (UTC+8).</p><div class="table-wrap"><table class="data"><thead><tr><th>Ticket Number</th><th>Ticket Title</th><th>Department</th><th>Priority</th><th>Status</th><th>Requested Date</th><th>Resolved Date</th></tr></thead><tbody id="report-register-rows"></tbody></table></div><div class="pagination"><button id="report-register-prev" class="btn small ghost" type="button">Previous</button><span id="report-register-page"></span><button id="report-register-next" class="btn small ghost" type="button">Next</button></div></section>
      <details class="card report-methodology"><summary>Scope and calculation notes</summary>${report.notes.map(n=>`<p class="muted">${escText(n)}</p>`).join('')}</details>`;
    node('report-indicator').value=selected;
    node('report-indicator').addEventListener('change',e=>{selected=e.target.value;hideTip();renderPerformance();});
    node('report-register-prev').addEventListener('click',()=>{registerPage--;renderRegister();});node('report-register-next').addEventListener('click',()=>{registerPage++;renderRegister();});
    tooltips(content);wireLegends(content);renderPerformance();renderRegister();content.hidden=false;
  }
  async function refresh() {
    const request=++sequence,user=owner;report=null;busy=true;download.disabled=true;download.textContent='Download PDF';download.removeAttribute('aria-busy');content.hidden=true;error.hidden=true;status.textContent='Loading report snapshot…';content.setAttribute('aria-busy','true');hideTip();
    try {
      const query=new URLSearchParams({month:node('report-month').value,year:node('report-year').value,group:node('report-group').value,department:node('report-department').value,system:node('report-system').value,register_filter:registerFilter,register_q:registerQuery});
      const response=await window.TicketContinuity.request(`/api/dashboard/report-preview?${query}`,{credentials:'same-origin',cache:'no-store'});
      const result=await response.json();
      if(request!==sequence || !dialog.open)return;
      if(response.status===401 || user!==window.TicketContinuity.userId || window.TicketContinuity.paused)throw new Error('Your session requires sign-in. Close Preview to continue signing in, then reopen this report.');
      if(!response.ok)throw new Error(result.error||'Unable to load the report.');
      report=result;registerPage=1;
      const year=node('report-year'),selectedYear=year.value,years=[...new Set([...year.options].map(o=>Number(o.value)).concat(result.performance.available_years))].sort((a,b)=>b-a);
      year.replaceChildren(...years.map(y=>new Option(String(y),String(y))));year.value=selectedYear;
      const department=node('report-department');
      department.replaceChildren(new Option('All permitted departments',''), ...[...new Set([...result.available_departments,result.filters.department].filter(Boolean))].map(d=>new Option(d,d)));department.value=result.filters.department;
      render();download.disabled=false;status.textContent='Snapshot ready. Download PDF to save or print this report.';
    } catch(e){if(request===sequence&&dialog.open){error.textContent=e.message;error.hidden=false;status.textContent='Report unavailable. Use Refresh preview to retry.';}}
    finally{if(request===sequence){busy=false;content.setAttribute('aria-busy','false');}}
  }
  async function downloadPdf() {
    if(!report || busy)return;
    const current=report,user=owner,request=sequence;busy=true;download.disabled=true;download.textContent='Generating PDF…';download.setAttribute('aria-busy','true');error.hidden=true;status.textContent='Generating your PDF from this report snapshot…';
    try {
      const response=await window.TicketContinuity.request(`/api/dashboard/summary.pdf?${new URLSearchParams({snapshot:current.snapshot,indicator:selected})}`,{credentials:'same-origin',cache:'no-store'});
      if(request!==sequence || !dialog.open)return;
      if(response.status===401 || user!==window.TicketContinuity.userId || window.TicketContinuity.paused){report=null;content.hidden=true;throw new Error('Your session requires sign-in. Close Preview to continue signing in, then reopen this report.');}
      if(!response.ok){const failure=await response.json().catch(()=>({}));if(response.status===409){report=null;status.textContent='Refresh the preview to obtain a current snapshot.';}throw new Error(failure.error||'Unable to generate the PDF. Please retry.');}
      if(!response.headers.get('Content-Type')?.startsWith('application/pdf'))throw new Error('The server did not return a PDF. Please retry.');
      const blob=await response.blob();
      if(!dialog.open||current!==report)return;
      if(user!==window.TicketContinuity.userId||window.TicketContinuity.paused){report=null;content.hidden=true;throw new Error('Your session changed. Close Preview and reopen the report after signing in.');}
      const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download='LENOG-Ticketing-Dashboard-Summary.pdf';document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
      status.textContent='PDF downloaded. Open it in your PDF viewer to print in A4 landscape.';
    } catch(e){if(dialog.open&&request===sequence){error.textContent=e.message;error.hidden=false;}}
    finally{if(request===sequence){busy=false;download.textContent='Download PDF';download.removeAttribute('aria-busy');download.disabled=!report;}}
  }
  function close(){sequence++;report=null;content.replaceChildren();content.hidden=true;hideTip();opener?.focus({preventScroll:true});window.scrollTo(position.x,position.y);}
  dialog.addEventListener('close',close);node('report-close').addEventListener('click',()=>dialog.close());
  node('report-refresh').addEventListener('click',refresh);node('report-download').addEventListener('click',downloadPdf);
  for(const id of ['report-month','report-year','report-group','report-department','report-system'])node(id).addEventListener('change',refresh);
  window.TicketReport={open(button){
    if(dialog.open)return;position={x:scrollX,y:scrollY};opener=button;owner=window.TicketContinuity.userId;selected=node('performance-indicator').value;
    for(const [reportId,dashboardId]of [['report-month','completion-month'],['report-year','completion-year']]){const source=node(dashboardId),target=node(reportId);target.replaceChildren(...[...source.options].map(o=>new Option(o.textContent,o.value)));target.value=source.value;}
    node('report-group').value=node('performance-group').value;
    node('report-department').replaceChildren(new Option('All permitted departments',''));node('report-system').value='Ticketing';
    registerFilter=document.querySelector('#log-filter .active')?.dataset.filter||'all';registerQuery=node('log-search').value.trim();
    dialog.showModal();refresh();
  }};
})();
