// Uses the dashboard's SVG chart, API/session helpers, filters and theme tokens.
(() => {
  const node = id => document.getElementById(id);
  const chart = node('performance-chart'), metric = node('performance-indicator'), group = node('performance-group');
  const month = node('completion-month'), year = node('completion-year'), notice = node('performance-notice');
  let data = null, owner = null, sequence = 0;
  const colors = ['#17b89e', '#1383a7', '#8b5cf6'];
  const names = { created: 'Created', completed: 'Completed', resolution: 'Average resolution (days)', overdue: 'Overdue tickets', backlog: 'Outstanding tickets', sla: 'SLA compliance (%)' };
  const format = n => n === null ? 'Unavailable' : n.toLocaleString('en-GB', { maximumFractionDigits: 2 });
  function clear() {
    data = null; chart.replaceChildren();
    node('performance-legend').replaceChildren();
    node('performance-interpretation').textContent = ''; node('performance-note').textContent = '';
  }
  async function refresh({ background = false } = {}) {
    const request = ++sequence, user = currentUser;
    const retained = background && owner === user && data;
    if (!retained) clear();
    owner = user;
    if (!user) return;
    if (!retained) notice.textContent = 'Loading performance trend…';
    chart.setAttribute('aria-busy', 'true');
    node('performance-retry').hidden = true;
    try {
      const result = await api(`/dashboard/performance-trend?${new URLSearchParams({ month: month.value, year: year.value, group: group.value })}`);
      if (request !== sequence || user !== currentUser || window.TicketContinuity?.paused) return;
      const selected = year.value;
      const years = [...new Set([...year.options].map(o => Number(o.value)).concat(result.available_years, Number(selected)))].sort((a,b) => b-a);
      year.replaceChildren(...years.map(y => new Option(String(y), String(y)))); year.value = selected;
      data = result; render();
    } catch (error) {
      if (request !== sequence || user !== currentUser) return;
      if (!retained) clear();
      notice.textContent = `${retained ? 'Showing last loaded trend. ' : ''}Unable to refresh performance trend. ${error.message || 'Please retry.'}`;
      node('performance-retry').hidden = false;
      return false;
    } finally {
      if (request === sequence) chart.setAttribute('aria-busy', 'false');
    }
  }
  function render() {
    if (!data) return;
    const keys = metric.value === 'volume' ? ['created', 'completed'] : [metric.value];
    const regression = data.regressions[metric.value === 'volume' ? 'completed' : metric.value];
    const points = data.points, W = Math.max(240, chart.clientWidth), H = 260;
    const left = 42, right = 18, top = 18, bottom = 42;
    const values = points.flatMap(p => keys.map(k => p[k])).filter(Number.isFinite);
    if (regression) values.push(...[regression.from, regression.to].map(i => regression.intercept + regression.slope * i));
    const max = Math.max(1, ...values), min = Math.min(0, ...values), span = max - min;
    const x = i => left + (W-left-right) * (points.length <= 1 ? .5 : i/(points.length-1));
    const y = v => top + (H-top-bottom) * (1-(v-min)/span);
    const title = metric.selectedOptions[0].textContent;
    notice.textContent = !points.length ? 'No reporting periods have elapsed for these filters.' : !values.some(v => v !== 0) && !points.some(p => p.created || p.backlog || p.completed)
      ? 'No ticket activity for this period. Missing measurements are shown as gaps.' : '';
    if (data.excluded) notice.textContent += `${notice.textContent ? ' ' : ''}Some historical records lack verifiable dates or lifecycle evidence; see calculation notes for exclusions.`;
    let svg = `<svg viewBox="0 0 ${W} ${H}" role="group" aria-label="${esc(title)}"><title>${esc(title)} — ${data.year}, Malaysia time</title>`;
    for (let i=0; i<=4; i++) {
      const value = min + span*i/4;
      svg += `<line class="grid" x1="${left}" x2="${W-right}" y1="${y(value)}" y2="${y(value)}"/><text class="axis" x="${left-6}" y="${y(value)+4}" text-anchor="end">${format(value)}</text>`;
    }
    keys.forEach((key, index) => {
      let path = '', connected = false;
      points.forEach((p, i) => {
        if (p[key] === null) { connected = false; return; }
        path += `${connected ? 'L' : 'M'}${x(i)},${y(p[key])} `; connected = true;
      });
      svg += `<path d="${path}" fill="none" stroke="${colors[index]}" stroke-width="2.5"/>`;
      points.forEach((p,i) => {
        if (p[key] === null) return;
        const tip = `${p.label} ${data.group === 'yearly' ? '' : data.year}: ${names[key]} ${format(p[key])}${p.partial ? ' (partial period)' : ''}`;
        svg += `<circle tabindex="0" role="img" aria-label="${esc(tip)}" data-tip="${esc(tip)}" cx="${x(i)}" cy="${y(p[key])}" r="4" fill="${colors[index]}"><title>${esc(tip)}</title></circle>`;
      });
    });
    if (regression) svg += `<path class="performance-regression" d="M${x(regression.from)},${y(regression.intercept+regression.slope*regression.from)} L${x(regression.to)},${y(regression.intercept+regression.slope*regression.to)}" fill="none" stroke="${colors[2]}" stroke-width="2" stroke-dasharray="6 5"><title>Linear regression — complete observed periods only</title></path>`;
    const stride = Math.max(1, Math.ceil(points.length / Math.max(2, Math.floor(W/90))));
    points.forEach((p,i) => { if (i % stride === 0 || i === points.length-1) svg += `<text class="axis" x="${x(i)}" y="${H-15}" text-anchor="middle">${esc(p.label)}${p.partial ? '*' : ''}</text>`; });
    chart.innerHTML = svg + '</svg>';
    node('performance-legend').innerHTML = keys.map((k,i) => `<span><i style="--trend-color:${colors[i]}"></i>${esc(names[k])}</span>`).join('')
      + (regression ? `<span><i class="dashed" style="--trend-color:${colors[2]}"></i>${metric.value === 'volume' ? 'Completed' : 'Performance'} regression</span>` : '');
    node('performance-interpretation').textContent = regression
      ? metric.value === 'volume' ? `Completed ticket volume is ${Math.abs(regression.slope) < .01 ? 'steady' : regression.slope > 0 ? 'rising' : 'falling'} across ${regression.samples} complete periods. Compare with created tickets to assess demand.`
        : `${regression.classification}: ${names[metric.value].toLowerCase()} across ${regression.samples} complete periods. Stable tolerance: ${format(regression.tolerance)} ${metric.value === 'sla' ? 'percentage points' : metric.value === 'resolution' ? 'days' : 'tickets'} over the fitted range.`
      : 'Insufficient history for regression: at least three complete observed periods with measurements are required.';
    node('performance-note').textContent = `Malaysia time · ${data.group === 'weekly' ? 'Selected month' : data.group === 'monthly' ? 'Selected year' : 'Ten years ending in selected year'}. * Partial period; partial and clipped weeks are excluded from regression, as are periods before the first recorded ticket. Backlog and overdue are measured at period end (now for partial periods). Completion metrics count each ticket once per period using verified workflow events; resolution runs from creation to completion. SLA: High 5, Medium 10, Low 30 days; missing priorities are excluded from SLA. Missing durations/rates appear as gaps. ${data.excluded ? `${data.excluded} ticket(s) have invalid timestamps or incomplete lifecycle evidence; creation counts include valid dates, but completion and stock metrics exclude unverified lifecycles.` : ''}`;
    attachTooltips(chart);
    chart.querySelectorAll('[data-tip]').forEach(point => {
      point.addEventListener('focus', () => {
        const tip = node('tooltip'), rect = point.getBoundingClientRect();
        tip.textContent = point.dataset.tip; tip.classList.remove('hidden');
        tip.style.left = `${Math.max(8, Math.min(rect.left, innerWidth-tip.offsetWidth-8))}px`;
        tip.style.top = `${Math.max(8,rect.top-tip.offsetHeight-8)}px`;
      });
      point.addEventListener('blur', () => node('tooltip').classList.add('hidden'));
      point.addEventListener('keydown', e => { if (e.key === 'Escape') node('tooltip').classList.add('hidden'); });
    });
  }
  metric.addEventListener('change', () => { node('tooltip')?.classList.add('hidden'); render(); });
  group.addEventListener('change', refresh); month.addEventListener('change', refresh); year.addEventListener('change', refresh);
  node('dashboard-reset').addEventListener('click', () => { group.value = 'weekly'; metric.value = 'volume'; refresh(); });
  node('performance-retry').addEventListener('click', refresh);
  new ResizeObserver(() => { if (chart.clientWidth && data) render(); }).observe(chart);
  window.TicketPerformance = { refresh, availableYears: () => owner === currentUser ? data?.available_years || [] : [] };
})();
