import { Router } from 'express';
import { z } from 'zod';
import type { DesktopWorkerJob } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { forbidAuditorRole, resolveVerifiedActor } from '../services/actorContext.js';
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

export function createWorkerRouter(db: ClonerDatabase): Router {
  const router = Router();

  // GET /api/worker/jobs?status=queued|claimed|completed|failed&runId=...
  router.get('/jobs', (req, res, next) => {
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

      res.json(db.listWorkerJobs({ status, runId }));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/worker/jobs/:id/claim
  router.post('/jobs/:id/claim', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'claim desktop worker jobs');

      const id = paramStr(req.params.id);
      const parsed = claimSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'workerId is required' });
        return;
      }

      const result = db.claimWorkerJob(id, parsed.data.workerId, parsed.data.leaseMs);
      if (result.outcome === 'not_found') {
        res.status(404).json({ error: 'Worker job not found' });
        return;
      }
      if (result.outcome === 'conflict') {
        res.status(409).json({ error: result.reason, job: result.job });
        return;
      }

      const { job } = result;
      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'runtime',
        action: 'worker_job.claimed',
        resourceType: 'run',
        resourceId: job.runId,
        summary: `Desktop/VDI worker "${parsed.data.workerId}" claimed job ${job.id} (${job.targetApp}).`,
        outcome: 'success',
        metadata: { jobId: job.id, workerId: parsed.data.workerId, targetApp: job.targetApp },
      });

      res.json(job);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/worker/jobs/:id/heartbeat
  router.post('/jobs/:id/heartbeat', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'renew desktop worker job leases');

      const id = paramStr(req.params.id);
      const parsed = claimSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'workerId is required' });
        return;
      }

      const result = db.heartbeatWorkerJob(id, parsed.data.workerId, parsed.data.leaseMs);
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
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'submit desktop worker job results');

      const id = paramStr(req.params.id);
      const parsed = resultSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res
          .status(400)
          .json({ error: parsed.error.issues[0]?.message ?? 'Invalid worker result payload' });
        return;
      }

      const result = db.completeWorkerJob(id, parsed.data);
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
        appendAudit(db, {
          actorId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          appSource: 'runtime',
          action: 'worker_job.completed',
          resourceType: 'run',
          resourceId: job.runId,
          summary: `Desktop/VDI worker "${job.workerId}" reported ${job.status.toUpperCase()} for job ${job.id} (${job.targetApp}).`,
          outcome: job.status === 'completed' ? 'success' : 'warning',
          metadata: { jobId: job.id, workerId: job.workerId, status: job.status },
        });

        // Resume any AgentRun waiting on this desktop worker job
        await resumeRunFromWorkerJob(db, job, db.getInternalSettings(), actor);
      }

      res.json(job);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

