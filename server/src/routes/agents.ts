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
  buildSignedWebhookPayload,
  fireScheduledAgentNow,
  verifyAndTriggerWebhook,
} from '../services/triggerEngine.js';
import {
  AGENT_ARCHETYPE_CATALOG,
  createUniversalAgent,
} from '../services/universalAgentCatalog.js';
import { applyAgentCopilotEdit } from '../services/workflowCopilot.js';

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

const agentCapabilityEnum = z.enum([
  'email.read',
  'email.send',
  'browser.automate',
  'spreadsheet.ops',
  'http.request',
  'fs.read_write',
  'desktop.action',
  'mobile.action',
  'llm.reason',
  'notify.user',
  'schedule.cron',
  'mcp.call',
  'agent.delegate',
  'knowledge.search',
  'memory.ops',
  'code.transform',
]);

const blueprintStepSchema = z
  .object({
    id: z.string().trim().min(1).max(120),
    order: z.number().int().min(1).max(200),
    title: z.string().trim().min(1).max(240),
    description: z.string().max(4000).default(''),
    capability: agentCapabilityEnum,
    actionParams: z.record(z.string(), z.unknown()).default({}),
    condition: z.string().max(1000).optional(),
    requiresHumanApproval: z.boolean().default(false),
    approvalPrompt: z.string().max(1000).optional(),
    onError: z.enum(['retry', 'ask_human', 'skip', 'abort']).default('abort'),
    maxRetries: z.number().int().min(0).max(5).default(1),
    connectorId: z.string().max(120).optional(),
  })
  .strict();

const detectedVariableSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    label: z.string().trim().min(1).max(200),
    type: z.enum(['string', 'email', 'url', 'number', 'boolean', 'secret', 'file', 'list']),
    description: z.string().max(2000).default(''),
    exampleValue: z.string().max(2000).optional(),
    required: z.boolean().default(true),
    source: z.enum(['visual', 'voice', 'interview', 'inferred']).default('inferred'),
  })
  .strict();

const toolBindingSchema = z
  .object({
    id: z.string().trim().min(1).max(120),
    name: z.string().trim().min(1).max(200),
    capability: agentCapabilityEnum,
    description: z.string().max(2000).default(''),
    configSchema: z.record(z.string(), z.string()).default({}),
    requiresApproval: z.boolean().default(false),
    status: z
      .enum(['ready', 'needs_config', 'simulated', 'connector_bound', 'sandbox_live'])
      .default('ready'),
    connectorId: z.string().max(120).optional(),
  })
  .strict();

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
    inputs: z.array(detectedVariableSchema).max(50).optional(),
    tools: z.array(toolBindingSchema).max(50).optional(),
    blueprint: z.array(blueprintStepSchema).min(1).max(100).optional(),
    guardrails: z.array(z.string().max(2000)).max(50).optional(),
    edgeCaseRules: z
      .array(
        z
          .object({
            condition: z.string().max(1000),
            action: z.string().max(2000),
          })
          .strict()
      )
      .max(50)
      .optional(),
    successCriteria: z.array(z.string().max(2000)).max(50).optional(),
  })
  .strict();

const MATERIAL_PATCH_KEYS = [
  'blueprint',
  'tools',
  'inputs',
  'systemPrompt',
  'guardrails',
  'edgeCaseRules',
  'trigger',
] as const;

const promoteAgentSchema = z.object({
  targetEnvironment: z.enum(['draft', 'staging', 'production']),
});

const copilotEditSchema = z.object({
  instruction: z
    .string()
    .trim()
    .min(2, 'Copilot instruction must be at least 2 characters')
    .max(1500, 'Copilot instruction must be at most 1500 characters'),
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
  router.get('/approvals/pending', async (_req, res, next) => {
    try {
      res.json(await db.listPendingApprovals());
    } catch (err) {
      next(err);
    }
  });

  // GET /api/agents/templates/catalog
  router.get('/templates/catalog', (_req, res) => {
    res.json(AGENT_ARCHETYPE_CATALOG);
  });

  // POST /api/agents/create-universal
  router.post('/create-universal', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'create agents');

      const parsed = createUniversalAgentSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid universal agent payload',
        });
        return;
      }

      const created = await createUniversalAgent(db, parsed.data, actor);
      await db.setAgentCreatorId(created.id, actor.id);
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/synthesize/:sessionId
  router.post('/synthesize/:sessionId', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'synthesize agents');

      const sessionId = paramStr(req.params.sessionId);
      const session = await db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const parsed = synthesizeSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid synthesize options' });
        return;
      }

      const settings = await db.getInternalSettings();
      let analysis = session.analysis;
      if (!analysis) {
        analysis = await db.saveAnalysis(
          await analyzeRecordingSession(session, settings, db.uploadsDir)
        );
      }

      const [questions, connectors] = await Promise.all([
        db.listQuestions(sessionId),
        db.listConnectors(),
      ]);
      const synthesized = await synthesizeAgentFromSession(
        session,
        analysis,
        questions,
        settings,
        parsed.data,
        connectors,
        actor
      );

      const savedAgent = await db.saveAgent(synthesized);
      const updatedSession = (await db.updateSession(sessionId, {
        agentId: savedAgent.id,
        stage: 'agent',
        status: 'agent_built',
      }))!;

      await appendAudit(db, {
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
  router.get('/', async (_req, res, next) => {
    try {
      res.json(await db.listAgents());
    } catch (err) {
      next(err);
    }
  });

  // GET /api/agents/:agentId
  router.get('/:agentId', async (req, res, next) => {
    try {
      const agent = await db.getAgent(paramStr(req.params.agentId));
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(agent);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/agents/:agentId (strictly excludes environment/approvedBy/createdBy/id;
  // material edits demote staging/production agents back to draft and clear approvedBy)
  router.patch('/:agentId', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'update agent definitions');

      const agentId = paramStr(req.params.agentId);
      const existing = await db.getAgent(agentId);
      if (!existing) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }

      const parsed = updateAgentSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error:
            parsed.error.issues[0]?.message ??
            'Invalid agent update payload (protected lifecycle fields cannot be modified via PATCH)',
        });
        return;
      }

      const changedMaterialFields = MATERIAL_PATCH_KEYS.filter(
        (k) => parsed.data[k] !== undefined
      );
      const shouldDemote =
        changedMaterialFields.length > 0 && existing.environment !== 'draft';

      const patchPayload: Partial<import('@cloner/shared').AgentSpec> & { createdById?: string } = {
        ...(parsed.data as unknown as Partial<import('@cloner/shared').AgentSpec>),
        ...(shouldDemote
          ? {
              environment: 'draft',
              approvedBy: undefined,
              createdBy: actor.name,
              createdById: actor.id,
            }
          : {}),
      };

      const updated = await db.updateAgent(agentId, patchPayload);
      if (!updated) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }

      if (shouldDemote) {
        await appendAudit(db, {
          actorId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          appSource: 'workforce',
          action: 'agent.demoted_on_edit',
          resourceType: 'agent',
          resourceId: updated.id,
          summary: `Material edit (${changedMaterialFields.join(', ')}) by ${actor.name} reset "${updated.name}" from ${existing.environment.toUpperCase()} → DRAFT and cleared prior production approval.`,
          outcome: 'warning',
          metadata: {
            previousEnvironment: existing.environment,
            previousApprovedBy: existing.approvedBy,
            changedMaterialFields,
            version: updated.version,
          },
        });
      }

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/copilot-edit (Workflow Setup Copilot natural-language edit in Arabic/English)
  router.post('/:agentId/copilot-edit', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'edit agent blueprints with copilot');

      const agentId = paramStr(req.params.agentId);
      const existing = await db.getAgent(agentId);
      if (!existing) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }

      const parsed = copilotEditSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid copilot edit instruction',
        });
        return;
      }

      const [connectors, settings] = await Promise.all([
        db.listConnectors(),
        db.getInternalSettings(),
      ]);

      const editResult = await applyAgentCopilotEdit(
        existing,
        parsed.data.instruction,
        connectors,
        settings
      );

      const validatedBlueprint = z.array(blueprintStepSchema).min(1).max(100).safeParse(
        editResult.blueprint.map((step, idx) => ({
          ...step,
          order: idx + 1,
        }))
      );
      if (!validatedBlueprint.success) {
        res.status(400).json({
          error:
            validatedBlueprint.error.issues[0]?.message ??
            'Copilot produced an invalid blueprint step payload',
        });
        return;
      }

      const demotedToDraft = existing.environment !== 'draft';
      const patchPayload: Partial<import('@cloner/shared').AgentSpec> & { createdById?: string } = {
        blueprint: validatedBlueprint.data,
        ...(editResult.tools ? { tools: editResult.tools } : {}),
        ...(demotedToDraft
          ? {
              environment: 'draft',
              approvedBy: undefined,
              createdBy: actor.name,
              createdById: actor.id,
            }
          : {}),
      };

      const updated = await db.updateAgent(agentId, patchPayload);
      if (!updated) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }

      await appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'workforce',
        action: 'agent.copilot_edited',
        resourceType: 'agent',
        resourceId: updated.id,
        summary: demotedToDraft
          ? `Workflow Copilot edited "${updated.name}" (${editResult.summary}) — reset ${existing.environment.toUpperCase()} → DRAFT and cleared prior production approval.`
          : `Workflow Copilot edited "${updated.name}": ${editResult.summary}`,
        outcome: demotedToDraft ? 'warning' : 'success',
        metadata: {
          instruction: parsed.data.instruction.slice(0, 300),
          stepCount: updated.blueprint.length,
          changedStepId: editResult.changedStepId,
          demotedToDraft,
          previousEnvironment: existing.environment,
          previousApprovedBy: existing.approvedBy,
          version: updated.version,
        },
      });

      res.json({
        agent: updated,
        summary: editResult.summary,
        ...(editResult.changedStepId ? { changedStepId: editResult.changedStepId } : {}),
        demotedToDraft,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/promote
  router.post('/:agentId/promote', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'promote agents across lifecycle environments');

      const agentId = paramStr(req.params.agentId);
      const agent = await db.getAgent(agentId);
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
      const [securityConfig, promoPolicy] = await Promise.all([
        db.getSecurityConfig(),
        db.getPolicy('pol_prod_promotion'),
      ]);
      const requireFourEyes =
        securityConfig.fourEyesEnforced ||
        Boolean(promoPolicy?.enabled && promoPolicy.requireFourEyes);

      // Enforce Four-Eyes Separation of Duties when promoting to Production (ID-based, NO admin self-promotion exemption)
      if (targetEnv === 'production' && requireFourEyes) {
        const forbiddenRole = actor.role === 'maker' || actor.role === 'auditor';
        const createdById = await db.getAgentCreatedById(agentId);
        const isSelfPromotion = createdById
          ? actor.id === createdById
          : Boolean(agent.createdBy) && actor.name === agent.createdBy;

        if (forbiddenRole || isSelfPromotion) {
          const msg = `Four-Eyes Promotion Gate: ${actor.name} (${actor.role}) cannot promote "${agent.name}" to Production. Switch to an independent Checker or Admin to approve production release.`;
          await appendAudit(db, {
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
              createdById,
              attemptedById: actor.id,
            },
          });
          res.status(403).json({ error: msg });
          return;
        }
      }

      const previousEnv = agent.environment;
      const updated = (await db.updateAgent(agentId, {
        environment: targetEnv,
        approvedBy: targetEnv === 'production' ? actor.name : agent.approvedBy,
      }))!;

      await appendAudit(db, {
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
  router.delete('/:agentId', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'delete agents');

      const deleted = await db.deleteAgent(paramStr(req.params.agentId));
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
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'execute agent runs');

      const agent = await db.getAgent(paramStr(req.params.agentId));
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      const parsed = runAgentSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid run payload' });
        return;
      }
      const settings = await db.getInternalSettings();
      const run = await startAgentRun(db, agent, parsed.data, settings, actor);
      res.status(201).json(run);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/agents/:agentId/runs
  router.get('/:agentId/runs', async (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      if (!(await db.getAgent(agentId))) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(await db.listAgentRuns(agentId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/runs/:runId/approve
  router.post('/:agentId/runs/:runId/approve', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'approve or reject dual-control checkpoints');

      const agent = await db.getAgent(paramStr(req.params.agentId));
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
      const settings = await db.getInternalSettings();

      try {
        const updatedRun = await decideRunApproval(db, agent, runId, parsed.data, settings, actor);
        res.json(updatedRun);
      } catch (err) {
        if (err instanceof HttpError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        next(err);
      }
    } catch (err) {
      next(err);
    }
  });

  // GET /api/agents/:agentId/export?format=json|node_script|mcp_tool|prompt_spec|sop_markdown
  router.get('/:agentId/export', async (req, res, next) => {
    try {
      const agent = await db.getAgent(paramStr(req.params.agentId));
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
  router.get('/:agentId/knowledge', async (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      if (!(await db.getAgent(agentId))) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(await db.listKnowledgeDocs(agentId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/knowledge
  router.post('/:agentId/knowledge', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'add knowledge documents');

      const agentId = paramStr(req.params.agentId);
      if (!(await db.getAgent(agentId))) {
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
      const doc = await addKnowledgeDocument(db, agentId, parsed.data, actor);
      res.status(201).json(doc);
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/agents/:agentId/knowledge/:docId
  router.delete('/:agentId/knowledge/:docId', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'delete knowledge documents');

      const agentId = paramStr(req.params.agentId);
      const docId = paramStr(req.params.docId);
      if (!(await db.deleteKnowledgeDoc(agentId, docId))) {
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
  router.get('/:agentId/memory', async (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      if (!(await db.getAgent(agentId))) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(await db.listAgentMemories(agentId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/memory
  router.post('/:agentId/memory', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'update agent memory');

      const agentId = paramStr(req.params.agentId);
      const agent = await db.getAgent(agentId);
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
      const item = await db.upsertAgentMemory({
        agentId,
        key: parsed.data.key,
        value: parsed.data.value,
        kind: parsed.data.kind,
        updatedBy: actor.name,
      });

      await appendAudit(db, {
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
  router.delete('/:agentId/memory/:memoryId', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'delete agent memory items');

      const agentId = paramStr(req.params.agentId);
      const memoryId = paramStr(req.params.memoryId);
      if (!(await db.deleteAgentMemory(agentId, memoryId))) {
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
  router.get('/:agentId/chat', async (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      if (!(await db.getAgent(agentId))) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(await db.listChatMessages(agentId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/chat
  router.post('/:agentId/chat', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'send agent chat messages');

      const agentId = paramStr(req.params.agentId);
      const agent = await db.getAgent(agentId);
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

      const settings = await db.getInternalSettings();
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
  router.delete('/:agentId/chat', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'clear agent chat history');

      const agentId = paramStr(req.params.agentId);
      if (!(await db.getAgent(agentId))) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      await db.clearChatHistory(agentId);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // ==================== SIGNED WEBHOOKS & MANUAL CRON TRIGGER ====================

  // GET /api/agents/:agentId/webhook
  router.get('/:agentId/webhook', async (req, res, next) => {
    try {
      const agentId = paramStr(req.params.agentId);
      if (!(await db.getAgent(agentId))) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      res.json(await db.getWebhookConfig(agentId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/agents/:agentId/webhook
  router.post('/:agentId/webhook', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'configure agent webhooks');

      const agentId = paramStr(req.params.agentId);
      const agent = await db.getAgent(agentId);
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

      const current = await db.getWebhookConfig(agentId);
      const shouldGenerateSecret =
        parsed.data.rotateSecret === true ||
        (parsed.data.enabled === true && !current.hasSecret);

      const plainSecret = shouldGenerateSecret ? generateWebhookSecret() : undefined;
      const updated = await db.upsertWebhookConfig(agentId, {
        enabled: parsed.data.enabled,
        plainSecret,
      });

      await appendAudit(db, {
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
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'fire webhook test events');

      const agentId = paramStr(req.params.agentId);
      const agent = await db.getAgent(agentId);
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

      const [config, secret] = await Promise.all([
        db.getWebhookConfig(agentId),
        db.getWebhookSecretDecrypted(agentId),
      ]);
      if (!config.enabled || !secret) {
        res.status(400).json({
          error: 'Enable this agent webhook and generate an HMAC signing secret before sending a test event.',
        });
        return;
      }

      const tsSec = String(Math.floor(Date.now() / 1000));
      // Test endpoint is strictly dry_run only (never honors mode='live' from caller)
      const payloadObj: Record<string, unknown> = {
        mode: 'dry_run',
        inputs: parsed.data.body ?? {},
        testTimestamp: Date.now(),
        testNonce: `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
      };
      const rawJson = JSON.stringify(payloadObj);
      const signature = signWebhookPayload(secret, buildSignedWebhookPayload(tsSec, rawJson));

      try {
        const result = await verifyAndTriggerWebhook(
          db,
          agentId,
          rawJson,
          payloadObj,
          signature,
          tsSec,
          { forceDryRun: true, initiatorActor: actor }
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
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'trigger scheduled agent runs');

      const agent = await db.getAgent(paramStr(req.params.agentId));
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
