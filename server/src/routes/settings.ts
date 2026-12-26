import { Router } from 'express';
import { z } from 'zod';
import type { ClonerDatabase } from '../db/database.js';
import {
  forbidAuditorRole,
  requireAdminRole,
  resolveVerifiedActor,
} from '../services/actorContext.js';
import { appendAudit } from '../services/auditService.js';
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
  smtpHost: z
    .string()
    .max(240)
    .refine((v) => v === '' || !/[\s\r\n]/.test(v), 'SMTP host must not contain whitespace or control characters')
    .optional(),
  smtpPort: z.number().int().min(1).max(65535).optional(),
  smtpUser: z.string().max(240).optional(),
  smtpPass: z.string().max(400).optional(),
  smtpFrom: z.string().max(240).optional(),
});

const SECRET_SETTINGS_KEYS = new Set([
  'geminiApiKey',
  'openaiApiKey',
  'anthropicApiKey',
  'smtpPass',
  'smtpUser',
]);

export function createSettingsRouter(db: ClonerDatabase): Router {
  const router = Router();

  router.get('/', async (_req, res, next) => {
    try {
      res.json(await db.getPublicSettings());
    } catch (err) {
      next(err);
    }
  });

  router.patch('/', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await requireAdminRole(actor, db, 'modify platform provider and SMTP settings');

      const parsed = updateSettingsSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid settings payload' });
        return;
      }

      const before = await db.getPublicSettings();
      const updated = await db.updateSettings(parsed.data);

      const redactedDiff: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(parsed.data)) {
        if (value === undefined) continue;
        if (SECRET_SETTINGS_KEYS.has(key)) {
          const isCleared = typeof value === 'string' && value.trim().length === 0;
          redactedDiff[key] = isCleared ? '<redacted:cleared>' : '<redacted:updated>';
        } else {
          const prevVal = (before as unknown as Record<string, unknown>)[key];
          const nextVal = (updated as unknown as Record<string, unknown>)[key];
          if (prevVal !== nextVal) {
            redactedDiff[key] = { from: prevVal ?? null, to: nextVal ?? null };
          }
        }
      }

      const changedKeys = Object.keys(redactedDiff);
      await appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'settings.updated',
        resourceType: 'security',
        resourceId: 'platform_settings',
        summary:
          changedKeys.length > 0
            ? `Admin ${actor.name} updated platform settings (${changedKeys.join(', ')}).`
            : `Admin ${actor.name} saved platform settings (no effective field changes).`,
        outcome: 'success',
        metadata: { changedFields: redactedDiff },
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  router.post('/test-provider', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'test AI provider connectivity');

      const settings = await db.getInternalSettings();
      const result = await testProviderConnection(settings);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
