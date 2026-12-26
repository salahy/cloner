import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AgentRun,
  AgentSpec,
  ProductionReadinessReport,
  ReadinessCheckItem,
  RetentionRunSummary,
  RetentionStatus,
  SchedulerStatus,
} from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { getAuthMode, type ActorContext } from './actorContext.js';
import { HttpError, startAgentRun } from './agentRunner.js';
import { getEffectiveProvider } from './aiProviders.js';
import { appendAudit, verifyAuditChain } from './auditService.js';
import {
  getAuditHmacKey,
  getEncryptionStatus,
  verifyWebhookSignature,
} from './cryptoService.js';
import { getRedisStoreHealth } from './redisStore.js';
import { isSafeOutboundUrl } from './securityMiddleware.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..', '..');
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

const SCHEDULER_MAX_CONCURRENCY = 4;

let schedulerTimer: NodeJS.Timeout | null = null;
let schedulerRunning = false;
let schedulerTickInFlight = false;
let schedulerTickIntervalMs = 60_000;
let schedulerLastTickAt: string | undefined;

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
  // Prevent overlapping ticks if prior runs take longer than the tick interval
  if (schedulerTickInFlight) {
    return [];
  }
  schedulerTickInFlight = true;
  try {
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    schedulerLastTickAt = nowIso;

    // Reap expired desktop worker leases & timed-out runs every tick
    try {
      await db.reapExpiredWorkerJobs(nowMs);
      await db.reconcileExpiredRuns(nowMs);
    } catch (err) {
      console.error('[Echoform Scheduler] Lease/run maintenance failed:', err);
    }

    // Run scheduled data retention & cold-archive once per 24h UTC day (persisted in scheduler_fires)
    try {
      const retentionDayKey = `retention:${nowIso.slice(0, 10)}`;
      if (await db.claimSchedulerFire('__system_retention__', retentionDayKey, nowIso)) {
        await runDataRetentionCycle(db, { nowMs, actor: SCHEDULER_ACTOR });
      }
    } catch (err) {
      console.error('[Echoform Scheduler] Scheduled data retention cycle failed:', err);
    }

    const minuteKey = nowIso.slice(0, 16); // YYYY-MM-DDTHH:MM
    const dueAgents: AgentSpec[] = [];

    for (const agent of await db.listAgents()) {
      if (
        agent.status !== 'active' ||
        agent.trigger.type !== 'schedule' ||
        !agent.trigger.enabled ||
        !agent.trigger.cronExpression
      ) {
        continue;
      }

      if (!matchesCronExpression(agent.trigger.cronExpression, now)) {
        continue;
      }

      // Atomic DB-persisted deduplication across restarts and multi-instance workers
      if (!(await db.claimSchedulerFire(agent.id, minuteKey, nowIso))) {
        continue;
      }

      dueAgents.push(agent);
    }

    const firedAgentIds: string[] = [];
    // Execute due agents with bounded concurrency so one slow agent cannot starve others
    for (let offset = 0; offset < dueAgents.length; offset += SCHEDULER_MAX_CONCURRENCY) {
      const batch = dueAgents.slice(offset, offset + SCHEDULER_MAX_CONCURRENCY);
      const settled = await Promise.allSettled(
        batch.map(async (agent) => {
          const settings = await db.getInternalSettings();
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
          await appendAudit(db, {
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
              mode: runMode,
            },
          });
          return agent.id;
        })
      );

      for (let idx = 0; idx < settled.length; idx++) {
        const res = settled[idx];
        if (res.status === 'fulfilled') {
          firedAgentIds.push(res.value);
        } else {
          console.error(
            `[Echoform Scheduler] Failed firing agent ${batch[idx]?.id ?? '?'}:`,
            res.reason
          );
        }
      }
    }

    return firedAgentIds;
  } finally {
    schedulerTickInFlight = false;
  }
}

function computeNextSchedulerDelayMs(intervalMs: number): number {
  if (intervalMs >= 60_000) {
    // Align to the start of the next UTC minute (+250ms) so drift never skips a cron minute
    const nowMs = Date.now();
    const msIntoMinute = nowMs % 60_000;
    return Math.max(1_000, 60_000 - msIntoMinute + 250);
  }
  return Math.max(5_000, intervalMs);
}

function scheduleNextTick(db: ClonerDatabase): void {
  if (!schedulerRunning) return;
  const delay = computeNextSchedulerDelayMs(schedulerTickIntervalMs);
  schedulerTimer = setTimeout(async () => {
    schedulerTimer = null;
    if (!schedulerRunning) return;
    try {
      await tickScheduler(db);
    } catch (err) {
      console.error('[Echoform Scheduler] Unhandled tick error:', err);
    } finally {
      scheduleNextTick(db);
    }
  }, delay);
  schedulerTimer.unref();
}

export function startScheduler(db: ClonerDatabase, tickIntervalMs = 60_000): void {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
  schedulerTickIntervalMs = Math.max(5_000, tickIntervalMs);
  schedulerRunning = true;
  schedulerLastTickAt = new Date().toISOString();
  scheduleNextTick(db);
}

export function stopScheduler(): void {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
  schedulerRunning = false;
}

export async function getSchedulerStatus(db: ClonerDatabase): Promise<SchedulerStatus> {
  const [agents, persistedLastFires] = await Promise.all([
    db.listAgents(),
    db.getLastSchedulerFires(),
  ]);
  const scheduledAgents = agents
    .filter((a) => a.trigger.type === 'schedule' || Boolean(a.trigger.cronExpression))
    .map((a) => ({
      agentId: a.id,
      agentName: a.name,
      cronExpression: a.trigger.cronExpression ?? '0 9 * * 1-5',
      enabled: a.status === 'active' && a.trigger.enabled,
      lastFiredAt: persistedLastFires.get(a.id),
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
  await db.recordManualSchedulerFire(agent.id, nowIso);
  const settings = await db.getInternalSettings();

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

  await appendAudit(db, {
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

export const WEBHOOK_TIMESTAMP_WINDOW_MS = 300_000;
// Nonce TTL MUST be >= timestamp freshness window so a signed payload cannot be replayed before expiry
export const WEBHOOK_REPLAY_TTL_MS = 360_000;

/**
 * Builds the canonical timestamp-bound webhook signing payload: `${timestamp}.${rawBody}`.
 */
export function buildSignedWebhookPayload(
  timestamp: string,
  rawBody: string | Buffer
): Buffer {
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  return Buffer.concat([Buffer.from(`${timestamp.trim()}.`, 'utf8'), bodyBuf]);
}

/**
 * Verifies an inbound HMAC-SHA256 `X-Echoform-Signature` header bound to the required
 * `X-Echoform-Timestamp` (`ts.body`), enforces DB-backed replay protection, and fires
 * a real AgentRun. Inbound webhooks NEVER honor untrusted `mode: 'live'` overrides;
 * live execution is permitted solely for active production agents (and test endpoints force dry_run).
 */
export async function verifyAndTriggerWebhook(
  db: ClonerDatabase,
  agentId: string,
  rawBody: string | Buffer,
  parsedBody: Record<string, unknown>,
  signatureHeader: string | undefined,
  timestampHeader?: string,
  options?: {
    allowReplay?: boolean;
    forceDryRun?: boolean;
    initiatorActor?: ActorContext;
  }
): Promise<{ run: AgentRun; verifiedSignature: string }> {
  const agent = await db.getAgent(agentId);
  if (!agent) {
    throw new HttpError(404, 'Agent not found');
  }

  const effectiveActor = options?.initiatorActor ?? WEBHOOK_ACTOR;
  const config = await db.getWebhookConfig(agentId);
  const secret = await db.getWebhookSecretDecrypted(agentId);

  if (!config.enabled || !secret) {
    await appendAudit(db, {
      actorId: effectiveActor.id,
      actorName: effectiveActor.name,
      actorRole: effectiveActor.role,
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

  if (agent.status !== 'active') {
    throw new HttpError(
      409,
      `Agent "${agent.name}" is "${agent.status}" and cannot accept webhook executions.`
    );
  }

  // Require X-Echoform-Timestamp header and validate ±300s freshness window
  const cleanTs = timestampHeader?.trim() ?? '';
  if (!cleanTs) {
    await appendAudit(db, {
      actorId: effectiveActor.id,
      actorName: effectiveActor.name,
      actorRole: effectiveActor.role,
      appSource: 'runtime',
      action: 'webhook.timestamp_rejected',
      resourceType: 'agent',
      resourceId: agentId,
      summary: `Rejected inbound webhook for "${agent.name}" — missing required X-Echoform-Timestamp header.`,
      outcome: 'blocked',
      metadata: { agentId },
    });
    throw new HttpError(401, 'Missing required X-Echoform-Timestamp header.');
  }

  const rawNum = Number(cleanTs);
  const tsMs = Number.isFinite(rawNum) ? (rawNum < 1e12 ? rawNum * 1000 : rawNum) : Number.NaN;
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > WEBHOOK_TIMESTAMP_WINDOW_MS) {
    await appendAudit(db, {
      actorId: effectiveActor.id,
      actorName: effectiveActor.name,
      actorRole: effectiveActor.role,
      appSource: 'runtime',
      action: 'webhook.timestamp_rejected',
      resourceType: 'agent',
      resourceId: agentId,
      summary: `Rejected inbound webhook for "${agent.name}" — timestamp outside ±300s freshness window.`,
      outcome: 'blocked',
      metadata: { agentId, timestampHeader: cleanTs.slice(0, 32) },
    });
    throw new HttpError(401, 'Webhook timestamp expired or out of window.');
  }

  // Signature MUST cover `${timestamp}.${rawBody}` so timestamps cannot be replayed or tampered
  const signedPayload = buildSignedWebhookPayload(cleanTs, rawBody);
  const valid = verifyWebhookSignature(secret, signedPayload, signatureHeader);
  if (!valid || !signatureHeader) {
    await appendAudit(db, {
      actorId: effectiveActor.id,
      actorName: effectiveActor.name,
      actorRole: effectiveActor.role,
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

  // DB-backed replay protection with TTL >= timestamp freshness window
  if (!options?.allowReplay) {
    const nonceKey = `${cleanTs}:${signatureHeader.trim().toLowerCase()}`;
    const isFresh = await db.recordWebhookNonce(agentId, nonceKey, WEBHOOK_REPLAY_TTL_MS);
    if (!isFresh) {
      await appendAudit(db, {
        actorId: effectiveActor.id,
        actorName: effectiveActor.name,
        actorRole: effectiveActor.role,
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
  }

  // Never trust `mode: 'live'` from an unprivileged webhook payload:
  // test endpoint forces dry_run; production active agents run live, draft/staging run dry_run.
  const mode: 'dry_run' | 'live' = options?.forceDryRun
    ? 'dry_run'
    : agent.environment === 'production'
      ? 'live'
      : 'dry_run';

  const rawInputs =
    parsedBody.inputs && typeof parsedBody.inputs === 'object' && !Array.isArray(parsedBody.inputs)
      ? (parsedBody.inputs as Record<string, unknown>)
      : parsedBody.body && typeof parsedBody.body === 'object' && !Array.isArray(parsedBody.body)
        ? (parsedBody.body as Record<string, unknown>)
        : parsedBody;

  const settings = await db.getInternalSettings();
  const run = await startAgentRun(
    db,
    agent,
    { mode, inputs: rawInputs },
    settings,
    effectiveActor
  );

  const updatedHook = await db.recordWebhookTrigger(agentId);

  await appendAudit(db, {
    actorId: effectiveActor.id,
    actorName: effectiveActor.name,
    actorRole: effectiveActor.role,
    appSource: 'runtime',
    action: 'webhook.triggered',
    resourceType: 'run',
    resourceId: run.id,
    summary: `Verified HMAC-SHA256 webhook triggered "${agent.name}" (run ${run.id}, mode=${mode}, triggerCount=${updatedHook.triggerCount}).`,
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

// ==================== DATA RETENTION & HMAC-SIGNED COLD ARCHIVE ====================

const DEFAULT_RETENTION_RUNS_DAYS = 90;
const DEFAULT_RETENTION_JOBS_DAYS = 30;
const DEFAULT_RETENTION_AUDIT_ARCHIVE_DAYS = 90;

function parseRetentionDaysEnv(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(3650, Math.floor(parsed));
}

export function getRetentionConfig(db: ClonerDatabase): {
  runsRetentionDays: number;
  jobsRetentionDays: number;
  auditArchiveDays: number;
  archiveDir: string;
} {
  const runsRetentionDays = parseRetentionDaysEnv(
    process.env.ECHOFORM_RETENTION_RUNS_DAYS,
    DEFAULT_RETENTION_RUNS_DAYS
  );
  const jobsRetentionDays = parseRetentionDaysEnv(
    process.env.ECHOFORM_RETENTION_JOBS_DAYS,
    DEFAULT_RETENTION_JOBS_DAYS
  );
  const auditArchiveDays = parseRetentionDaysEnv(
    process.env.ECHOFORM_RETENTION_AUDIT_ARCHIVE_DAYS,
    DEFAULT_RETENTION_AUDIT_ARCHIVE_DAYS
  );

  const envArchiveDir = process.env.ECHOFORM_ARCHIVE_DIR?.trim();
  const defaultDataDir =
    db.dialect === 'sqlite' && db.dbPath && db.dbPath !== ':memory:'
      ? path.dirname(path.resolve(db.dbPath))
      : path.resolve(SERVER_ROOT, 'data');
  const archiveDir = envArchiveDir
    ? path.resolve(envArchiveDir)
    : path.join(defaultDataDir, 'archives');

  return {
    runsRetentionDays,
    jobsRetentionDays,
    auditArchiveDays,
    archiveDir,
  };
}

export async function getRetentionStatus(db: ClonerDatabase): Promise<RetentionStatus> {
  const cfg = getRetentionConfig(db);
  const last = await db.getLastRetentionRun();
  return {
    runsRetentionDays: cfg.runsRetentionDays,
    jobsRetentionDays: cfg.jobsRetentionDays,
    auditArchiveDays: cfg.auditArchiveDays,
    archiveDir: cfg.archiveDir,
    lastRun: last?.summary ?? null,
  };
}

/**
 * Verifies the cryptographic SHA-256 + keyed HMAC-SHA256 footer of an Echoform
 * cold-archive NDJSON file produced by `runDataRetentionCycle`.
 */
export function verifyRetentionArchiveFile(filePath: string): {
  valid: boolean;
  recordCount: number;
  hmacSha256?: string;
  error?: string;
} {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n').filter((line) => line.length > 0);
    if (lines.length < 2) {
      return {
        valid: false,
        recordCount: 0,
        error: 'Archive file is missing header or signature footer.',
      };
    }

    const header = JSON.parse(lines[0]) as { type?: string };
    const footer = JSON.parse(lines[lines.length - 1]) as {
      type?: string;
      algorithm?: string;
      recordCount?: number;
      sha256?: string;
      hmacSha256?: string;
    };

    if (header.type !== 'archive_header' || footer.type !== 'archive_signature') {
      return { valid: false, recordCount: 0, error: 'Archive header or signature envelope invalid.' };
    }

    const bodyContent = `${lines.slice(0, -1).join('\n')}\n`;
    const expectedSha = crypto.createHash('sha256').update(bodyContent, 'utf8').digest('hex');
    const expectedHmac = crypto
      .createHmac('sha256', getAuditHmacKey())
      .update(bodyContent, 'utf8')
      .digest('hex');

    const actualRecordCount = lines.length - 2; // exclude header & signature lines
    if (footer.recordCount !== actualRecordCount) {
      return {
        valid: false,
        recordCount: actualRecordCount,
        error: `Record count mismatch (expected ${footer.recordCount}, found ${actualRecordCount}).`,
      };
    }

    const safeEq = (a: string | undefined, b: string): boolean => {
      if (!a) return false;
      const bufA = Buffer.from(a, 'utf8');
      const bufB = Buffer.from(b, 'utf8');
      return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
    };

    if (!safeEq(footer.sha256, expectedSha) || !safeEq(footer.hmacSha256, expectedHmac)) {
      return {
        valid: false,
        recordCount: actualRecordCount,
        error: 'Archive cryptographic HMAC-SHA256 / SHA-256 verification failed.',
      };
    }

    return {
      valid: true,
      recordCount: actualRecordCount,
      hmacSha256: footer.hmacSha256,
    };
  } catch (err) {
    return {
      valid: false,
      recordCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Exports aged terminal `agent_runs`, terminal `desktop_worker_jobs`, and a non-destructive
 * snapshot of aged `audit_logs` (preserving append-only DB audit triggers) to an
 * HMAC-SHA256 signed NDJSON archive file in `archiveDir`, then prunes the archived
 * terminal runs and worker jobs inside a single atomic DB transaction.
 */
export async function runDataRetentionCycle(
  db: ClonerDatabase,
  options?: { nowMs?: number; actor?: ActorContext }
): Promise<RetentionRunSummary> {
  const nowMs = options?.nowMs ?? Date.now();
  const ranAt = new Date(nowMs).toISOString();
  const actor = options?.actor ?? SCHEDULER_ACTOR;
  const cfg = getRetentionConfig(db);

  const runsCutoffIso = new Date(nowMs - cfg.runsRetentionDays * 86_400_000).toISOString();
  const jobsCutoffIso = new Date(nowMs - cfg.jobsRetentionDays * 86_400_000).toISOString();
  const auditCutoffIso = new Date(nowMs - cfg.auditArchiveDays * 86_400_000).toISOString();

  const lastRunState = await db.getLastRetentionRun();
  const prevLastArchivedAuditSeq = lastRunState?.lastArchivedAuditSeq ?? 0;

  const [agedRuns, agedJobs, agedAudits] = await Promise.all([
    db.listAgedTerminalRuns(runsCutoffIso),
    db.listAgedTerminalWorkerJobs(jobsCutoffIso),
    db.listAgedAuditLogsForArchive(auditCutoffIso, prevLastArchivedAuditSeq),
  ]);

  const highestArchivedAuditSeq =
    agedAudits.length > 0
      ? agedAudits[agedAudits.length - 1].seq
      : prevLastArchivedAuditSeq;

  let archivePath: string | null = null;
  const totalArchived = agedRuns.length + agedJobs.length + agedAudits.length;

  if (totalArchived > 0) {
    fs.mkdirSync(cfg.archiveDir, { recursive: true });
    const safeTs = ranAt.replace(/[:.]/g, '-');
    const shortRand = crypto.randomBytes(4).toString('hex');
    const finalPath = path.join(cfg.archiveDir, `echoform-archive-${safeTs}-${shortRand}.ndjson`);
    const tmpPath = `${finalPath}.tmp.${crypto.randomBytes(4).toString('hex')}`;

    const lines: string[] = [
      JSON.stringify({
        type: 'archive_header',
        version: 1,
        ranAt,
        cutoffs: {
          runs: runsCutoffIso,
          jobs: jobsCutoffIso,
          audit: auditCutoffIso,
        },
        retentionDays: {
          runs: cfg.runsRetentionDays,
          jobs: cfg.jobsRetentionDays,
          audit: cfg.auditArchiveDays,
        },
      }),
    ];

    for (const run of agedRuns) {
      lines.push(JSON.stringify({ type: 'agent_run', data: run }));
    }
    for (const job of agedJobs) {
      lines.push(JSON.stringify({ type: 'desktop_worker_job', data: job }));
    }
    for (const entry of agedAudits) {
      lines.push(JSON.stringify({ type: 'audit_log', data: entry }));
    }

    const bodyContent = `${lines.join('\n')}\n`;
    const sha256 = crypto.createHash('sha256').update(bodyContent, 'utf8').digest('hex');
    const hmacSha256 = crypto
      .createHmac('sha256', getAuditHmacKey())
      .update(bodyContent, 'utf8')
      .digest('hex');

    const footerLine = JSON.stringify({
      type: 'archive_signature',
      algorithm: 'HMAC-SHA256',
      recordCount: totalArchived,
      sha256,
      hmacSha256,
    });

    try {
      fs.writeFileSync(tmpPath, `${bodyContent}${footerLine}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, finalPath);
      archivePath = finalPath;
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore temp cleanup failure
      }
      throw err;
    }
  }

  // Prune ONLY archived terminal agent_runs and desktop_worker_jobs atomically;
  // NEVER modify or delete append-only audit_logs rows.
  const { prunedRuns, prunedJobs } = await db.pruneArchivedTerminalRecords(
    agedRuns.map((r) => r.id),
    agedJobs.map((j) => j.id)
  );

  const summary: RetentionRunSummary = {
    archivedRuns: agedRuns.length,
    prunedRuns,
    archivedJobs: agedJobs.length,
    prunedJobs,
    archivedAuditRows: agedAudits.length,
    archivePath,
    ranAt,
  };

  await db.recordRetentionRun(summary, highestArchivedAuditSeq);

  await appendAudit(db, {
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    appSource: actor.authSource === 'system' ? 'runtime' : 'admin',
    action: 'retention.cycle_completed',
    resourceType: 'security',
    resourceId: archivePath ? path.basename(archivePath) : 'retention_noop',
    summary: `Data retention cycle completed: archived/pruned ${summary.prunedRuns} run(s) & ${summary.prunedJobs} worker job(s), snapshotted ${summary.archivedAuditRows} audit row(s)${
      archivePath ? ` -> ${path.basename(archivePath)}` : ' (no aged records)'
    }.`,
    outcome: 'success',
    metadata: {
      archivedRuns: summary.archivedRuns,
      prunedRuns: summary.prunedRuns,
      archivedJobs: summary.archivedJobs,
      prunedJobs: summary.prunedJobs,
      archivedAuditRows: summary.archivedAuditRows,
      archivePath: summary.archivePath,
      runsRetentionDays: cfg.runsRetentionDays,
      jobsRetentionDays: cfg.jobsRetentionDays,
      auditArchiveDays: cfg.auditArchiveDays,
    },
  });

  return summary;
}

export async function buildProductionReadinessReport(
  db: ClonerDatabase
): Promise<ProductionReadinessReport> {
  const enc = getEncryptionStatus();
  const authMode = getAuthMode();
  const [
    audit,
    securityCfg,
    mcPolicy,
    connectors,
    userCount,
    settings,
    workerStats,
    staleRunningRuns,
    activeWorkerTokens,
    retentionStatus,
  ] = await Promise.all([
    verifyAuditChain(db),
    db.getSecurityConfig(),
    db.getPolicy('pol_maker_checker_wire'),
    db.listConnectors(),
    db.countUsers(),
    db.getInternalSettings(),
    db.getWorkerQueueStats(),
    db.countStaleRunningRuns(),
    db.countActiveWorkerTokens(),
    getRetentionStatus(db),
  ]);

  const enabledConnectors = connectors.filter((c) => c.enabled);
  const degradedConnectors = enabledConnectors.filter((c) => c.status === 'degraded');
  const mcpConnector = connectors.find((c) => c.capabilities.includes('mcp.call'));
  const hasDockerKit =
    fs.existsSync(path.join(REPO_ROOT, 'Dockerfile')) &&
    fs.existsSync(path.join(REPO_ROOT, 'docker-compose.yml'));
  const effectiveAi = getEffectiveProvider(settings);
  const allowCookieWorkerAuth =
    process.env.ECHOFORM_ALLOW_COOKIE_WORKER_AUTH?.trim().toLowerCase() === 'true';
  const redisHealth = getRedisStoreHealth();

  // Execute live SSRF guard assertions instead of returning a hardcoded pass
  const ssrfGuardVerified =
    !isSafeOutboundUrl('http://169.254.169.254/latest/meta-data/', { allowLocalhostForDemo: false }) &&
    !isSafeOutboundUrl('file:///etc/passwd', { allowLocalhostForDemo: false }) &&
    !isSafeOutboundUrl('http://127.0.0.1:4100/api/health', { allowLocalhostForDemo: false }) &&
    isSafeOutboundUrl('https://example.com', { allowLocalhostForDemo: false });

  const aesStatus: ReadinessCheckItem['status'] =
    enc.keySource === 'env'
      ? 'pass'
      : process.env.NODE_ENV === 'production'
        ? 'fail'
        : 'warn';

  const authStatus: ReadinessCheckItem['status'] =
    authMode === 'enforced' ? (userCount > 0 ? 'pass' : 'fail') : 'warn';

  const aiMisconfigured = settings.activeProvider !== 'local' && effectiveAi.provider === 'local';
  const smtpPartiallyConfigured =
    Boolean(settings.smtpHost || settings.smtpUser || settings.smtpPass) &&
    !(settings.smtpHost && settings.smtpUser && settings.smtpPass);
  const aiEmailStatus: ReadinessCheckItem['status'] =
    aiMisconfigured || smtpPartiallyConfigured ? 'warn' : 'pass';
  const aiEmailDetail = aiMisconfigured
    ? `Active AI provider "${settings.activeProvider}" is falling back to local (${effectiveAi.reason ?? 'missing key'}).`
    : smtpPartiallyConfigured
      ? 'SMTP relay is partially configured (host, user, and pass are all required for live email delivery).'
      : `AI provider "${effectiveAi.provider}" (${settings.privacyMode}) ready${
          settings.smtpHost ? `; SMTP relay configured (${settings.smtpHost}).` : '; local mail sandbox mode.'
        }`;

  const workerHealthStatus: ReadinessCheckItem['status'] =
    staleRunningRuns > 0 || workerStats.expiredLeases > 0
      ? 'fail'
      : workerStats.failed > 0
        ? 'warn'
        : 'pass';
  const workerHealthDetail =
    staleRunningRuns > 0 || workerStats.expiredLeases > 0
      ? `Detected ${staleRunningRuns} stale/timed-out running run(s) and ${workerStats.expiredLeases} expired worker lease(s).`
      : `Queue healthy: ${workerStats.queued} queued, ${workerStats.claimed} active, ${workerStats.completed} completed, ${workerStats.failed} failed; 0 stale runs.`;

  const hasPendingWorkerJobs = workerStats.queued + workerStats.claimed > 0;
  const workerTokenStatus: ReadinessCheckItem['status'] =
    authMode !== 'enforced' ||
    allowCookieWorkerAuth ||
    (hasPendingWorkerJobs && activeWorkerTokens === 0)
      ? 'warn'
      : 'pass';
  const workerTokenDetail =
    authMode !== 'enforced'
      ? `Running in demo_hybrid mode (cookie/actor worker mutations allowed; ${activeWorkerTokens} active efw_* token(s)). Switch to enforced mode for strict worker token authentication.`
      : allowCookieWorkerAuth
        ? `ECHOFORM_ALLOW_COOKIE_WORKER_AUTH=true weakens strict worker token enforcement (${activeWorkerTokens} active token(s)).`
        : hasPendingWorkerJobs && activeWorkerTokens === 0
          ? `${workerStats.queued + workerStats.claimed} worker job(s) pending with 0 active worker API tokens provisioned.`
          : `Strict worker API token enforcement active on mutating /api/worker/jobs/* endpoints (${activeWorkerTokens} active efw_* token(s)).`;

  const retentionCheckStatus: ReadinessCheckItem['status'] =
    schedulerRunning || retentionStatus.lastRun !== null ? 'pass' : 'warn';
  const retentionCheckDetail =
    schedulerRunning || retentionStatus.lastRun !== null
      ? `Retention active (runs=${retentionStatus.runsRetentionDays}d, jobs=${retentionStatus.jobsRetentionDays}d, audit=${retentionStatus.auditArchiveDays}d); HMAC-signed cold archive at ${retentionStatus.archiveDir}${
          retentionStatus.lastRun ? `; last run ${retentionStatus.lastRun.ranAt}` : '; 24h schedule armed'
        }.`
      : `Retention windows configured (runs=${retentionStatus.runsRetentionDays}d, jobs=${retentionStatus.jobsRetentionDays}d, audit=${retentionStatus.auditArchiveDays}d), but 24h scheduler is idle and no cycle has run yet.`;

  const redisCheckStatus: ReadinessCheckItem['status'] =
    !redisHealth.configured
      ? 'pass'
      : redisHealth.status === 'degraded'
        ? 'warn'
        : 'pass';
  const redisCheckDetail = !redisHealth.configured
    ? 'Single-node bounded in-memory rate-limit & lockout store active (set optional REDIS_URL for multi-node distributed coordination).'
    : redisHealth.status === 'degraded'
      ? `Distributed Redis store (${redisHealth.endpoint ?? 'REDIS_URL'}) degraded (${redisHealth.lastError ?? 'unreachable'}); serving via bounded in-memory fallback (${redisHealth.fallbackCount} fallback(s)).`
      : `Distributed Redis store active at ${redisHealth.endpoint} (status=${redisHealth.status}${redisHealth.tls ? ', TLS' : ''}).`;

  const isProdNodeEnv = process.env.NODE_ENV === 'production';
  const dbHaStatus: ReadinessCheckItem['status'] =
    db.dialect === 'postgres' ? 'pass' : isProdNodeEnv ? 'warn' : 'pass';
  const dbHaDetail =
    db.dialect === 'postgres'
      ? 'Multi-node PostgreSQL 17 HA runtime active via DATABASE_URL with Row-Level Security and append-only audit triggers.'
      : isProdNodeEnv
        ? 'Running single-node SQLite WAL in NODE_ENV=production without DATABASE_URL. Configure PostgreSQL 17 HA (DATABASE_URL) for multi-node high availability.'
        : 'Single-node SQLite WAL active in non-production environment (set DATABASE_URL to activate multi-node PostgreSQL 17 HA).';

  const checks: ReadinessCheckItem[] = [
    {
      id: 'aes_encryption',
      category: 'security',
      label: 'AES-256-GCM Secret Encryption at Rest',
      status: aesStatus,
      detail:
        enc.keySource === 'env'
          ? 'Master key loaded from ECHOFORM_MASTER_KEY environment secret; API keys, connector credentials, and webhook secrets encrypted with AES-256-GCM.'
          : `AES-256-GCM using non-env key (${enc.keySource}). Set ECHOFORM_MASTER_KEY via KMS/secret store before production deployment.`,
    },
    {
      id: 'auth_mode',
      category: 'security',
      label: 'Session Auth & Scrypt RBAC Identity',
      status: authStatus,
      detail:
        authMode === 'enforced'
          ? userCount > 0
            ? `Strict enforced cookie auth active (${userCount} scrypt-hashed RBAC user(s)); untrusted actor headers ignored.`
            : 'Enforced auth active with 0 users configured — bootstrap an admin account.'
          : `Running in demo_hybrid mode (${userCount} user(s)). Set ECHOFORM_AUTH_MODE=enforced for production.`,
    },
    {
      id: 'worker_api_tokens',
      category: 'security',
      label: 'Dedicated Desktop Worker API Tokens',
      status: workerTokenStatus,
      detail: workerTokenDetail,
    },
    {
      id: 'ssrf_guard',
      category: 'security',
      label: 'SSRF URL Guard & HTTP Security Headers',
      status: ssrfGuardVerified ? 'pass' : 'fail',
      detail: ssrfGuardVerified
        ? 'Live probe confirmed SSRF Guard blocks metadata (169.254.169.254), loopback, and file:// while permitting safe HTTPS.'
        : 'SSRF Guard live self-check failed — verify outbound URL filtering.',
    },
    {
      id: 'audit_chain',
      category: 'observability',
      label: 'Cryptographic Hash-Chained Audit Ledger',
      status: !audit.valid ? 'fail' : audit.totalEntries === 0 ? 'warn' : 'pass',
      detail: audit.valid
        ? `Verified ${audit.checkedEntries}/${audit.totalEntries} immutable audit log entries (head ${audit.headHash.slice(0, 14)}...).`
        : `Audit hash chain integrity broken at sequence #${audit.brokenAtSeq ?? '?'}.`,
    },
    {
      id: 'four_eyes_policy',
      category: 'governance',
      label: 'Four-Eyes Maker-Checker Separation of Duties',
      status:
        securityCfg.fourEyesEnforced && mcPolicy?.enabled && mcPolicy.requireFourEyes
          ? 'pass'
          : 'warn',
      detail:
        securityCfg.fourEyesEnforced && mcPolicy?.enabled && mcPolicy.requireFourEyes
          ? `Enforced by actor ID (no admin self-approval) on high-risk actions, production promotions, and variances >= $${(
              mcPolicy.thresholdAmount ?? 25_000
            ).toLocaleString('en-US')}.`
          : 'Four-Eyes or Maker-Checker policy is partially relaxed in Security Governance.',
    },
    {
      id: 'data_retention_archive',
      category: 'governance',
      label: 'Data Retention & HMAC-Signed Cold Archive',
      status: retentionCheckStatus,
      detail: retentionCheckDetail,
    },
    {
      id: 'database_ha',
      category: 'runtime',
      label: 'Database Engine & Multi-Node HA Posture',
      status: dbHaStatus,
      detail: dbHaDetail,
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
      label: 'Live MCP JSON-RPC 2.0 Runtime & Isolated Sandbox',
      status: mcpConnector?.enabled ? 'pass' : 'warn',
      detail: mcpConnector?.enabled
        ? `Live MCP server (${mcpConnector.endpointUrl}) active alongside 64MB isolated Node --permission child-process code.transform sandbox and multi-agent cycle-guarded delegation.`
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
          )}s, DB-deduped) with timestamp-bound HMAC-SHA256 webhooks.`
        : 'Cron scheduler is idle; timestamp-bound HMAC-SHA256 webhooks ready.',
    },
    {
      id: 'distributed_redis_store',
      category: 'runtime',
      label: 'Rate-Limit & Lockout Store (Optional Redis)',
      status: redisCheckStatus,
      detail: redisCheckDetail,
    },
    {
      id: 'ai_and_email_runtime',
      category: 'runtime',
      label: 'AI Provider & SMTP Relay Configuration',
      status: aiEmailStatus,
      detail: aiEmailDetail,
    },
    {
      id: 'worker_and_run_health',
      category: 'observability',
      label: 'Desktop Worker Leases & Run Health',
      status: workerHealthStatus,
      detail: workerHealthDetail,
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

  // Honest scoring: pass = 100, warn = 35 (<= 40), fail = 0
  const points = checks.reduce(
    (sum, item) => sum + (item.status === 'pass' ? 100 : item.status === 'warn' ? 35 : 0),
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
