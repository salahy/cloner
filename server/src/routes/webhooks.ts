import { Router, type Request } from 'express';
import type { ClonerDatabase } from '../db/database.js';
import { HttpError } from '../services/agentRunner.js';
import { verifyAndTriggerWebhook } from '../services/triggerEngine.js';

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

type RequestWithRawBody = Request & { rawBody?: Buffer };

export function createWebhooksRouter(db: ClonerDatabase): Router {
  const router = Router();

  // POST /api/webhooks/:agentId (Signed HMAC-SHA256 inbound webhook receiver)
  router.post('/:agentId', async (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      const rawReq = req as RequestWithRawBody;
      const rawBody =
        rawReq.rawBody !== undefined
          ? rawReq.rawBody
          : typeof req.body === 'string'
            ? req.body
            : JSON.stringify(req.body ?? {});

      const parsedBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};

      const signature =
        req.header('X-Echoform-Signature')?.trim() ??
        req.header('X-Hub-Signature-256')?.trim();
      const timestampHeader = req.header('X-Echoform-Timestamp')?.trim();

      try {
        const result = await verifyAndTriggerWebhook(
          db,
          agentId,
          rawBody,
          parsedBody,
          signature,
          timestampHeader
        );
        res.status(201).json({
          ok: true,
          run: result.run,
          verifiedSignature: result.verifiedSignature,
        });
      } catch (err) {
        if (err instanceof HttpError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }
    } catch (err) {
      next(err);
    }
  });

  return router;
}
