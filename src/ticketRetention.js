// Removal is an explicit audit event, never physical deletion or expiration.
// All business rows remain in the database, including uploads and retry receipts.
export const ACTIVE_TICKETS = `NOT EXISTS (SELECT 1 FROM ticket_events removal
  WHERE removal.ticket_id = t.id AND removal.action = 'admin_delete')`;

export async function lockActiveTicket(db, id) {
  const ticket = await db.prepare(`SELECT * FROM tickets WHERE id = ?${db.kind === 'postgres' ? ' FOR UPDATE' : ''}`).get(id);
  if (!ticket || await db.prepare("SELECT id FROM ticket_events WHERE ticket_id = ? AND action = 'admin_delete'").get(id)) {
    throw Object.assign(new Error('Ticket not found.'), { status: 404 });
  }
  return ticket;
}
