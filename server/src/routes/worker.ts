import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { DesktopWorkerJob, WorkerTokenSummary } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import {
  extractWorkerTokenFromRequest,
  forbidAuditorRole,
  getAuthMode,
  resolveVerifiedActor,
  type ActorContext,
  type WorkerAuthenticatedRequest,
} from '../services/actorContext.js';
import { resumeRunFromWorkerJob } from '../services/agentRunner.js';
import { appendAudit } from '../services/auditService.js';

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

const claimSchema = z.object({
  workerId: z.string().trim().min(1).max(120),
  leaseMs: z.number().int().min(1_000).max(600_000).optional(),
});

const resultSchema = z.object({
  status: z.enum(['completed', 'failed']),
  output: z.string().max(20_000).optional(),
  workerId: z.string().trim().min(1, 'workerId is required to submit a job result').max(120),
});

interface WorkerAuthResolution {
  actor: ActorContext;
  workerToken?: WorkerTokenSummary;
}

async function resolveWorkerMutationIdentity(
  req: Request,
  res: Response,
  db: ClonerDatabase,
  actionDesc: string
): Promise<WorkerAuthResolution | null> {
  let workerToken = (req as WorkerAuthenticatedRequest).workerToken;
  if (!workerToken) {
    const rawToken = extractWorkerTokenFromRequest(req);
    if (rawToken) {
      const verified = await db.verifyWorkerToken(rawToken);
      if (!verified || !verified.scopes.some((s) => s === 'worker:jobs' || s === '*')) {
        res.status(401).json({ error: 'Invalid, expired, or revoked worker API token.' });
        return null;
      }
      workerToken = verified;
      (req as WorkerAuthenticatedRequest).workerToken = verified;
    }
  }

  if (workerToken) {
    return {
      workerToken,
      actor: {
        id: `wktok_${workerToken.id}`,
        name: `Worker Token "${workerToken.name}"`,
        role: 'maker',
        authenticated: true,
        authSource: 'worker_token',
      },
    };
  }

  const actor = await resolveVerifiedActor(req, db);
  const authMode = getAuthMode();
  const allowCookieWorkerAuth =
    process.env.ECHOFORM_ALLOW_COOKIE_WORKER_AUTH?.trim().toLowerCase() === 'true';

  if (authMode === 'enforced' && !allowCookieWorkerAuth) {
    const status = actor.authenticated ? 403 : 401;
    const msg =
      'Dedicated worker API token required to mutate desktop worker jobs in enforced mode. Provide Authorization: Bearer efw_... or X-Echoform-Worker-Token (or explicitly set ECHOFORM_ALLOW_COOKIE_WORKER_AUTH=true).';
    await appendAudit(db, {
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      appSource: 'runtime',
      action: 'worker_job.token_required_blocked',
      resourceType: 'security',
      resourceId: req.path.slice(0, 80),
      summary: msg,
      outcome: 'blocked',
      metadata: { path: req.path, authSource: actor.authSource ?? 'unknown' },
    });
    res.status(status).json({ error: msg });
    return null;
  }

  await forbidAuditorRole(actor, db, actionDesc);
  return { actor };
}

async function enforceWorkerIdPrefix(
  res: Response,
  db: ClonerDatabase,
  auth: WorkerAuthResolution,
  workerId: string
): Promise<boolean> {
  const prefix = auth.workerToken?.workerIdPrefix;
  if (!prefix) return true;
  if (workerId.startsWith(prefix)) return true;

  const msg = `Worker token "${auth.workerToken!.name}" is restricted to workerId prefix "${prefix}" (received "${workerId}").`;
  await appendAudit(db, {
    actorId: auth.actor.id,
    actorName: auth.actor.name,
    actorRole: auth.actor.role,
    appSource: 'runtime',
    action: 'worker_token.prefix_mismatch_blocked',
    resourceType: 'security',
    resourceId: auth.workerToken!.id,
    summary: msg,
    outcome: 'blocked',
    metadata: {
      tokenId: auth.workerToken!.id,
      requiredPrefix: prefix,
      attemptedWorkerId: workerId,
    },
  });
  res.status(403).json({ error: msg });
  return false;
}

export function createWorkerRouter(db: ClonerDatabase): Router {
  const router = Router();

  // GET /api/worker/jobs?status=queued|claimed|completed|failed&runId=...
  // Readable by either authenticated users (Replay UI) OR a valid worker API token.
  router.get('/jobs', async (req, res, next) => {
    try {
      const rawStatus = typeof req.query.status === 'string' ? req.query.status : undefined;
      const validStatuses = new Set(['queued', 'claimed', 'completed', 'failed']);
      const status =
        rawStatus && validStatuses.has(rawStatus)
          ? (rawStatus as DesktopWorkerJob['status'])
          : undefined;
      const runId =
        typeof req.query.runId === 'string' && req.query.runId.trim().length > 0
          ? req.query.runId.trim()
          : undefined;

      res.json(await db.listWorkerJobs({ status, runId }));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/worker/jobs/:id/claim
  router.post('/jobs/:id/claim', async (req, res, next) => {
    try {
      const auth = await resolveWorkerMutationIdentity(req, res, db, 'claim desktop worker jobs');
      if (!auth) return;

      const id = paramStr(req.params.id);
      const parsed = claimSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'workerId is required' });
        return;
      }

      if (!(await enforceWorkerIdPrefix(res, db, auth, parsed.data.workerId))) {
        return;
      }

      const result = await db.claimWorkerJob(id, parsed.data.workerId, parsed.data.leaseMs);
      if (result.outcome === 'not_found') {
        res.status(404).json({ error: 'Worker job not found' });
        return;
      }
      if (result.outcome === 'conflict') {
        res.status(409).json({ error: result.reason, job: result.job });
        return;
      }

      const { job } = result;
      await appendAudit(db, {
        actorId: auth.actor.id,
        actorName: auth.actor.name,
        actorRole: auth.actor.role,
        appSource: 'runtime',
        action: 'worker_job.claimed',
        resourceType: 'run',
        resourceId: job.runId,
        summary: `Desktop/VDI worker "${parsed.data.workerId}" claimed job ${job.id} (${job.targetApp}).`,
        outcome: 'success',
        metadata: {
          jobId: job.id,
          workerId: parsed.data.workerId,
          targetApp: job.targetApp,
          workerTokenId: auth.workerToken?.id,
        },
      });

      res.json(job);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/worker/jobs/:id/heartbeat
  router.post('/jobs/:id/heartbeat', async (req, res, next) => {
    try {
      const auth = await resolveWorkerMutationIdentity(
        req,
        res,
        db,
        'renew desktop worker job leases'
      );
      if (!auth) return;

      const id = paramStr(req.params.id);
      const parsed = claimSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'workerId is required' });
        return;
      }

      if (!(await enforceWorkerIdPrefix(res, db, auth, parsed.data.workerId))) {
        return;
      }

      const result = await db.heartbeatWorkerJob(id, parsed.data.workerId, parsed.data.leaseMs);
      if (result.outcome === 'not_found') {
        res.status(404).json({ error: 'Worker job not found' });
        return;
      }
      if (result.outcome === 'conflict') {
        res.status(409).json({ error: result.reason, job: result.job });
        return;
      }

      res.json(result.job);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/worker/jobs/:id/result
  router.post('/jobs/:id/result', async (req, res, next) => {
    try {
      const auth = await resolveWorkerMutationIdentity(
        req,
        res,
        db,
        'submit desktop worker job results'
      );
      if (!auth) return;

      const id = paramStr(req.params.id);
      const parsed = resultSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res
          .status(400)
          .json({ error: parsed.error.issues[0]?.message ?? 'Invalid worker result payload' });
        return;
      }

      if (!(await enforceWorkerIdPrefix(res, db, auth, parsed.data.workerId))) {
        return;
      }

      const result = await db.completeWorkerJob(id, parsed.data);
      if (result.outcome === 'not_found') {
        res.status(404).json({ error: 'Worker job not found' });
        return;
      }
      if (result.outcome === 'conflict') {
        res.status(409).json({ error: result.reason, job: result.job });
        return;
      }

      const { job, idempotent } = result;

      if (!idempotent) {
        await appendAudit(db, {
          actorId: auth.actor.id,
          actorName: auth.actor.name,
          actorRole: auth.actor.role,
          appSource: 'runtime',
          action: 'worker_job.completed',
          resourceType: 'run',
          resourceId: job.runId,
          summary: `Desktop/VDI worker "${job.workerId}" reported ${job.status.toUpperCase()} for job ${job.id} (${job.targetApp}).`,
          outcome: job.status === 'completed' ? 'success' : 'warning',
          metadata: {
            jobId: job.id,
            workerId: job.workerId,
            status: job.status,
            workerTokenId: auth.workerToken?.id,
          },
        });

        // Resume any AgentRun waiting on this desktop worker job
        await resumeRunFromWorkerJob(db, job, await db.getInternalSettings(), auth.actor);
      }

      res.json(job);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
