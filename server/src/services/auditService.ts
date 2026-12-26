import crypto from 'node:crypto';
import type { AuditLogEntry, AuditVerificationResult, UserRole } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { createId } from '../db/database.js';
import { getAuditHmacKey } from './cryptoService.js';
import { safePinnedHttpRequest } from './securityMiddleware.js';

export const GENESIS_AUDIT_HASH = 'GENESIS_0000000000000000';

export interface AppendAuditInput {
  actorId: string;
  actorName: string;
  actorRole: UserRole;
  appSource: AuditLogEntry['appSource'];
  action: string;
  resourceType: AuditLogEntry['resourceType'];
  resourceId: string;
  summary: string;
  outcome: AuditLogEntry['outcome'];
  metadata?: Record<string, unknown>;
  timestamp?: string;
}

/**
 * Recursively canonicalizes JSON-compatible values with sorted object keys so
 * metadata hashes are identical before insert and after SQLite JSON round-trip.
 */
function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const out: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      const v = record[k];
      if (v !== undefined) {
        out[k] = canonicalizeJsonValue(v);
      }
    }
    return out;
  }
  return String(value);
}

/**
 * Computes the keyed HMAC-SHA256 (v2) chain digest over ALL immutable audit fields,
 * including actorName and canonicalized metadata.
 */
export function computeAuditEntryHash(fields: {
  seq: number;
  timestamp: string;
  actorId: string;
  actorName: string;
  actorRole: string;
  appSource: string;
  action: string;
  resourceType: string;
  resourceId: string;
  outcome: string;
  summary: string;
  metadata?: Record<string, unknown>;
  prevHash: string;
}): string {
  const canonical = JSON.stringify({
    v: 2,
    seq: fields.seq,
    timestamp: fields.timestamp,
    actorId: fields.actorId,
    actorName: fields.actorName,
    actorRole: fields.actorRole,
    appSource: fields.appSource,
    action: fields.action,
    resourceType: fields.resourceType,
    resourceId: fields.resourceId,
    outcome: fields.outcome,
    summary: fields.summary,
    metadata: canonicalizeJsonValue(fields.metadata ?? {}),
    prevHash: fields.prevHash,
  });
  return crypto.createHmac('sha256', getAuditHmacKey()).update(canonical).digest('hex');
}

export async function appendAudit(
  db: ClonerDatabase,
  input: AppendAuditInput
): Promise<AuditLogEntry> {
  const metadata = input.metadata ?? {};
  const timestamp = input.timestamp ?? new Date().toISOString();

  const inserted = await db.transaction(async () => {
    await db.acquireAuditChainLock();
    const latest = await db.getLatestAuditEntry();
    const nextSeq = latest ? latest.seq + 1 : 1;
    const prevHash = latest ? latest.entryHash : GENESIS_AUDIT_HASH;

    const entryHash = computeAuditEntryHash({
      seq: nextSeq,
      timestamp,
      actorId: input.actorId,
      actorName: input.actorName,
      actorRole: input.actorRole,
      appSource: input.appSource,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      outcome: input.outcome,
      summary: input.summary,
      metadata,
      prevHash,
    });

    const entry: AuditLogEntry = {
      id: createId('aud'),
      seq: nextSeq,
      timestamp,
      actorId: input.actorId,
      actorName: input.actorName,
      actorRole: input.actorRole,
      appSource: input.appSource,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      summary: input.summary,
      outcome: input.outcome,
      metadata,
      prevHash,
      entryHash,
    };

    return db.insertAuditLog(entry);
  });

  if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
    void enqueueSiemDelivery(db, inserted);
  }
  return inserted;
}

// ==================== BOUNDED SIEM OUTBOX ====================

interface SiemQueueItem {
  endpoint: string;
  target: string;
  entry: AuditLogEntry;
  attempts: number;
}

const SIEM_MAX_QUEUE_SIZE = 200;
const SIEM_MAX_CONCURRENCY = 2;
const SIEM_MAX_ATTEMPTS = 2;

const siemQueue: SiemQueueItem[] = [];
let siemInFlight = 0;
let siemDeliveredCount = 0;
let siemDroppedCount = 0;
let siemFailedCount = 0;

export function getSiemDeliveryStats(): {
  queued: number;
  inFlight: number;
  delivered: number;
  dropped: number;
  failed: number;
} {
  return {
    queued: siemQueue.length,
    inFlight: siemInFlight,
    delivered: siemDeliveredCount,
    dropped: siemDroppedCount,
    failed: siemFailedCount,
  };
}

async function enqueueSiemDelivery(db: ClonerDatabase, entry: AuditLogEntry): Promise<void> {
  try {
    const cfg = await db.getSecurityConfig();
    if (cfg.siemExportTarget === 'none') return;
    const endpoint = cfg.siemEndpoint?.trim();
    if (!endpoint || !endpoint.startsWith('https://')) return;

    if (siemQueue.length >= SIEM_MAX_QUEUE_SIZE) {
      siemQueue.shift();
      siemDroppedCount += 1;
    }
    siemQueue.push({
      endpoint,
      target: cfg.siemExportTarget,
      entry,
      attempts: 0,
    });
    drainSiemQueue();
  } catch {
    // Non-blocking: SIEM export configuration errors must never interrupt control plane operations
  }
}

function drainSiemQueue(): void {
  while (siemInFlight < SIEM_MAX_CONCURRENCY && siemQueue.length > 0) {
    const item = siemQueue.shift();
    if (!item) break;
    siemInFlight += 1;
    void deliverSiemItem(item).finally(() => {
      siemInFlight -= 1;
      if (siemQueue.length > 0) {
        drainSiemQueue();
      }
    });
  }
}

async function deliverSiemItem(item: SiemQueueItem): Promise<void> {
  item.attempts += 1;
  try {
    const res = await safePinnedHttpRequest(item.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Echoform-Siem-Target': item.target,
      },
      body: JSON.stringify({
        source: 'echoform',
        target: item.target,
        event: item.entry,
      }),
      timeoutMs: 3_000,
      maxResponseBytes: 4096,
      ssrf: { allowLocalhostForDemo: false },
    });
    if (res.status >= 200 && res.status < 300) {
      siemDeliveredCount += 1;
      return;
    }
    if (res.status >= 500 && item.attempts < SIEM_MAX_ATTEMPTS && siemQueue.length < SIEM_MAX_QUEUE_SIZE) {
      const retryTimer = setTimeout(() => {
        if (siemQueue.length < SIEM_MAX_QUEUE_SIZE) {
          siemQueue.push(item);
          drainSiemQueue();
        } else {
          siemDroppedCount += 1;
        }
      }, 250);
      retryTimer.unref();
      return;
    }
    siemFailedCount += 1;
  } catch {
    if (item.attempts < SIEM_MAX_ATTEMPTS && siemQueue.length < SIEM_MAX_QUEUE_SIZE) {
      const retryTimer = setTimeout(() => {
        if (siemQueue.length < SIEM_MAX_QUEUE_SIZE) {
          siemQueue.push(item);
          drainSiemQueue();
        } else {
          siemDroppedCount += 1;
        }
      }, 250);
      retryTimer.unref();
      return;
    }
    siemFailedCount += 1;
  }
}

function safeHashEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function verifyAuditChain(db: ClonerDatabase): Promise<AuditVerificationResult> {
  const entries = await db.listAllAuditLogsAsc();
  const verifiedAt = new Date().toISOString();

  if (entries.length === 0) {
    return {
      valid: true,
      totalEntries: 0,
      checkedEntries: 0,
      headHash: GENESIS_AUDIT_HASH,
      verifiedAt,
    };
  }

  let expectedPrevHash = GENESIS_AUDIT_HASH;
  let expectedSeq = 1;
  let checkedEntries = 0;
  let headHash = GENESIS_AUDIT_HASH;

  for (const row of entries) {
    checkedEntries += 1;
    const recomputed = computeAuditEntryHash({
      seq: row.seq,
      timestamp: row.timestamp,
      actorId: row.actorId,
      actorName: row.actorName,
      actorRole: row.actorRole,
      appSource: row.appSource,
      action: row.action,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      outcome: row.outcome,
      summary: row.summary,
      metadata: row.metadata,
      prevHash: row.prevHash,
    });

    if (
      row.seq !== expectedSeq ||
      !safeHashEqual(row.prevHash, expectedPrevHash) ||
      !safeHashEqual(row.entryHash, recomputed)
    ) {
      return {
        valid: false,
        totalEntries: entries.length,
        checkedEntries,
        brokenAtSeq: row.seq,
        headHash: row.entryHash,
        verifiedAt,
      };
    }

    expectedPrevHash = row.entryHash;
    expectedSeq += 1;
    headHash = row.entryHash;
  }

  return {
    valid: true,
    totalEntries: entries.length,
    checkedEntries,
    headHash,
    verifiedAt,
  };
}
