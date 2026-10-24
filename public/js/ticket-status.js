// Shared status/category/priority views use their authorized dashboard responses. Toggling is local only.
(() => {
  const statuses = ['New', 'Acknowledged', 'In Progress', 'Done', 'Closed'];
  const colors = ['#17b89e', '#1383a7', '#d4ad08', '#8b5cf6', '#df4e86', '#008563', '#b45309', '#2454d8', '#a855a0', '#64748b', '#0891b2', '#c2410c', '#65a30d', '#7c3aed', '#be123c', '#0f766e', '#a16207', '#4338ca', '#0284c7', '#a21caf'];
  function mount({ group, column, normalize, palette }) {
    const categoryColors = new Map();
    const colorFor = index => rowsColors[index];
    let rowsColors = [];
    const button = document.querySelector(`#ticket-${group}-toggle`);
    const chart = document.querySelector(`#ticket-${group}-chart`);
    const table = document.querySelector(`#ticket-${group}-table`);
    const tableIcon = '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 3v18M9 15h12"/>';
    const chartIcon = '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/>';
    let showingTable = false, owner = null;
    const format = number => number.toLocaleString('en-GB');
    const percent = (count, total) => total ? (count / total * 100).toFixed(1) : '0.0';
    const swatch = index => `<span class="status-swatch" style="--ticket-status-color:${colorFor(index)}" aria-hidden="true"></span>`;
    function setView() {
      chart.hidden = showingTable;
      if (table) table.hidden = !showingTable;
      if (!button) return;
      const label = showingTable ? 'Chart' : 'Table';
      button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">${showingTable ? chartIcon : tableIcon}</svg><span>${label}</span>`;
      button.setAttribute('aria-label', `Show tickets by ${group} as a ${showingTable ? 'chart' : 'table'}`);
      button.title = `Switch to ${label.toLowerCase()} view`;
    }
    button?.addEventListener('click', () => {
      showingTable = !showingTable;
      document.querySelector('#tooltip')?.classList.add('hidden');
      setView();
    });
    setView();
    function update(source) {
      if (owner !== currentUser) { showingTable = false; owner = currentUser; }
      const rows = normalize(source);
      rowsColors = rows.map((row, index) => {
        if (palette) return palette[index];
        if (group === 'status') return colors[index];
        if (!categoryColors.has(row.label)) categoryColors.set(row.label, colors[categoryColors.size % colors.length]);
        return categoryColors.get(row.label);
      });
      const total = rows.reduce((sum, row) => sum + row.count, 0);
      const cx = 110, cy = 110, outer = 103, inner = 65;
      const point = (radius, angle) => `${cx + radius * Math.cos(angle)},${cy + radius * Math.sin(angle)}`;
      let angle = -Math.PI / 2;
      let svg = `<svg class="status-donut" viewBox="0 0 220 220" role="group" aria-label="Tickets by ${group}: ${format(total)} tickets"><title>Tickets by ${group} — ${format(total)} tickets</title>`;
      svg += `<circle cx="${cx}" cy="${cy}" r="84" fill="none" stroke="var(--border)" stroke-width="38"/>`;
      rows.forEach((row, index) => {
        if (!row.count || !total) return;
        const sweep = row.count / total * Math.PI * 2, end = angle + sweep;
        const tip = `${row.label}: ${format(row.count)} tickets (${percent(row.count, total)}%)`;
        const shape = row.count === total
          ? `<circle cx="${cx}" cy="${cy}" r="84" fill="none" stroke="${colorFor(index)}" stroke-width="38"/>`
          : `<path d="M${point(outer, angle)} A${outer},${outer} 0 ${sweep > Math.PI ? 1 : 0},1 ${point(outer, end)} L${point(inner, end)} A${inner},${inner} 0 ${sweep > Math.PI ? 1 : 0},0 ${point(inner, angle)} Z" fill="${colorFor(index)}" stroke="var(--card)" stroke-width="2"/>`;
        svg += `<g class="status-segment" tabindex="0" role="img" aria-label="${esc(tip)}" data-tip="${esc(tip)}"><title>${esc(tip)}</title>${shape}</g>`;
        angle = end;
      });
      svg += `<text class="status-total" x="${cx}" y="${cy - 2}" text-anchor="middle">${format(total)}</text><text class="status-total-label" x="${cx}" y="${cy + 21}" text-anchor="middle">Tickets</text></svg>`;
      chart.innerHTML = svg + (total ? '' : '<p class="status-empty muted" role="status">No tickets in your permitted scope.</p>')
        + `<ul class="status-legend" aria-label="Ticket ${group} counts and percentages">${rows.map((row, index) => `<li class="status-legend-item" data-tip="${esc(row.label)}: ${format(row.count)} tickets (${percent(row.count, total)}%)">${swatch(index)}<span>${esc(row.label)}</span><span class="status-legend-value">${format(row.count)} · ${percent(row.count, total)}%</span></li>`).join('')}</ul>`;
      if (table) table.innerHTML = `<table class="data status-data-table" aria-labelledby="ticket-${group}-title"><thead><tr><th scope="col">${column}</th><th scope="col" class="num">Ticket Count</th><th scope="col" class="num">Percentage (%)</th></tr></thead><tbody>${rows.map((row, index) => `<tr><th scope="row"><span class="distribution-row-label">${swatch(index)}<span>${esc(row.label)}</span></span></th><td class="num">${format(row.count)}</td><td class="num">${percent(row.count, total)}%</td></tr>`).join('') || '<tr><td colspan="3">No tickets in your permitted scope.</td></tr>'}</tbody><tfoot><tr><th scope="row">Total</th><td class="num">${format(total)}</td><td class="num">${total ? '100.0' : '0.0'}%</td></tr></tfoot></table>`;
      if (button) button.disabled = false;
      setView();
      attachTooltips(chart);
      chart.querySelectorAll('.status-segment').forEach(segment => {
        const tip = document.querySelector('#tooltip');
        segment.addEventListener('focus', () => {
          tip.textContent = segment.dataset.tip; tip.classList.remove('hidden');
          const rect = segment.getBoundingClientRect();
          tip.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - tip.offsetWidth - 8))}px`;
          tip.style.top = `${Math.max(8, rect.top - tip.offsetHeight - 8)}px`;
        });
        segment.addEventListener('blur', () => tip.classList.add('hidden'));
        segment.addEventListener('keydown', event => { if (event.key === 'Escape') tip.classList.add('hidden'); });
      });
    }
    function unavailable() {
      const message = document.createElement('p');
      message.className = 'muted priority-unavailable'; message.setAttribute('role', 'status');
      message.textContent = 'Priority distribution unavailable. Refresh the dashboard to retry.';
      chart.replaceChildren(message);
    }
    return { update, unavailable };
  }
  window.TicketStatusChart = mount({ group: 'status', column: 'Ticket Status',
    normalize: source => statuses.map(status => ({ label: status, count: Number(source.find(row => row.status === status)?.count || 0) })) });
  window.TicketPriorityChart = mount({ group: 'priority', palette: ['#dc4545', '#d69a16', '#17b89e'],
    normalize: source => ['High', 'Medium', 'Low'].map(priority => ({ label: priority,
      count: Number(source.find(row => row.priority === priority)?.count || 0) })) });
  window.TicketCategoryChart = mount({ group: 'category', column: 'Ticket Category',
    normalize: source => source.map(row => ({ label: String(row.category || 'Not recorded'), count: Number(row.total) }))
      .sort((a, b) => a.label.localeCompare(b.label, 'en-GB')) });
})();
