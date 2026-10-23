import { assertCapaV2Target } from './target.js';
import { Router } from '../asyncRouter.js';
import { createCapaV2Router } from './routes.js';
import { capaV2Store, capaV2Ready } from './store.js';
import { reportDetailsReady } from './reportFields.js';
import { actionProposalsReady } from './actionProposals.js';

export async function createCapaV2Runtime(database) {
  try {
    assertCapaV2Target(database);
    const db = capaV2Store(database);
    await capaV2Ready(db); // Read-only check. Failure never prevents Ticketing startup.
    return createCapaV2Router({ db, officialFieldsAvailable: await reportDetailsReady(db), proposedActionsAvailable: await actionProposalsReady(db), testSeedApproved: process.env.LENOG_CAPA_V2_TEST_SEED_APPROVED === '1' });
  } catch (error) {
    // Only fixed codes and variable names are logged; never an error message, URL or credentials.
    const targetCode = ['CAPA_V2_DATABASE_TARGET_MISMATCH','CAPA_V2_POSTGRES_REQUIRED','CAPA_V2_MANAGED_TARGET_REQUIRED','CAPA_V2_DEVELOPMENT_TARGET_REFUSED','DATABASE_IDENTITY_UNAVAILABLE'].includes(error.code) ? error.code : 'CAPA_V2_SCHEMA_UNAVAILABLE';
    console.error(JSON.stringify({event:'CAPA_V2_UNAVAILABLE',code:targetCode,selectedSource:database.connectionIdentity?.source || 'unknown'}));
    const router = Router();
    router.use((_req, res) => res.status(503).json({ code: 'CAPA_V2_UNAVAILABLE', error: 'CAPA V2 storage is not available. Ticketing remains available.' }));
    return router;
  }
}
