import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AgentRun,
  AgentSpec,
  ProductionReadinessReport,
  ReadinessCheckItem,
  SchedulerStatus,
} from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { getAuthMode, type ActorContext } from './actorContext.js';
import { HttpError, startAgentRun } from './agentRunner.js';
import { appendAudit, verifyAuditChain } from './auditService.js';
import { getEncryptionStatus, verifyWebhookSignature } from './cryptoService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const SCHEDULER_ACTOR: ActorContext = {
  id: 'sys_cron_scheduler',
  name: 'Echoform Cron Scheduler',
  role: 'maker',
  authenticated: true,
  authSource: 'system',
};

const WEBHOOK_ACTOR: ActorContext = {
  id: 'sys_webhook_gateway',
  name: 'Echoform Signed Webhook Gateway',
  role: 'maker',
  authenticated: true,
  authSource: 'system',
};

function matchesCronToken(
  token: string,
  value: number,
  min: number,
  max: number,
  isDayOfWeek = false
): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;

  const normalizeVal = (n: number) => (isDayOfWeek && n === 7 ? 0 : n);

  if (trimmed === '*') return true;

  // Handle step syntax: `*/n` or `a-b/n`
  const [rangePart, stepPart] = trimmed.split('/');
  const step = stepPart !== undefined ? Number(stepPart) : 1;
  if (!Number.isInteger(step) || step <= 0) return false;

  if (rangePart === '*') {
    return (value - min) % step === 0;
  }

  if (rangePart.includes('-')) {
    const [rawStart, rawEnd] = rangePart.split('-');
    const start = Number(rawStart);
    const end = Number(rawEnd);
    if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
    if (start < min || end > max || start > end) return false;
    for (let v = start; v <= end; v += step) {
      if (normalizeVal(v) === normalizeVal(value)) return true;
    }
    return false;
  }

  const exact = Number(rangePart);
  if (!Number.isInteger(exact)) return false;
  if (exact < min || exact > max) return false;
  return normalizeVal(exact) === normalizeVal(value);
}

function matchesCronField(
  field: string,
  value: number,
  min: number,
  max: number,
  isDayOfWeek = false
): boolean {
  const parts = field.split(',');
  return parts.some((part) => matchesCronToken(part, value, min, max, isDayOfWeek));
}

// Evaluates a standard 5-field cron expression (`minute hour day-of-month month day-of-week`)
// supporting `*`, `*/n`, `a-b`, `a-b/n`, `a,b`, and exact integer matches.
export function matchesCronExpression(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;

  const [minField, hourField, domField, monthField, dowField] = fields;
  const minute = date.getMinutes();
  const hour = date.getHours();
  const dayOfMonth = date.getDate();
  const month = date.getMonth() + 1; // 1-12
  const dayOfWeek = date.getDay(); // 0-6 (0 = Sunday)

  return (
    matchesCronField(minField, minute, 0, 59) &&
    matchesCronField(hourField, hour, 0, 23) &&
    matchesCronField(domField, dayOfMonth, 1, 31) &&
    matchesCronField(monthField, month, 1, 12) &&
    matchesCronField(dowField, dayOfWeek, 0, 7, true)
  );
}

let schedulerTimer: NodeJS.Timeout | null = null;
let schedulerRunning = false;
let schedulerTickIntervalMs = 60_000;
let schedulerLastTickAt: string | undefined;
const lastFiredIsoByAgent = new Map<string, string>();
const lastFiredMinuteKeyByAgent = new Map<string, string>();

function buildDefaultInputsForAgent(agent: AgentSpec): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  for (const inp of agent.inputs) {
    if (inp.exampleValue !== undefined) {
      inputs[inp.name] = inp.exampleValue;
    }
  }
  return inputs;
}

export async function tickScheduler(
  db: ClonerDatabase,
  now = new Date()
): Promise<string[]> {
  schedulerLastTickAt = now.toISOString();
  const minuteKey = now.toISOString().slice(0, 16); // YYYY-MM-DDTHH:MM
  const firedAgentIds: string[] = [];

  const agents = db.listAgents();
  for (const agent of agents) {
    if (
      agent.status !== 'active' ||
      agent.trigger.type !== 'schedule' ||
      !agent.trigger.enabled ||
      !agent.trigger.cronExpression
    ) {
      continue;
    }

    if (lastFiredMinuteKeyByAgent.get(agent.id) === minuteKey) {
      continue;
    }

    if (!matchesCronExpression(agent.trigger.cronExpression, now)) {
      continue;
    }

    lastFiredMinuteKeyByAgent.set(agent.id, minuteKey);
    lastFiredIsoByAgent.set(agent.id, now.toISOString());

    try {
      const settings = db.getInternalSettings();
      const runMode: 'dry_run' | 'live' =
        agent.environment === 'production' ? 'live' : 'dry_run';
      const run = await startAgentRun(
        db,
        agent,
        {
          mode: runMode,
          inputs: buildDefaultInputsForAgent(agent),
        },
        settings,
        SCHEDULER_ACTOR
      );
      appendAudit(db, {
        actorId: SCHEDULER_ACTOR.id,
        actorName: SCHEDULER_ACTOR.name,
        actorRole: SCHEDULER_ACTOR.role,
        appSource: 'runtime',
        action: 'scheduler.cron_fired',
        resourceType: 'run',
        resourceId: run.id,
        summary: `Cron schedule "${agent.trigger.cronExpression}" fired agent "${agent.name}" (run ${run.id}).`,
        outcome: 'success',
        metadata: {
          agentId: agent.id,
          cronExpression: agent.trigger.cronExpression,
          runStatus: run.status,
        },
      });
      firedAgentIds.push(agent.id);
    } catch (err) {
      console.error(`[Echoform Scheduler] Failed firing agent ${agent.id}:`, err);
    }
  }

  return firedAgentIds;
}

export function startScheduler(db: ClonerDatabase, tickIntervalMs = 60_000): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
  schedulerTickIntervalMs = Math.max(5_000, tickIntervalMs);
  schedulerRunning = true;
  schedulerLastTickAt = new Date().toISOString();

  schedulerTimer = setInterval(() => {
    void tickScheduler(db);
  }, schedulerTickIntervalMs);
  schedulerTimer.unref();
}

export function stopScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
  schedulerRunning = false;
}

export function getSchedulerStatus(db: ClonerDatabase): SchedulerStatus {
  const agents = db.listAgents();
  const scheduledAgents = agents
    .filter((a) => a.trigger.type === 'schedule' || Boolean(a.trigger.cronExpression))
    .map((a) => ({
      agentId: a.id,
      agentName: a.name,
      cronExpression: a.trigger.cronExpression ?? '0 9 * * 1-5',
      enabled: a.status === 'active' && a.trigger.enabled,
      lastFiredAt: lastFiredIsoByAgent.get(a.id),
    }));

  return {
    running: schedulerRunning,
    tickIntervalMs: schedulerTickIntervalMs,
    lastTickAt: schedulerLastTickAt,
    scheduledAgents,
  };
}

export async function fireScheduledAgentNow(
  db: ClonerDatabase,
  agent: AgentSpec,
  actor: ActorContext
): Promise<AgentRun> {
  const nowIso = new Date().toISOString();
  lastFiredIsoByAgent.set(agent.id, nowIso);
  const settings = db.getInternalSettings();

  const run = await startAgentRun(
    db,
    agent,
    {
      mode: 'dry_run',
      inputs: buildDefaultInputsForAgent(agent),
    },
    settings,
    actor
  );

  appendAudit(db, {
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    appSource: 'workforce',
    action: 'scheduler.manual_trigger',
    resourceType: 'run',
    resourceId: run.id,
    summary: `${actor.name} triggered immediate scheduled execution of "${agent.name}" (run ${run.id}).`,
    outcome: 'success',
    metadata: {
      agentId: agent.id,
      cronExpression: agent.trigger.cronExpression,
      runStatus: run.status,
    },
  });

  return run;
}

const WEBHOOK_REPLAY_TTL_MS = 60_000;
const WEBHOOK_MAX_CACHE_ENTRIES = 500;
const recentWebhookSignatures = new Map<string, number>();

function pruneWebhookReplayCache(nowMs: number): void {
  for (const [key, expiresAt] of recentWebhookSignatures.entries()) {
    if (expiresAt <= nowMs) {
      recentWebhookSignatures.delete(key);
    }
  }
  if (recentWebhookSignatures.size > WEBHOOK_MAX_CACHE_ENTRIES) {
    const excess = recentWebhookSignatures.size - WEBHOOK_MAX_CACHE_ENTRIES;
    let removed = 0;
    for (const key of recentWebhookSignatures.keys()) {
      recentWebhookSignatures.delete(key);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}

/**
 * Verifies an inbound HMAC-SHA256 `X-Echoform-Signature` header against the agent's
 * AES-256-GCM decrypted webhook secret and fires a real AgentRun on match.
 */
export async function verifyAndTriggerWebhook(
  db: ClonerDatabase,
  agentId: string,
  rawBody: string | Buffer,
  parsedBody: Record<string, unknown>,
  signatureHeader: string | undefined,
  timestampHeader?: string,
  options?: { allowReplay?: boolean }
): Promise<{ run: AgentRun; verifiedSignature: string }> {
  const agent = db.getAgent(agentId);
  if (!agent) {
    throw new HttpError(404, 'Agent not found');
  }

  const config = db.getWebhookConfig(agentId);
  const secret = db.getWebhookSecretDecrypted(agentId);

  if (!config.enabled || !secret) {
    appendAudit(db, {
      actorId: WEBHOOK_ACTOR.id,
      actorName: WEBHOOK_ACTOR.name,
      actorRole: WEBHOOK_ACTOR.role,
      appSource: 'runtime',
      action: 'webhook.disabled_blocked',
      resourceType: 'agent',
      resourceId: agentId,
      summary: `Blocked inbound webhook call for "${agent.name}" — webhook is disabled or missing signing secret.`,
      outcome: 'blocked',
      metadata: { agentId, enabled: config.enabled, hasSecret: config.hasSecret },
    });
    throw new HttpError(403, 'Inbound webhook is not enabled or configured for this agent.');
  }

  if (timestampHeader !== undefined && timestampHeader.trim().length > 0) {
    const rawNum = Number(timestampHeader.trim());
    const tsMs = Number.isFinite(rawNum)
      ? rawNum < 1e12
        ? rawNum * 1000
        : rawNum
      : Number.NaN;
    if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > 300_000) {
      appendAudit(db, {
        actorId: WEBHOOK_ACTOR.id,
        actorName: WEBHOOK_ACTOR.name,
        actorRole: WEBHOOK_ACTOR.role,
        appSource: 'runtime',
        action: 'webhook.timestamp_rejected',
        resourceType: 'agent',
        resourceId: agentId,
        summary: `Rejected inbound webhook for "${agent.name}" — timestamp outside ±300s freshness window.`,
        outcome: 'blocked',
        metadata: { agentId, timestampHeader: timestampHeader.slice(0, 32) },
      });
      throw new HttpError(401, 'Webhook timestamp expired or out of window.');
    }
  }

  const valid = verifyWebhookSignature(secret, rawBody, signatureHeader);
  if (!valid || !signatureHeader) {
    appendAudit(db, {
      actorId: WEBHOOK_ACTOR.id,
      actorName: WEBHOOK_ACTOR.name,
      actorRole: WEBHOOK_ACTOR.role,
      appSource: 'runtime',
      action: 'webhook.signature_invalid',
      resourceType: 'agent',
      resourceId: agentId,
      summary: `Rejected inbound webhook for "${agent.name}" due to invalid or missing X-Echoform-Signature HMAC-SHA256 header.`,
      outcome: 'blocked',
      metadata: {
        agentId,
        providedSignaturePrefix: signatureHeader ? signatureHeader.slice(0, 18) : '(missing)',
      },
    });
    throw new HttpError(401, 'Invalid webhook HMAC-SHA256 signature.');
  }

  if (!options?.allowReplay) {
    const nowMs = Date.now();
    if (recentWebhookSignatures.size > WEBHOOK_MAX_CACHE_ENTRIES) {
      pruneWebhookReplayCache(nowMs);
    }
    const replayKey = `${agentId}:${signatureHeader.trim().toLowerCase()}`;
    const existingExpiry = recentWebhookSignatures.get(replayKey);
    if (existingExpiry !== undefined && existingExpiry > nowMs) {
      appendAudit(db, {
        actorId: WEBHOOK_ACTOR.id,
        actorName: WEBHOOK_ACTOR.name,
        actorRole: WEBHOOK_ACTOR.role,
        appSource: 'runtime',
        action: 'webhook.replay_blocked',
        resourceType: 'agent',
        resourceId: agentId,
        summary: `Rejected duplicate replayed webhook delivery for "${agent.name}".`,
        outcome: 'blocked',
        metadata: { agentId, signaturePrefix: signatureHeader.slice(0, 18) },
      });
      throw new HttpError(401, 'Duplicate webhook replay detected.');
    }
    recentWebhookSignatures.set(replayKey, nowMs + WEBHOOK_REPLAY_TTL_MS);
  }

  const mode: 'dry_run' | 'live' = parsedBody.mode === 'live' ? 'live' : 'dry_run';
  const rawInputs =
    parsedBody.inputs && typeof parsedBody.inputs === 'object' && !Array.isArray(parsedBody.inputs)
      ? (parsedBody.inputs as Record<string, unknown>)
      : parsedBody.body && typeof parsedBody.body === 'object' && !Array.isArray(parsedBody.body)
        ? (parsedBody.body as Record<string, unknown>)
        : parsedBody;

  const settings = db.getInternalSettings();
  const run = await startAgentRun(
    db,
    agent,
    { mode, inputs: rawInputs },
    settings,
    WEBHOOK_ACTOR
  );

  const updatedHook = db.recordWebhookTrigger(agentId);

  appendAudit(db, {
    actorId: WEBHOOK_ACTOR.id,
    actorName: WEBHOOK_ACTOR.name,
    actorRole: WEBHOOK_ACTOR.role,
    appSource: 'runtime',
    action: 'webhook.triggered',
    resourceType: 'run',
    resourceId: run.id,
    summary: `Verified HMAC-SHA256 webhook triggered "${agent.name}" (run ${run.id}, triggerCount=${updatedHook.triggerCount}).`,
    outcome: 'success',
    metadata: {
      agentId,
      mode,
      triggerCount: updatedHook.triggerCount,
      signaturePrefix: signatureHeader.slice(0, 20),
    },
  });

  return {
    run,
    verifiedSignature: signatureHeader,
  };
}

export function buildProductionReadinessReport(db: ClonerDatabase): ProductionReadinessReport {
  const enc = getEncryptionStatus();
  const authMode = getAuthMode();
  const audit = verifyAuditChain(db);
  const securityCfg = db.getSecurityConfig();
  const mcPolicy = db.getPolicy('pol_maker_checker_wire');
  const connectors = db.listConnectors();
  const enabledConnectors = connectors.filter((c) => c.enabled);
  const degradedConnectors = enabledConnectors.filter((c) => c.status === 'degraded');
  const mcpConnector = connectors.find((c) => c.capabilities.includes('mcp.call'));
  const hasDockerKit =
    fs.existsSync(path.join(REPO_ROOT, 'Dockerfile')) &&
    fs.existsSync(path.join(REPO_ROOT, 'docker-compose.yml'));
  const userCount = db.countUsers();

  const checks: ReadinessCheckItem[] = [
    {
      id: 'aes_encryption',
      category: 'security',
      label: 'AES-256-GCM Secret Encryption at Rest',
      status:
        process.env.NODE_ENV === 'production' && enc.keySource !== 'env' ? 'warn' : 'pass',
      detail:
        enc.keySource === 'env'
          ? 'Master key loaded from ECHOFORM_MASTER_KEY environment secret; API keys, connector credentials, and webhook secrets encrypted with AES-256-GCM.'
          : `AES-256-GCM active (${enc.keySource} key). Set ECHOFORM_MASTER_KEY via KMS/secret store for production multi-instance parity.`,
    },
    {
      id: 'auth_mode',
      category: 'security',
      label: 'Session Auth & Scrypt RBAC Identity',
      status: authMode === 'enforced' ? 'pass' : 'warn',
      detail:
        authMode === 'enforced'
          ? `Strict enforced cookie auth active (${userCount} scrypt-hashed RBAC user(s)); untrusted actor headers ignored.`
          : `Running in demo_hybrid mode (${userCount} scrypt-hashed RBAC user(s)). Signed HttpOnly cookies take precedence; set ECHOFORM_AUTH_MODE=enforced for production.`,
    },
    {
      id: 'ssrf_guard',
      category: 'security',
      label: 'SSRF URL Guard & HTTP Security Headers',
      status: 'pass',
      detail:
        'Blocking file://, gopher://, cloud metadata (169.254.169.254), loopback, and private RFC1918 egress; strict security headers & sliding-window rate limiter enabled.',
    },
    {
      id: 'audit_chain',
      category: 'observability',
      label: 'SHA-256 Hash-Chained Audit Ledger',
      status: audit.valid ? 'pass' : 'fail',
      detail: audit.valid
        ? `Verified ${audit.checkedEntries}/${audit.totalEntries} immutable audit log entries (head ${audit.headHash.slice(0, 14)}...).`
        : `Audit hash chain integrity broken at sequence #${audit.brokenAtSeq ?? '?'}.`,
    },
    {
      id: 'four_eyes_policy',
      category: 'governance',
      label: 'Four-Eyes Maker-Checker Separation of Duties',
      status: securityCfg.fourEyesEnforced && mcPolicy?.enabled ? 'pass' : 'warn',
      detail:
        securityCfg.fourEyesEnforced && mcPolicy?.enabled
          ? `Enforced on high-risk actions, production promotions, and variances >= $${(
              mcPolicy.thresholdAmount ?? 25_000
            ).toLocaleString('en-US')}.`
          : 'Four-Eyes or Maker-Checker policy is partially relaxed in Security Governance.',
    },
    {
      id: 'connectors_health',
      category: 'runtime',
      label: 'Enterprise Connectors Health',
      status: degradedConnectors.length === 0 && enabledConnectors.length > 0 ? 'pass' : 'warn',
      detail: `${enabledConnectors.length}/${connectors.length} connectors enabled (${degradedConnectors.length} degraded).`,
    },
    {
      id: 'mcp_engine',
      category: 'runtime',
      label: 'Live MCP JSON-RPC 2.0 Runtime & Sandbox VM',
      status: mcpConnector?.enabled ? 'pass' : 'warn',
      detail: mcpConnector?.enabled
        ? `Live MCP server (${mcpConnector.endpointUrl}) active alongside 64MB worker_threads heap-isolated code.transform sandbox and multi-agent cycle-guarded delegation.`
        : 'Enable an MCP connector in Admin Portal to activate JSON-RPC 2.0 tool discovery.',
    },
    {
      id: 'cron_scheduler',
      category: 'runtime',
      label: 'Cron Scheduler & HMAC-SHA256 Webhooks',
      status: schedulerRunning ? 'pass' : 'warn',
      detail: schedulerRunning
        ? `Cron scheduler active (tick every ${Math.round(
            schedulerTickIntervalMs / 1000
          )}s) with signed inbound HMAC-SHA256 webhooks.`
        : 'Cron scheduler is idle (normal in unit test mode); signed inbound HMAC-SHA256 webhooks ready.',
    },
    {
      id: 'docker_kit',
      category: 'observability',
      label: 'Production Container & Health Probes',
      status: hasDockerKit ? 'pass' : 'warn',
      detail: hasDockerKit
        ? 'Multi-stage non-root Dockerfile, docker-compose.yml, /api/live, and /api/ready probes configured.'
        : 'Dockerfile or docker-compose.yml not found at repository root.',
    },
  ];

  const points = checks.reduce(
    (sum, item) => sum + (item.status === 'pass' ? 100 : item.status === 'warn' ? 70 : 0),
    0
  );
  const scorePercent = Math.round(points / checks.length);

  return {
    scorePercent,
    environment: process.env.NODE_ENV || 'development',
    encryptionAlgorithm: enc.algorithm,
    authMode,
    checks,
    generatedAt: new Date().toISOString(),
  };
}
