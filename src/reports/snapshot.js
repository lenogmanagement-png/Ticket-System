import { resolveTicketAccess } from '../ticketAccess.js';
export const reportError = (status, message) => Object.assign(new Error(message), { status });

// SELECT-only optimistic snapshot, analogous to individual CAPA PDF version checks.
// Recheck both visibility and data after rendering; never send a mixed-version PDF.
export async function stableSummary({ db, user, read, summarize, render }) {
  const identity = async () => {
    const current = await db.prepare('SELECT role, status, deleted_at FROM users WHERE id = ?').get(user.id);
    if (user.ticketing_access) {
      const access = await resolveTicketAccess(db, user);
      if (access.mode !== user.ticketing_access.mode || JSON.stringify(access.system_ids) !== JSON.stringify(user.ticketing_access.system_ids)) throw reportError(403, 'Ticketing scope changed. Generate a new report.');
    }
    if (!current || current.status !== 'active' || current.deleted_at || current.role !== user.role) {
      throw reportError(403, 'Account access changed. Sign in again before exporting.');
    }
  };
  await identity();
  for (let attempt = 0; attempt < 2; attempt++) {
    const records = await read();
    const summary = await summarize(records);
    const fingerprint = JSON.stringify(records);
    if (fingerprint !== JSON.stringify(await read())) continue;
    let pdf;
    try { pdf = await render(summary); }
    catch { throw reportError(503, 'Unable to generate the dashboard PDF. Please try again.'); }
    await identity();
    if (fingerprint === JSON.stringify(await read())) return pdf;
  }
  throw reportError(409, 'Dashboard records changed during export. Please generate the report again.');
}

export function distribution(rows, key) {
  const counts = new Map();
  for (const row of rows) {
    const label = String(row[key] || 'Not recorded');
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export async function sendSummary(res, generate, filename) {
  try {
    const pdf = await generate();
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(pdf);
  } catch (error) {
    const status = [400, 403, 409, 413, 503].includes(error.status) ? error.status : 503;
    res.status(status).json({ error: error.status ? error.message : 'Unable to generate the dashboard PDF. Please try again.' });
  }
}
