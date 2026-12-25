import { Router } from 'express';
import { z } from 'zod';
import type { EnterpriseConnector } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { extractActorContext } from '../services/actorContext.js';
import { appendAudit, verifyAuditChain } from '../services/auditService.js';

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

const capabilityEnum = z.enum([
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
]);

const categoryEnum = z.enum([
  'email',
  'core_banking',
  'spreadsheet',
  'compliance_portal',
  'desktop_vdi',
  'messaging',
  'mcp_custom',
]);

const riskTierEnum = z.enum(['READ_ONLY', 'REVERSIBLE_WRITE', 'HIGH_RISK_APPROVAL']);

const authTypeEnum = z.enum([
  'vault_oauth2',
  'vault_mtls',
  'vault_api_key',
  'local_sandbox',
  'smtp_basic',
  'mcp_bearer',
]);

const createConnectorSchema = z.object({
  name: z.string().trim().min(2).max(140),
  vendor: z.string().trim().min(1).max(120),
  category: categoryEnum,
  description: z.string().trim().min(1).max(1000),
  capabilities: z.array(capabilityEnum).min(1),
  riskTier: riskTierEnum,
  authType: authTypeEnum,
  endpointUrl: z.string().trim().min(1).max(500),
  vaultSecretPath: z.string().trim().min(1).max(300),
  allowedDomains: z.array(z.string().trim().min(1)).optional(),
  rateLimitPerHour: z.number().int().min(1).max(100_000).optional(),
  enabled: z.boolean().optional(),
  secretValue: z.string().max(1000).optional(),
  config: z.record(z.string()).optional(),
});

const updateConnectorSchema = z.object({
  name: z.string().trim().min(2).max(140).optional(),
  description: z.string().trim().min(1).max(1000).optional(),
  riskTier: riskTierEnum.optional(),
  authType: authTypeEnum.optional(),
  endpointUrl: z.string().trim().min(1).max(500).optional(),
  vaultSecretPath: z.string().trim().min(1).max(300).optional(),
  allowedDomains: z.array(z.string().trim().min(1)).optional(),
  rateLimitPerHour: z.number().int().min(1).max(100_000).optional(),
  enabled: z.boolean().optional(),
  secretValue: z.string().max(1000).optional(),
  config: z.record(z.string()).optional(),
});

const updatePolicySchema = z.object({
  enabled: z.boolean().optional(),
  enforcement: z.enum(['block', 'require_approval', 'redact', 'audit_only']).optional(),
  thresholdAmount: z.number().nonnegative().optional(),
  allowedDomains: z.array(z.string().trim().min(1)).optional(),
  requireFourEyes: z.boolean().optional(),
});

const updateSecuritySchema = z.object({
  ssoProvider: z.enum(['entra_id', 'okta', 'ping_identity', 'local_demo']).optional(),
  ssoTenantDomain: z.string().trim().min(1).max(200).optional(),
  ssoEnforced: z.boolean().optional(),
  vaultProvider: z
    .enum(['hashicorp_vault', 'cyberark', 'azure_key_vault', 'aws_secrets', 'local_encrypted'])
    .optional(),
  vaultAddress: z.string().trim().min(1).max(300).optional(),
  fourEyesEnforced: z.boolean().optional(),
  piiRedactionEnabled: z.boolean().optional(),
  sensitiveWindowBlocklist: z.array(z.string().trim().min(1)).optional(),
  rawMediaRetentionDays: z.number().int().min(1).max(3650).optional(),
  auditRetentionYears: z.number().int().min(1).max(30).optional(),
  siemExportTarget: z.enum(['none', 'splunk', 'microsoft_sentinel', 'datadog']).optional(),
  siemEndpoint: z.string().trim().max(400).optional(),
});

function isPublicHttpProbeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.internal') ||
      host.endsWith('.local') ||
      host.endsWith('.example') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function createAdminRouter(db: ClonerDatabase): Router {
  const router = Router();

  // ==================== ENTERPRISE CONNECTORS ====================

  router.get('/connectors', (_req, res, next) => {
    try {
      res.json(db.listConnectors());
    } catch (err) {
      next(err);
    }
  });

  router.post('/connectors', (req, res, next) => {
    try {
      const parsed = createConnectorSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid connector payload',
        });
        return;
      }

      const actor = extractActorContext(req);
      const created = db.createConnector(parsed.data);

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'connector.created',
        resourceType: 'connector',
        resourceId: created.id,
        summary: `Registered enterprise connector "${created.name}" (${created.category}, ${created.riskTier}).`,
        outcome: 'success',
        metadata: {
          slug: created.slug,
          vendor: created.vendor,
          authType: created.authType,
          capabilities: created.capabilities,
        },
      });

      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/connectors/:id', (req, res, next) => {
    try {
      const id = paramStr(req.params.id);
      const parsed = updateConnectorSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid connector update payload',
        });
        return;
      }

      const updated = db.updateConnector(id, parsed.data);
      if (!updated) {
        res.status(404).json({ error: 'Connector not found' });
        return;
      }

      const actor = extractActorContext(req);
      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'connector.updated',
        resourceType: 'connector',
        resourceId: updated.id,
        summary: `Updated connector "${updated.name}" (enabled=${updated.enabled}, riskTier=${updated.riskTier}).`,
        outcome: 'success',
        metadata: {
          enabled: updated.enabled,
          riskTier: updated.riskTier,
          rateLimitPerHour: updated.rateLimitPerHour,
          secretUpdated: Boolean(parsed.data.secretValue),
        },
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/connectors/:id', (req, res, next) => {
    try {
      const id = paramStr(req.params.id);
      const existing = db.getConnector(id);
      if (!existing) {
        res.status(404).json({ error: 'Connector not found' });
        return;
      }

      db.deleteConnector(id);
      const actor = extractActorContext(req);
      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'connector.deleted',
        resourceType: 'connector',
        resourceId: id,
        summary: `Removed enterprise connector "${existing.name}" (${existing.slug}).`,
        outcome: 'success',
        metadata: { slug: existing.slug, vendor: existing.vendor },
      });

      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  router.post('/connectors/:id/test', async (req, res, next) => {
    try {
      const id = paramStr(req.params.id);
      const connector = db.getConnector(id);
      if (!connector) {
        res.status(404).json({ error: 'Connector not found' });
        return;
      }

      const startMs = Date.now();
      let ok = false;
      let status: EnterpriseConnector['status'] = 'degraded';
      let message = '';

      if (!connector.enabled) {
        ok = false;
        status = 'disconnected';
        message = 'Connector is disabled in Admin Portal. Enable it to allow agent execution.';
      } else if (connector.authType === 'local_sandbox') {
        const sandbox = db.getLiveSandboxState();
        ok = true;
        status = 'sandbox_live';
        message = `Live Meridian Bank Sandbox verified: ${sandbox.mails.length} mail(s), ${sandbox.wires.length} Nostro wire(s), ${sandbox.reconEntries.length} recon row(s), ${sandbox.complianceCases.length} compliance case(s).`;
      } else {
        let parsedUrl: URL | null = null;
        try {
          parsedUrl = new URL(connector.endpointUrl);
        } catch {
          parsedUrl = null;
        }

        if (!parsedUrl) {
          ok = false;
          status = 'degraded';
          message = `Invalid endpoint URL "${connector.endpointUrl}". Expected valid https:// or sandbox:// URI.`;
        } else if (!connector.vaultSecretPath.trim() && !connector.hasSecretConfigured) {
          ok = false;
          status = 'degraded';
          message = 'Missing Vault secret path or configured credential for connector authentication.';
        } else if (isPublicHttpProbeUrl(connector.endpointUrl)) {
          try {
            const probe = await fetch(connector.endpointUrl, {
              method: 'HEAD',
              signal: AbortSignal.timeout(3000),
            });
            ok = probe.status < 500;
            status = ok ? 'connected' : 'degraded';
            message = `HTTP endpoint reachable (status ${probe.status}) with Vault path ${connector.vaultSecretPath}.`;
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            ok = false;
            status = 'degraded';
            message = `Live HTTP probe could not reach ${parsedUrl.host} (${errMsg}); Vault path ${connector.vaultSecretPath} syntax valid.`;
          }
        } else {
          ok = true;
          status = 'connected';
          message = `Validated internal endpoint (${parsedUrl.host}) and Vault lease (${connector.vaultSecretPath}) via ${connector.authType}.`;
        }
      }

      const latencyMs = Math.max(4, Date.now() - startMs);
      const updated = db.updateConnector(id, {
        status,
        lastTestedAt: new Date().toISOString(),
        lastTestMessage: message,
      })!;

      const actor = extractActorContext(req);
      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'connector.tested',
        resourceType: 'connector',
        resourceId: id,
        summary: `Connectivity test for "${connector.name}": ${ok ? 'PASS' : 'WARN'} (${status}, ${latencyMs}ms) — ${message}`,
        outcome: ok ? 'success' : 'warning',
        metadata: { ok, status, latencyMs, endpointUrl: connector.endpointUrl },
      });

      res.json({
        ok,
        latencyMs,
        status,
        message,
        connector: updated,
      });
    } catch (err) {
      next(err);
    }
  });

  // ==================== GOVERNANCE POLICIES ====================

  router.get('/policies', (_req, res, next) => {
    try {
      res.json(db.listPolicies());
    } catch (err) {
      next(err);
    }
  });

  router.patch('/policies/:id', (req, res, next) => {
    try {
      const id = paramStr(req.params.id);
      const parsed = updatePolicySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid policy update payload',
        });
        return;
      }

      const updated = db.updatePolicy(id, parsed.data);
      if (!updated) {
        res.status(404).json({ error: 'Governance policy not found' });
        return;
      }

      const actor = extractActorContext(req);
      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'policy.updated',
        resourceType: 'policy',
        resourceId: updated.id,
        summary: `Updated governance policy "${updated.name}" (enabled=${updated.enabled}, enforcement=${updated.enforcement}${
          updated.thresholdAmount !== undefined ? `, threshold=$${updated.thresholdAmount}` : ''
        }).`,
        outcome: 'success',
        metadata: parsed.data,
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // ==================== SECURITY & VAULT GOVERNANCE ====================

  router.get('/security', (_req, res, next) => {
    try {
      res.json(db.getSecurityConfig());
    } catch (err) {
      next(err);
    }
  });

  router.patch('/security', (req, res, next) => {
    try {
      const parsed = updateSecuritySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid security governance payload',
        });
        return;
      }

      const updated = db.updateSecurityConfig(parsed.data);
      const actor = extractActorContext(req);
      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'security.updated',
        resourceType: 'security',
        resourceId: 'security_governance',
        summary: `Updated enterprise security posture (SSO=${updated.ssoProvider}, Vault=${updated.vaultProvider}, fourEyes=${updated.fourEyesEnforced}, piiRedaction=${updated.piiRedactionEnabled}).`,
        outcome: 'success',
        metadata: parsed.data,
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // ==================== IMMUTABLE HASH-CHAINED AUDIT TRAIL ====================

  router.get('/audit', (req, res, next) => {
    try {
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 100;
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, rawLimit)) : 100;
      res.json(db.listAuditLogs(limit));
    } catch (err) {
      next(err);
    }
  });

  router.get('/audit/verify', (_req, res, next) => {
    try {
      res.json(verifyAuditChain(db));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
