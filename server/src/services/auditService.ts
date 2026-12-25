import crypto from 'node:crypto';
import type { AuditLogEntry, AuditVerificationResult, UserRole } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { createId } from '../db/database.js';
import { assertSafeOutboundUrlAsync } from './securityMiddleware.js';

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

export function computeAuditEntryHash(fields: {
  seq: number;
  timestamp: string;
  actorId: string;
  actorRole: string;
  appSource: string;
  action: string;
  resourceType: string;
  resourceId: string;
  outcome: string;
  summary: string;
  prevHash: string;
}): string {
  const canonical = JSON.stringify({
    seq: fields.seq,
    timestamp: fields.timestamp,
    actorId: fields.actorId,
    actorRole: fields.actorRole,
    appSource: fields.appSource,
    action: fields.action,
    resourceType: fields.resourceType,
    resourceId: fields.resourceId,
    outcome: fields.outcome,
    summary: fields.summary,
    prevHash: fields.prevHash,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function appendAudit(db: ClonerDatabase, input: AppendAuditInput): AuditLogEntry {
  const latest = db.getLatestAuditEntry();
  const nextSeq = latest ? latest.seq + 1 : 1;
  const prevHash = latest ? latest.entryHash : GENESIS_AUDIT_HASH;
  const timestamp = input.timestamp ?? new Date().toISOString();

  const entryHash = computeAuditEntryHash({
    seq: nextSeq,
    timestamp,
    actorId: input.actorId,
    actorRole: input.actorRole,
    appSource: input.appSource,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    outcome: input.outcome,
    summary: input.summary,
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
    metadata: input.metadata ?? {},
    prevHash,
    entryHash,
  };

  const inserted = db.insertAuditLog(entry);
  if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
    void forwardAuditToSiem(db, inserted);
  }
  return inserted;
}

async function forwardAuditToSiem(db: ClonerDatabase, entry: AuditLogEntry): Promise<void> {
  try {
    const cfg = db.getSecurityConfig();
    if (cfg.siemExportTarget === 'none') return;
    const endpoint = cfg.siemEndpoint?.trim();
    if (!endpoint || !endpoint.startsWith('https://')) return;

    await assertSafeOutboundUrlAsync(endpoint, { allowLocalhostForDemo: false });
    await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-Echoform-Siem-Target': cfg.siemExportTarget,
      },
      body: JSON.stringify({
        source: 'echoform',
        target: cfg.siemExportTarget,
        event: entry,
      }),
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    // Non-blocking: SIEM export outages must never interrupt control plane operations
  }
}

export function verifyAuditChain(db: ClonerDatabase): AuditVerificationResult {
  const entries = db.listAllAuditLogsAsc();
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
  let checkedEntries = 0;
  let headHash = GENESIS_AUDIT_HASH;

  for (const row of entries) {
    checkedEntries += 1;
    const recomputed = computeAuditEntryHash({
      seq: row.seq,
      timestamp: row.timestamp,
      actorId: row.actorId,
      actorRole: row.actorRole,
      appSource: row.appSource,
      action: row.action,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      outcome: row.outcome,
      summary: row.summary,
      prevHash: row.prevHash,
    });

    if (row.prevHash !== expectedPrevHash || row.entryHash !== recomputed) {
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
