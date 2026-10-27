// Monthly analytics are independent of register filters and CSV/PDF reporting scopes.
(() => {
  const node = id => document.getElementById(id);
  const month = node('completion-month'), year = node('completion-year');
  const box = node('weekly-chart'), table = node('weekly-table'), summary = node('weekly-summary');
  const notice = node('weekly-notice'), retry = node('weekly-retry'), toggle = node('weekly-view-toggle');
  const dataNote = node('weekly-data-note');
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kuching', year: 'numeric', month: 'numeric' }).formatToParts(new Date());
  const current = Object.fromEntries(parts.map(p => [p.type, p.value]));
  for (let i = 1; i <= 12; i++) {
    const option = document.createElement('option'); option.value = String(i);
    option.textContent = new Date(Date.UTC(2026, i - 1, 1)).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });
    month.append(option);
  }
  month.value = String(Number(current.month));
  year.add(new Option(current.year, current.year));
  const tableIcon = '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 3v18M9 15h12"/>';
  const chartIcon = '<path d="M4 3v18h17M8 17v-5m5 5V7m5 10V4"/>';
  let sequence = 0, renderedData = null, showingTable = false, owner = null, resizeTimer;
  const count = value => value.toLocaleString('en-GB');
  const monthName = data => new Date(Date.UTC(data.year, data.month - 1, 1)).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });
  const range = (week, data) => `${week.start_day}–${week.end_day} ${monthName(data)} ${data.year}`;
  function syncView() {
    box.hidden = !renderedData || showingTable;
    table.hidden = !renderedData || !showingTable;
    toggle.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">${showingTable ? chartIcon : tableIcon}</svg><span>${showingTable ? 'Chart' : 'Table'}</span>`;
    toggle.setAttribute('aria-label', `Show weekly completions as a ${showingTable ? 'chart' : 'table'}`);
    if (renderedData && !showingTable) renderChart(renderedData);
  }
  function clearData() {
    renderedData = null; box.replaceChildren(); table.replaceChildren(); summary.hidden = true;
    node('weekly-total').textContent = '—'; node('weekly-highest').textContent = '—';
    dataNote.hidden = true; retry.hidden = true; toggle.disabled = true;
    document.querySelector('#tooltip')?.classList.add('hidden'); syncView();
  }
  async function refresh({ background = false } = {}) {
    const request = ++sequence, user = currentUser;
    const sameOwner = owner === user;
    if (!sameOwner) { owner = user; showingTable = false; }
    const retained = background && sameOwner && renderedData;
    if (!retained) clearData();
    if (!user) { notice.textContent = ''; return; }
    box.setAttribute('aria-busy', 'true'); notice.setAttribute('role', 'status');
    if (!retained) notice.textContent = 'Loading monthly completions…';
    try {
      const data = await api(`/dashboard/weekly-completions?${new URLSearchParams({ month: month.value, year: year.value })}`);
      if (request !== sequence || user !== currentUser || window.TicketContinuity?.paused) return;
      if (!Array.isArray(data.weeks) || data.weeks.length !== 4 || data.weeks.some(w => !Number.isSafeInteger(w.completed) || w.completed < 0)
          || data.total_completed !== data.weeks.reduce((sum, w) => sum + w.completed, 0)) throw new Error('The server returned invalid completion data.');
      if (retained && JSON.stringify(renderedData) === JSON.stringify(data)) {
        retry.hidden = true;
        notice.textContent = data.total_completed ? '' : data.excluded_unverified
          ? 'No verified completions for this month. See the historical data limitation below.' : 'No tickets completed in this month.';
        return;
      }
      const selectedYear = year.value;
      const years = [...new Set([Number(current.year), Number(selectedYear), ...data.available_years, ...(window.TicketPerformance?.availableYears() || [])])].sort((a, b) => b - a);
      year.replaceChildren(...years.map(value => new Option(String(value), String(value)))); year.value = selectedYear;
      renderedData = data;
      renderSummary(data); renderTable(data); summary.hidden = false; toggle.disabled = false; syncView();
      notice.textContent = data.total_completed ? '' : data.excluded_unverified
        ? 'No verified completions for this month. See the historical data limitation below.' : 'No tickets completed in this month.';
      dataNote.hidden = !data.excluded_unverified;
      dataNote.textContent = data.excluded_unverified
        ? `${count(data.excluded_unverified)} currently completed ticket(s) across your permitted scope lack a verifiable completion date and are excluded. Monthly totals cover verified dates only.` : '';
    } catch (error) {
      if (request !== sequence || user !== currentUser) return;
      if (!retained) clearData();
      notice.setAttribute('role', 'status');
      notice.textContent = error.status === 404
        ? 'Monthly analytics endpoint is unavailable. Restart the development server, then retry.'
        : `Unable to load monthly completions. ${error.message || 'Please retry.'}`;
      retry.hidden = false;
      return false;
    } finally {
      if (request === sequence) box.setAttribute('aria-busy', 'false');
    }
  }
  function renderSummary(data) {
    node('weekly-total').textContent = count(data.total_completed);
    node('weekly-total-period').textContent = `${monthName(data)} ${data.year}`;
    const highest = data.highest_completion;
    node('weekly-highest').textContent = highest ? highest.label : '—';
    node('weekly-highest-count').textContent = highest ? `${count(highest.completed)} tickets · ${highest.start_day}–${highest.end_day}` : 'No completions';
  }
  function renderTable(data) {
    table.innerHTML = `<table class="data weekly-data-table" aria-labelledby="weekly-title"><thead><tr><th scope="col">Week</th><th scope="col">Date Range</th><th scope="col" class="num">Completed Tickets</th></tr></thead><tbody>${data.weeks.map(week => `<tr><th scope="row">${week.label}</th><td>${range(week, data)}</td><td class="num">${count(week.completed)}</td></tr>`).join('')}</tbody><tfoot><tr><th scope="row" colspan="2">Total</th><td class="num">${count(data.total_completed)}</td></tr></tfoot></table>`;
  }
  function renderChart(data) {
    const W = Math.max(240, Math.min(560, box.clientWidth)), H = 180, left = 36, right = 10, topPad = 22, bottom = 52;
    const plotW = W - left - right, plotH = H - topPad - bottom;
    const step = Math.max(1, Math.ceil(Math.max(...data.weeks.map(w => w.completed)) / 4));
    const max = step * 4, y = value => topPad + plotH - value / max * plotH;
    let svg = `<svg viewBox="0 0 ${W} ${H}" role="group" aria-label="Tickets Completed Per Week, ${monthName(data)} ${data.year}; vertical axis: number of completed tickets"><title>Monthly ticket completion performance — ${monthName(data)} ${data.year}, Asia/Kuching</title>`;
    for (let i = 0; i <= 4; i++) {
      const value = i * step;
      svg += `<line class="grid" x1="${left}" x2="${W - right}" y1="${y(value)}" y2="${y(value)}"/><text class="axis" x="${left - 8}" y="${y(value) + 4}" text-anchor="end">${count(value)}</text>`;
    }
    data.weeks.forEach((week, i) => {
      const slot = plotW / 4, cx = left + slot * (i + .5), height = week.completed / max * plotH;
      const tooltip = `${week.label} (${range(week, data)}): ${count(week.completed)} completed tickets`;
      svg += `<g><title>${tooltip}</title><rect class="bar${data.highest_completion?.label === week.label ? ' weekly-highest-bar' : ''}" x="${cx - 18}" y="${y(week.completed)}" width="36" height="${height}" rx="3"/><text class="axis" x="${cx}" y="${y(week.completed) - 6}" text-anchor="middle">${count(week.completed)}</text><text class="axis" x="${cx}" y="${H - 29}" text-anchor="middle">${week.label}</text><text class="axis" x="${cx}" y="${H - 11}" text-anchor="middle">${week.start_day}–${week.end_day}</text><rect class="hit" tabindex="0" role="img" aria-label="${tooltip}" x="${left + slot * i}" y="${topPad}" width="${slot}" height="${plotH}" data-tip="${tooltip}"/></g>`;
    });
    box.innerHTML = svg + '</svg>'; attachTooltips(box);
    box.querySelectorAll('.hit').forEach(hit => {
      const tip = node('tooltip');
      hit.addEventListener('focus', () => {
        tip.textContent = hit.dataset.tip; tip.classList.remove('hidden');
        const rect = hit.getBoundingClientRect();
        tip.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - tip.offsetWidth - 8))}px`;
        tip.style.top = `${Math.max(8, rect.top - tip.offsetHeight - 8)}px`;
      });
      hit.addEventListener('blur', () => tip.classList.add('hidden'));
      hit.addEventListener('keydown', event => { if (event.key === 'Escape') tip.classList.add('hidden'); });
    });
  }
  const observer = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (renderedData && !showingTable && box.clientWidth) renderChart(renderedData); }, 80);
  });
  observer.observe(box);
  month.addEventListener('change', refresh); year.addEventListener('change', refresh);
  toggle.addEventListener('click', () => { showingTable = !showingTable; node('tooltip')?.classList.add('hidden'); syncView(); });
  node('dashboard-reset').addEventListener('click', () => {
    month.value = String(Number(current.month)); year.value = current.year;
    refresh();
  });
  retry.addEventListener('click', refresh);
  syncView();
  window.TicketMonthlyCompletions = { refresh };
})();
