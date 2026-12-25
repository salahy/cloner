import { Router } from 'express';
import { z } from 'zod';
import type { ClonerDatabase } from '../db/database.js';
import {
  forbidAuditorRole,
  requireAdminRole,
  resolveVerifiedActor,
} from '../services/actorContext.js';
import { testProviderConnection } from '../services/aiProviders.js';

const updateSettingsSchema = z.object({
  activeProvider: z.enum(['local', 'gemini', 'openai', 'anthropic']).optional(),
  privacyMode: z.enum(['local_only', 'redacted_cloud', 'standard_cloud']).optional(),
  geminiApiKey: z.string().max(400).optional(),
  openaiApiKey: z.string().max(400).optional(),
  anthropicApiKey: z.string().max(400).optional(),
  geminiModel: z.string().max(120).optional(),
  openaiModel: z.string().max(120).optional(),
  anthropicModel: z.string().max(120).optional(),
  captureKeyframeIntervalSec: z.number().int().min(1).max(60).optional(),
  speechLanguage: z.string().max(24).optional(),
  smtpHost: z.string().max(240).optional(),
  smtpPort: z.number().int().min(1).max(65535).optional(),
  smtpUser: z.string().max(240).optional(),
  smtpPass: z.string().max(400).optional(),
  smtpFrom: z.string().max(240).optional(),
});

export function createSettingsRouter(db: ClonerDatabase): Router {
  const router = Router();

  router.get('/', (_req, res, next) => {
    try {
      res.json(db.getPublicSettings());
    } catch (err) {
      next(err);
    }
  });

  router.patch('/', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      requireAdminRole(actor, db, 'modify platform provider and SMTP settings');

      const parsed = updateSettingsSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid settings payload' });
        return;
      }
      const updated = db.updateSettings(parsed.data);
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  router.post('/test-provider', async (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'test AI provider connectivity');

      const settings = db.getInternalSettings();
      const result = await testProviderConnection(settings);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
