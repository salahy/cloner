import { Router } from 'express';
import type { ClonerDatabase } from '../db/database.js';
import { forbidAuditorRole, resolveVerifiedActor } from '../services/actorContext.js';
import { appendAudit } from '../services/auditService.js';
import { resetLiveSandbox } from '../services/enterpriseSeed.js';

export function createSandboxSystemsRouter(db: ClonerDatabase): Router {
  const router = Router();

  // GET /api/sandbox-systems/state
  router.get('/state', async (_req, res, next) => {
    try {
      res.json(await db.getLiveSandboxState());
    } catch (err) {
      next(err);
    }
  });

  // POST /api/sandbox-systems/reset
  router.post('/reset', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'reset live sandbox systems');
      const state = await resetLiveSandbox(db);

      await appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'sandbox.reset',
        resourceType: 'sandbox',
        resourceId: 'meridian-bank-sandbox',
        summary: `Reset live Meridian Bank sandbox systems to clean UNRECONCILED baseline (${state.mails.length} inbox alerts, ${state.wires.length} Nostro wires, 0 compliance cases).`,
        outcome: 'success',
        metadata: {
          mailsCount: state.mails.length,
          wiresCount: state.wires.length,
          reconCount: state.reconEntries.length,
          complianceCount: state.complianceCases.length,
        },
      });

      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
