import { attachTicketAccess } from '../ticketAccess.js';
import { asyncHandler } from '../asyncRouter.js';
import { Router } from '../asyncRouter.js';
import db from '../runtimeDb.js';
import { requireAuth } from '../middleware.js';
import { STATUSES, CATEGORIES, PRIORITIES, DEPARTMENTS } from '../workflow.js';
import { urgentTickets } from '../reports/urgentTickets.js';
import { ticketPerformance } from '../reports/ticketPerformance.js';
import { monthlyCompletions } from '../reports/monthlyCompletions.js';
import { ticketDashboardData } from '../reports/ticketDashboardData.js';
import { ticketSummaryPdf, ticketReportPreview } from '../reports/ticketSummary.js';
import { sendSummary } from '../reports/snapshot.js';

const router = Router();
router.use(requireAuth);
router.use(asyncHandler(attachTicketAccess(db)));
router.get('/options', (_req, res) => {
  res.json({ statuses: STATUSES, categories: CATEGORIES, priorities: PRIORITIES, departments: DEPARTMENTS });
});
router.get('/', async (req, res) => res.json(await ticketDashboardData(db, req.user, req.query)));
router.get('/urgent-tickets', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await urgentTickets(db, req.user, Date.now(), { mixed: req.query.attention === '1' }));
});
router.get('/weekly-completions', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await monthlyCompletions(db, req.user, req.query));
});
router.get('/performance-trend', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await ticketPerformance(db, req.user, req.query));
});
router.get('/report-preview', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await ticketReportPreview(db, req.user, req.query, req.sessionID));
});
router.get('/summary.pdf', (req, res) => sendSummary(res,
  () => ticketSummaryPdf(db, req.user, req.query, req.sessionID), 'LENOG-Ticketing-Dashboard-Summary.pdf'));
export default router;
