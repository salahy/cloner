import { Router } from 'express';
import { z } from 'zod';
import type { ExportBundle } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { analyzeRecordingSession } from '../services/workflowAnalyzer.js';
import { synthesizeAgentFromSession } from '../services/agentSynthesizer.js';
import { decideRunApproval, startAgentRun } from '../services/agentRunner.js';
import { exportAgentSpec } from '../services/exporter.js';

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

const synthesizeSchema = z.object({
  customName: z.string().trim().max(120).optional(),
  customNotes: z.string().max(4000).optional(),
});

const runAgentSchema = z.object({
  mode: z.enum(['dry_run', 'live']).default('dry_run'),
  inputs: z.record(z.unknown()).default({}),
});

const approveRunSchema = z.object({
  approved: z.boolean(),
  note: z.string().max(2000).optional(),
});

const VALID_EXPORT_FORMATS = new Set<ExportBundle['format']>([
  'json',
  'node_script',
  'mcp_tool',
  'prompt_spec',
  'sop_markdown',
]);

export function createAgentsRouter(db: ClonerDatabase): Router {
  const router = Router();

  // POST /api/agents/synthesize/:sessionId
  router.post('/synthesize/:sessionId', async (req, res, next) => {
    try {
      const sessionId = paramStr(req.params.sessionId);
      const session = db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const parsed = synthesizeSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid synthesize options' });
        return;
      }

      const settings = db.getInternalSettings();
      let analysis = session.analysis;
      if (!analysis) {
        analysis = db.saveAnalysis(
          await analyzeRecordingSession(session, settings, db.uploadsDir)
        );
      }

      const questions = db.listQuestions(sessionId);
      const synthesized = await synthesizeAgentFromSession(
        session,
        analysis,
        questions,
        settings,
        parsed.data
      );

      // If this session already built an agent, bump version cleanly or create fresh agent
      const savedAgent = db.saveAgent(synthesized);
      const updatedSession = db.updateSession(sessionId, {
        agentId: savedAgent.id,
        stage: 'agent',
        status: 'agent_built',
      })!;

      res.status(201).json({ agent: savedAgent, session: updatedSession });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/agents
  router.get('/', (_req, res, next) => {
    try {
      res.json(db.listAgents());
    } catch (err) {
      next(err);
    }
  });

  // GET /api/agents/:agentId
  router.get('/:agentId', (req, res, next) => {
    try {
      const agent = db.getAgent(paramStr(req.params.agentId));
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(agent);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/agents/:agentId
  router.patch('/:agentId', (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      if (!req.body || typeof req.body !== 'object') {
        res.status(400).json({ error: 'Invalid agent update payload' });
        return;
      }
      const updated = db.updateAgent(agentId, req.body);
      if (!updated) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/agents/:agentId
  router.delete('/:agentId', (req, res, next) => {
    try {
      const deleted = db.deleteAgent(paramStr(req.params.agentId));
      if (!deleted) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/runs
  router.post('/:agentId/runs', async (req, res, next) => {
    try {
      const agent = db.getAgent(paramStr(req.params.agentId));
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      const parsed = runAgentSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid run payload' });
        return;
      }
      const settings = db.getInternalSettings();
      const run = await startAgentRun(db, agent, parsed.data, settings);
      res.status(201).json(run);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/agents/:agentId/runs
  router.get('/:agentId/runs', (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      if (!db.getAgent(agentId)) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(db.listAgentRuns(agentId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/runs/:runId/approve
  router.post('/:agentId/runs/:runId/approve', async (req, res, next) => {
    try {
      const agent = db.getAgent(paramStr(req.params.agentId));
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      const parsed = approveRunSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid approval payload' });
        return;
      }
      const runId = paramStr(req.params.runId);
      const settings = db.getInternalSettings();

      try {
        const updatedRun = await decideRunApproval(db, agent, runId, parsed.data, settings);
        res.json(updatedRun);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unable to process approval';
        const status = message.includes('not found') ? 404 : 400;
        res.status(status).json({ error: message });
      }
    } catch (err) {
      next(err);
    }
  });

  // GET /api/agents/:agentId/export?format=json|node_script|mcp_tool|prompt_spec|sop_markdown
  router.get('/:agentId/export', (req, res, next) => {
    try {
      const agent = db.getAgent(paramStr(req.params.agentId));
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      const rawFormat = typeof req.query.format === 'string' ? req.query.format : 'json';
      if (!VALID_EXPORT_FORMATS.has(rawFormat as ExportBundle['format'])) {
        res.status(400).json({
          error: `Invalid export format "${rawFormat}". Expected one of: json, node_script, mcp_tool, prompt_spec, sop_markdown`,
        });
        return;
      }
      const bundle = exportAgentSpec(agent, rawFormat as ExportBundle['format']);
      res.json(bundle);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
