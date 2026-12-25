import { Router } from 'express';
import { z } from 'zod';
import type { ExportBundle } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { forbidAuditorRole, resolveVerifiedActor } from '../services/actorContext.js';
import { appendAudit } from '../services/auditService.js';
import { analyzeRecordingSession } from '../services/workflowAnalyzer.js';
import { synthesizeAgentFromSession } from '../services/agentSynthesizer.js';
import { decideRunApproval, HttpError, startAgentRun } from '../services/agentRunner.js';
import { generateWebhookSecret, signWebhookPayload } from '../services/cryptoService.js';
import { exportAgentSpec } from '../services/exporter.js';
import { addKnowledgeDocument, chatWithAgent } from '../services/knowledgeService.js';
import {
  fireScheduledAgentNow,
  verifyAndTriggerWebhook,
} from '../services/triggerEngine.js';
import {
  AGENT_ARCHETYPE_CATALOG,
  createUniversalAgent,
} from '../services/universalAgentCatalog.js';

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

const synthesizeSchema = z.object({
  customName: z.string().trim().max(120).optional(),
  customNotes: z.string().max(4000).optional(),
});

const createUniversalAgentSchema = z.object({
  archetype: z.enum([
    'workflow_ops',
    'autonomous_react',
    'conversational_rag',
    'browser_web',
    'desktop_rpa',
    'data_analyst',
    'mcp_specialist',
    'multi_agent_supervisor',
  ]),
  name: z.string().trim().min(2).max(120).optional(),
  description: z.string().trim().max(2000).optional(),
  targetPlatform: z.enum(['desktop', 'mobile', 'web', 'cross-platform']).optional(),
  delegateAgentId: z.string().trim().max(120).optional(),
});

const updateAgentSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    tagline: z.string().trim().max(300).optional(),
    description: z.string().max(4000).optional(),
    status: z.enum(['draft', 'active', 'paused']).optional(),
    persona: z
      .object({
        role: z.string().max(200).optional(),
        tone: z.string().max(200).optional(),
        communicationStyle: z.string().max(500).optional(),
      })
      .strict()
      .optional(),
    systemPrompt: z.string().max(20_000).optional(),
    trigger: z
      .object({
        type: z
          .enum(['manual', 'schedule', 'email_received', 'webhook', 'app_event', 'file_watch'])
          .optional(),
        description: z.string().max(1000).optional(),
        cronExpression: z.string().max(120).optional(),
        enabled: z.boolean().optional(),
      })
      .strict()
      .optional(),
    inputs: z.array(z.record(z.string(), z.unknown())).optional(),
    tools: z.array(z.record(z.string(), z.unknown())).optional(),
    blueprint: z.array(z.record(z.string(), z.unknown())).optional(),
    guardrails: z.array(z.string().max(2000)).optional(),
    edgeCaseRules: z
      .array(
        z
          .object({
            condition: z.string().max(1000),
            action: z.string().max(2000),
          })
          .strict()
      )
      .optional(),
    successCriteria: z.array(z.string().max(2000)).optional(),
  })
  .strict();

const promoteAgentSchema = z.object({
  targetEnvironment: z.enum(['draft', 'staging', 'production']),
});

const runAgentSchema = z.object({
  mode: z.enum(['dry_run', 'live']).default('dry_run'),
  inputs: z.record(z.string(), z.unknown()).default({}),
});

const approveRunSchema = z.object({
  approved: z.boolean(),
  note: z.string().max(2000).optional(),
  approverRole: z.enum(['maker', 'checker', 'admin', 'auditor']).optional(),
  approverName: z.string().trim().max(120).optional(),
});

const addKnowledgeSchema = z.object({
  title: z.string().trim().min(2).max(180),
  sourceType: z.enum(['sop', 'policy', 'csv', 'markdown', 'notes']).default('sop'),
  content: z.string().trim().min(5).max(200_000),
});

const upsertMemorySchema = z.object({
  key: z.string().trim().min(1).max(120),
  value: z.string().trim().min(1).max(4000),
  kind: z.enum(['fact', 'preference', 'episodic', 'rule']).default('fact'),
});

const chatMessageSchema = z.object({
  message: z.string().trim().min(1).max(8000),
  allowRunTrigger: z.boolean().optional(),
});

const configureWebhookSchema = z.object({
  enabled: z.boolean().optional(),
  rotateSecret: z.boolean().optional(),
});

const testWebhookSchema = z.object({
  mode: z.enum(['dry_run', 'live']).optional(),
  body: z.record(z.string(), z.unknown()).default({}),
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

  // ==================== STATIC ROUTES (registered BEFORE /:agentId) ====================

  // GET /api/agents/approvals/pending
  router.get('/approvals/pending', (_req, res, next) => {
    try {
      res.json(db.listPendingApprovals());
    } catch (err) {
      next(err);
    }
  });

  // GET /api/agents/templates/catalog
  router.get('/templates/catalog', (_req, res) => {
    res.json(AGENT_ARCHETYPE_CATALOG);
  });

  // POST /api/agents/create-universal
  router.post('/create-universal', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'create agents');

      const parsed = createUniversalAgentSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid universal agent payload',
        });
        return;
      }

      const created = createUniversalAgent(db, parsed.data, actor);
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/synthesize/:sessionId
  router.post('/synthesize/:sessionId', async (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'synthesize agents');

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
      const connectors = db.listConnectors();
      const synthesized = await synthesizeAgentFromSession(
        session,
        analysis,
        questions,
        settings,
        parsed.data,
        connectors,
        actor
      );

      const savedAgent = db.saveAgent(synthesized);
      const updatedSession = db.updateSession(sessionId, {
        agentId: savedAgent.id,
        stage: 'agent',
        status: 'agent_built',
      })!;

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'workforce',
        action: 'agent.synthesized',
        resourceType: 'agent',
        resourceId: savedAgent.id,
        summary: `Forged AI Agent "${savedAgent.name}" (${savedAgent.codename}) in ${savedAgent.environment} with ${savedAgent.blueprint.length} blueprint step(s) bound to enterprise connectors.`,
        outcome: 'success',
        metadata: {
          sessionId,
          codename: savedAgent.codename,
          environment: savedAgent.environment,
          stepCount: savedAgent.blueprint.length,
          boundConnectors: savedAgent.tools.map((t) => t.connectorId).filter(Boolean),
        },
      });

      res.status(201).json({ agent: savedAgent, session: updatedSession });
    } catch (err) {
      next(err);
    }
  });

  // ==================== AGENT CRUD & LIFECYCLE ====================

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

  // PATCH /api/agents/:agentId (strictly excludes environment/approvedBy/createdBy/id)
  router.patch('/:agentId', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'update agent definitions');

      const agentId = paramStr(req.params.agentId);
      const parsed = updateAgentSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error:
            parsed.error.issues[0]?.message ??
            'Invalid agent update payload (protected lifecycle fields cannot be modified via PATCH)',
        });
        return;
      }

      const updated = db.updateAgent(
        agentId,
        parsed.data as unknown as Partial<import('@cloner/shared').AgentSpec>
      );
      if (!updated) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/promote
  router.post('/:agentId/promote', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'promote agents across lifecycle environments');

      const agentId = paramStr(req.params.agentId);
      const agent = db.getAgent(agentId);
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }

      const parsed = promoteAgentSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid targetEnvironment',
        });
        return;
      }

      const targetEnv = parsed.data.targetEnvironment;
      const securityConfig = db.getSecurityConfig();
      const promoPolicy = db.getPolicy('pol_prod_promotion');

      // Enforce Four-Eyes Separation of Duties when promoting to Production
      if (
        targetEnv === 'production' &&
        (securityConfig.fourEyesEnforced || promoPolicy?.requireFourEyes)
      ) {
        const forbiddenRole = actor.role === 'maker' || actor.role === 'auditor';
        const isSelfPromotion =
          Boolean(agent.createdBy) && actor.name === agent.createdBy && actor.role !== 'admin';

        if (forbiddenRole || isSelfPromotion) {
          const msg = `Four-Eyes Promotion Gate: ${actor.name} (${actor.role}) cannot promote "${agent.name}" to Production. Switch to an independent Checker or Admin to approve production release.`;
          appendAudit(db, {
            actorId: actor.id,
            actorName: actor.name,
            actorRole: actor.role,
            appSource: 'workforce',
            action: 'agent.promotion_blocked',
            resourceType: 'agent',
            resourceId: agent.id,
            summary: msg,
            outcome: 'blocked',
            metadata: {
              fromEnvironment: agent.environment,
              targetEnvironment: targetEnv,
              createdBy: agent.createdBy,
            },
          });
          res.status(403).json({ error: msg });
          return;
        }
      }

      const previousEnv = agent.environment;
      const updated = db.updateAgent(agentId, {
        environment: targetEnv,
        approvedBy: targetEnv === 'production' ? actor.name : agent.approvedBy,
      })!;

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'workforce',
        action: 'agent.promoted',
        resourceType: 'agent',
        resourceId: updated.id,
        summary: `Promoted "${updated.name}" from ${previousEnv.toUpperCase()} → ${targetEnv.toUpperCase()} (approved by ${actor.name}, ${actor.role}).`,
        outcome: 'success',
        metadata: {
          fromEnvironment: previousEnv,
          targetEnvironment: targetEnv,
          version: updated.version,
        },
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/agents/:agentId
  router.delete('/:agentId', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'delete agents');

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

  // ==================== EXECUTION, APPROVALS & EXPORT ====================

  // POST /api/agents/:agentId/runs
  router.post('/:agentId/runs', async (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'execute agent runs');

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
      const run = await startAgentRun(db, agent, parsed.data, settings, actor);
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
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'approve or reject dual-control checkpoints');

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
        const updatedRun = await decideRunApproval(db, agent, runId, parsed.data, settings, actor);
        res.json(updatedRun);
      } catch (err) {
        if (err instanceof HttpError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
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

  // ==================== KNOWLEDGE BASE (RAG) ====================

  // GET /api/agents/:agentId/knowledge
  router.get('/:agentId/knowledge', (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      if (!db.getAgent(agentId)) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(db.listKnowledgeDocs(agentId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/knowledge
  router.post('/:agentId/knowledge', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'add knowledge documents');

      const agentId = paramStr(req.params.agentId);
      if (!db.getAgent(agentId)) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      const parsed = addKnowledgeSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid knowledge document payload',
        });
        return;
      }
      const doc = addKnowledgeDocument(db, agentId, parsed.data, actor);
      res.status(201).json(doc);
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/agents/:agentId/knowledge/:docId
  router.delete('/:agentId/knowledge/:docId', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'delete knowledge documents');

      const agentId = paramStr(req.params.agentId);
      const docId = paramStr(req.params.docId);
      if (!db.deleteKnowledgeDoc(agentId, docId)) {
        res.status(404).json({ error: 'Knowledge document not found' });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // ==================== LONG-TERM MEMORY ====================

  // GET /api/agents/:agentId/memory
  router.get('/:agentId/memory', (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      if (!db.getAgent(agentId)) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(db.listAgentMemories(agentId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/memory
  router.post('/:agentId/memory', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'update agent memory');

      const agentId = paramStr(req.params.agentId);
      const agent = db.getAgent(agentId);
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      const parsed = upsertMemorySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid memory payload',
        });
        return;
      }
      const item = db.upsertAgentMemory({
        agentId,
        key: parsed.data.key,
        value: parsed.data.value,
        kind: parsed.data.kind,
        updatedBy: actor.name,
      });

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'workforce',
        action: 'memory.upserted',
        resourceType: 'agent',
        resourceId: agentId,
        summary: `Updated long-term memory "${item.key}" (${item.kind}) on "${agent.name}".`,
        outcome: 'success',
        metadata: { key: item.key, kind: item.kind },
      });

      res.status(201).json(item);
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/agents/:agentId/memory/:memoryId
  router.delete('/:agentId/memory/:memoryId', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'delete agent memory items');

      const agentId = paramStr(req.params.agentId);
      const memoryId = paramStr(req.params.memoryId);
      if (!db.deleteAgentMemory(agentId, memoryId)) {
        res.status(404).json({ error: 'Memory item not found' });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // ==================== CONVERSATIONAL AGENT CHAT ====================

  // GET /api/agents/:agentId/chat
  router.get('/:agentId/chat', (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      if (!db.getAgent(agentId)) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(db.listChatMessages(agentId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/chat
  router.post('/:agentId/chat', async (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'send agent chat messages');

      const agentId = paramStr(req.params.agentId);
      const agent = db.getAgent(agentId);
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      const parsed = chatMessageSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Message text is required',
        });
        return;
      }

      const settings = db.getInternalSettings();
      const result = await chatWithAgent(
        db,
        agent,
        parsed.data.message,
        parsed.data.allowRunTrigger ?? true,
        actor,
        (inputs) => startAgentRun(db, agent, { mode: 'dry_run', inputs }, settings, actor)
      );

      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/agents/:agentId/chat
  router.delete('/:agentId/chat', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'clear agent chat history');

      const agentId = paramStr(req.params.agentId);
      if (!db.getAgent(agentId)) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      db.clearChatHistory(agentId);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // ==================== SIGNED WEBHOOKS & MANUAL CRON TRIGGER ====================

  // GET /api/agents/:agentId/webhook
  router.get('/:agentId/webhook', (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      if (!db.getAgent(agentId)) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(db.getWebhookConfig(agentId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/webhook
  router.post('/:agentId/webhook', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'configure agent webhooks');

      const agentId = paramStr(req.params.agentId);
      const agent = db.getAgent(agentId);
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      const parsed = configureWebhookSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid webhook configuration payload',
        });
        return;
      }

      const current = db.getWebhookConfig(agentId);
      const shouldGenerateSecret =
        parsed.data.rotateSecret === true ||
        (parsed.data.enabled === true && !current.hasSecret);

      const plainSecret = shouldGenerateSecret ? generateWebhookSecret() : undefined;
      const updated = db.upsertWebhookConfig(agentId, {
        enabled: parsed.data.enabled,
        plainSecret,
      });

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'workforce',
        action: 'webhook.configured',
        resourceType: 'agent',
        resourceId: agentId,
        summary: `Configured HMAC-SHA256 webhook for "${agent.name}" (enabled=${updated.enabled}${
          plainSecret ? ', rotated AES-256-GCM signing secret' : ''
        }).`,
        outcome: 'success',
        metadata: { enabled: updated.enabled, rotatedSecret: Boolean(plainSecret) },
      });

      res.json(plainSecret ? { ...updated, plainSecret } : updated);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/webhook/test
  router.post('/:agentId/webhook/test', async (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'fire webhook test events');

      const agentId = paramStr(req.params.agentId);
      const agent = db.getAgent(agentId);
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }

      const parsed = testWebhookSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid webhook test payload',
        });
        return;
      }

      const config = db.getWebhookConfig(agentId);
      const secret = db.getWebhookSecretDecrypted(agentId);
      if (!config.enabled || !secret) {
        res.status(400).json({
          error: 'Enable this agent webhook and generate an HMAC signing secret before sending a test event.',
        });
        return;
      }

      const tsSec = String(Math.floor(Date.now() / 1000));
      const payloadObj: Record<string, unknown> = {
        mode: parsed.data.mode ?? 'dry_run',
        inputs: parsed.data.body ?? {},
        testTimestamp: Date.now(),
      };
      const rawJson = JSON.stringify(payloadObj);
      const signature = signWebhookPayload(secret, rawJson);

      try {
        const result = await verifyAndTriggerWebhook(
          db,
          agentId,
          rawJson,
          payloadObj,
          signature,
          tsSec
        );
        res.json(result);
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

  // POST /api/agents/:agentId/trigger-now
  router.post('/:agentId/trigger-now', async (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'trigger scheduled agent runs');

      const agent = db.getAgent(paramStr(req.params.agentId));
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      const run = await fireScheduledAgentNow(db, agent, actor);
      res.status(201).json(run);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
