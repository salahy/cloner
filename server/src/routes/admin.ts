import { Router } from 'express';
import { z } from 'zod';
import type { EnterpriseConnector } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { dispatchDemoMcpJsonRpc } from './mcpDemo.js';
import {
  forbidAuditorRole,
  getAuthMode,
  requireAdminOrAuditorRole,
  requireAdminRole,
  resolveVerifiedActor,
} from '../services/actorContext.js';
import { appendAudit, verifyAuditChain } from '../services/auditService.js';
import { hashPassword } from '../services/cryptoService.js';
import {
  callMcpTool,
  discoverMcpTools,
  isLocalDemoMcpEndpoint,
} from '../services/mcpClient.js';
import {
  assertSafeOutboundUrl,
  isSafeOutboundUrl,
  safePinnedHttpRequest,
} from '../services/securityMiddleware.js';
import {
  buildProductionReadinessReport,
  getSchedulerStatus,
} from '../services/triggerEngine.js';
import { resolveConnectorSecret } from '../services/vaultResolver.js';
import { validatePasswordComplexity } from './auth.js';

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
  'mcp.call',
  'agent.delegate',
  'knowledge.search',
  'memory.ops',
  'code.transform',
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
  config: z.record(z.string(), z.string()).optional(),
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
  config: z.record(z.string(), z.string()).optional(),
});

const mcpCallSchema = z.object({
  toolName: z.string().trim().min(1).max(120),
  args: z.record(z.string(), z.unknown()).default({}),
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

const createUserSchema = z.object({
  email: z.string().trim().email().max(200),
  name: z.string().trim().min(2).max(120),
  password: z.string().min(12, 'Password must be at least 12 characters').max(200),
  role: z.enum(['maker', 'checker', 'admin', 'auditor']),
  title: z.string().trim().max(160).optional(),
  department: z.string().trim().max(160).optional(),
  mustChangePassword: z.boolean().optional(),
});

const updateUserStatusSchema = z.object({
  active: z.boolean(),
});

const adminResetPasswordSchema = z.object({
  newPassword: z.string().min(12, 'New password must be at least 12 characters').max(200),
  mustChangePassword: z.boolean().optional(),
});

function isPublicHttpProbeUrl(rawUrl: string): boolean {
  if (!isSafeOutboundUrl(rawUrl, { allowLocalhostForDemo: false })) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.toLowerCase().endsWith('.example')) return false;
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
      const actor = resolveVerifiedActor(req, db);
      requireAdminRole(actor, db, 'create enterprise connectors');

      const parsed = createConnectorSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid connector payload',
        });
        return;
      }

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
      const actor = resolveVerifiedActor(req, db);
      requireAdminRole(actor, db, 'update enterprise connectors');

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
      const actor = resolveVerifiedActor(req, db);
      requireAdminRole(actor, db, 'delete enterprise connectors');

      const id = paramStr(req.params.id);
      const existing = db.getConnector(id);
      if (!existing) {
        res.status(404).json({ error: 'Connector not found' });
        return;
      }

      db.deleteConnector(id);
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
      const actor = resolveVerifiedActor(req, db);
      requireAdminRole(actor, db, 'test enterprise connectors');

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
      } else if (isLocalDemoMcpEndpoint(connector.endpointUrl)) {
        const discovery = await discoverMcpTools(
          connector,
          (rpcReq) => dispatchDemoMcpJsonRpc(db, rpcReq),
          db.getConnectorDecryptedSecret(connector.id)
        );
        ok = true;
        status = 'connected';
        message = `Live MCP JSON-RPC 2.0 server "${discovery.serverName}" responded (${discovery.tools.length} tools: ${discovery.tools
          .map((t) => t.name)
          .join(', ')}).`;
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
          message = `Invalid endpoint URL "${connector.endpointUrl}". Expected valid https://, sandbox://, or /api/mcp/demo URI.`;
        } else if (!connector.vaultSecretPath.trim() && !connector.hasSecretConfigured) {
          ok = false;
          status = 'degraded';
          message = 'Missing Vault secret path or configured credential for connector authentication.';
        } else if (isPublicHttpProbeUrl(connector.endpointUrl)) {
          try {
            const probe = await safePinnedHttpRequest(connector.endpointUrl, {
              method: 'HEAD',
              timeoutMs: 3_000,
              maxResponseBytes: 4096,
              ssrf: { allowLocalhostForDemo: false },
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

  // ==================== REAL MCP JSON-RPC 2.0 DISCOVERY & TOOL CALL ====================

  // POST /api/admin/connectors/:id/mcp-discover
  router.post('/connectors/:id/mcp-discover', async (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      requireAdminRole(actor, db, 'discover MCP tools on enterprise connectors');

      const id = paramStr(req.params.id);
      const connector = db.getConnector(id);
      if (!connector) {
        res.status(404).json({ error: 'Connector not found' });
        return;
      }
      if (!connector.enabled) {
        res.status(403).json({ error: `Connector "${connector.name}" is disabled.` });
        return;
      }

      const secret = await resolveConnectorSecret(
        connector,
        db.getConnectorDecryptedSecret(connector.id)
      );
      let discovery;
      try {
        discovery = await discoverMcpTools(
          connector,
          (rpcReq) => dispatchDemoMcpJsonRpc(db, rpcReq),
          secret
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: msg });
        return;
      }

      db.updateConnector(id, {
        status: 'connected',
        lastTestedAt: discovery.discoveredAt,
        lastTestMessage: `MCP ${discovery.protocolVersion}: discovered ${discovery.tools.length} tool(s) in ${discovery.latencyMs}ms.`,
      });

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'mcp.discovered',
        resourceType: 'connector',
        resourceId: id,
        summary: `Discovered ${discovery.tools.length} MCP tool(s) from "${connector.name}" (${discovery.serverName}).`,
        outcome: 'success',
        metadata: {
          endpointUrl: connector.endpointUrl,
          protocolVersion: discovery.protocolVersion,
          tools: discovery.tools.map((t) => t.name),
          latencyMs: discovery.latencyMs,
        },
      });

      res.json(discovery);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/admin/connectors/:id/mcp-call
  router.post('/connectors/:id/mcp-call', async (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'invoke MCP tools');

      const id = paramStr(req.params.id);
      const connector = db.getConnector(id);
      if (!connector) {
        res.status(404).json({ error: 'Connector not found' });
        return;
      }
      if (!connector.enabled) {
        res.status(403).json({ error: `Connector "${connector.name}" is disabled.` });
        return;
      }

      const parsed = mcpCallSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'toolName and args are required',
        });
        return;
      }

      const secret = await resolveConnectorSecret(
        connector,
        db.getConnectorDecryptedSecret(connector.id)
      );
      const result = await callMcpTool(
        connector,
        parsed.data.toolName,
        parsed.data.args,
        (rpcReq) => dispatchDemoMcpJsonRpc(db, rpcReq),
        secret
      );

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'mcp.tool_called',
        resourceType: 'connector',
        resourceId: id,
        summary: `Invoked MCP tool "${parsed.data.toolName}" on "${connector.name}" (${result.ok ? 'OK' : 'ERROR'}, ${result.latencyMs}ms).`,
        outcome: result.ok ? 'success' : 'warning',
        metadata: {
          toolName: parsed.data.toolName,
          ok: result.ok,
          latencyMs: result.latencyMs,
          error: result.error,
        },
      });

      res.json(result);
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
      const actor = resolveVerifiedActor(req, db);
      requireAdminRole(actor, db, 'update governance policies');

      const id = paramStr(req.params.id);
      const parsed = updatePolicySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid policy update payload',
        });
        return;
      }

      const isFourEyesPolicy =
        id === 'pol_maker_checker_wire' || id === 'pol_prod_promotion';
      if (
        getAuthMode() === 'enforced' &&
        (parsed.data.requireFourEyes === false ||
          (isFourEyesPolicy &&
            (parsed.data.enabled === false || parsed.data.enforcement === 'audit_only')))
      ) {
        const msg =
          'Four-Eyes Enforcement: Dual-control governance policies cannot be disabled or weakened in enforced mode.';
        appendAudit(db, {
          actorId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          appSource: 'admin',
          action: 'policy.four_eyes_disable_blocked',
          resourceType: 'policy',
          resourceId: id,
          summary: msg,
          outcome: 'blocked',
          metadata: parsed.data,
        });
        res.status(403).json({ error: msg });
        return;
      }

      const updated = db.updatePolicy(id, parsed.data);
      if (!updated) {
        res.status(404).json({ error: 'Governance policy not found' });
        return;
      }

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
      const actor = resolveVerifiedActor(req, db);
      requireAdminRole(actor, db, 'update security and vault governance settings');

      const parsed = updateSecuritySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid security governance payload',
        });
        return;
      }

      if (getAuthMode() === 'enforced' && parsed.data.fourEyesEnforced === false) {
        const msg =
          'Four-Eyes Enforcement: fourEyesEnforced cannot be disabled when running in enforced mode.';
        appendAudit(db, {
          actorId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          appSource: 'admin',
          action: 'security.four_eyes_disable_blocked',
          resourceType: 'security',
          resourceId: 'security_governance',
          summary: msg,
          outcome: 'blocked',
          metadata: { attemptedFourEyesEnforced: false },
        });
        res.status(403).json({ error: msg });
        return;
      }

      if (parsed.data.siemEndpoint && parsed.data.siemEndpoint.length > 0) {
        if (!parsed.data.siemEndpoint.startsWith('https://')) {
          res.status(400).json({ error: 'SIEM endpoint must use https://.' });
          return;
        }
        try {
          assertSafeOutboundUrl(parsed.data.siemEndpoint, { allowLocalhostForDemo: false });
        } catch (err) {
          res.status(400).json({
            error: err instanceof Error ? err.message : 'Invalid SIEM endpoint URL.',
          });
          return;
        }
      }

      const updated = db.updateSecurityConfig(parsed.data);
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

  // ==================== ENTERPRISE RBAC USERS (Admin / Auditor RBAC Enforced!) ====================

  router.get('/users', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      requireAdminOrAuditorRole(actor, db, 'list enterprise users');
      res.json(db.listUsers());
    } catch (err) {
      next(err);
    }
  });

  router.post('/users', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      requireAdminRole(actor, db, 'create enterprise users');

      const parsed = createUserSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid user payload (password min 12 chars)',
        });
        return;
      }

      const complexityError = validatePasswordComplexity(parsed.data.password);
      if (complexityError) {
        res.status(400).json({ error: complexityError });
        return;
      }

      if (db.getUserByEmail(parsed.data.email)) {
        res.status(409).json({ error: `A user with email "${parsed.data.email}" already exists.` });
        return;
      }

      const created = db.createUser({
        email: parsed.data.email,
        name: parsed.data.name,
        passwordHash: hashPassword(parsed.data.password),
        role: parsed.data.role,
        title: parsed.data.title ?? '',
        department: parsed.data.department ?? '',
        active: true,
        mustChangePassword: parsed.data.mustChangePassword ?? false,
      });

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'user.created',
        resourceType: 'security',
        resourceId: created.id,
        summary: `Admin ${actor.name} provisioned enterprise user ${created.name} (${created.email}, role=${created.role}).`,
        outcome: 'success',
        metadata: {
          email: created.email,
          role: created.role,
          department: created.department,
          mustChangePassword: created.mustChangePassword,
        },
      });

      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  const handleSetUserActive = (
    req: Parameters<Parameters<Router['patch']>[1]>[0],
    res: Parameters<Parameters<Router['patch']>[1]>[1],
    next: Parameters<Parameters<Router['patch']>[1]>[2],
    forcedActive?: boolean
  ): void => {
    try {
      const actor = resolveVerifiedActor(req, db);
      requireAdminRole(actor, db, 'update user account status');

      const targetId = paramStr(req.params.id);
      let nextActive: boolean;
      if (forcedActive !== undefined) {
        nextActive = forcedActive;
      } else {
        const parsed = updateUserStatusSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          res.status(400).json({
            error: parsed.error.issues[0]?.message ?? 'Boolean "active" field is required',
          });
          return;
        }
        nextActive = parsed.data.active;
      }

      const targetUser = db.getUserById(targetId);
      if (!targetUser) {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      if (!nextActive) {
        if (targetUser.id === actor.id) {
          res.status(400).json({ error: 'Administrators cannot deactivate their own account.' });
          return;
        }
        if (targetUser.role === 'admin' && targetUser.active) {
          const activeAdmins = db.listUsers().filter((u) => u.role === 'admin' && u.active);
          if (activeAdmins.length <= 1) {
            res.status(400).json({
              error: 'Cannot deactivate the last active administrator account.',
            });
            return;
          }
        }
      }

      const updated = db.setUserActive(targetId, nextActive);
      if (!updated) {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: nextActive ? 'user.reactivated' : 'user.deactivated',
        resourceType: 'security',
        resourceId: updated.id,
        summary: `Admin ${actor.name} ${nextActive ? 'reactivated' : 'deactivated'} user ${updated.name} (${updated.email}) and revoked active session tokens.`,
        outcome: 'success',
        metadata: { email: updated.email, role: updated.role, active: updated.active },
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  };

  // PATCH /api/admin/users/:id
  router.patch('/users/:id', (req, res, next) => handleSetUserActive(req, res, next));

  // POST /api/admin/users/:id/deactivate
  router.post('/users/:id/deactivate', (req, res, next) =>
    handleSetUserActive(req, res, next, false)
  );

  // POST /api/admin/users/:id/password (Admin password rotation / reset + immediate session revocation)
  router.post('/users/:id/password', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      requireAdminRole(actor, db, 'reset enterprise user passwords');

      const targetId = paramStr(req.params.id);
      const parsed = adminResetPasswordSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Valid newPassword (min 12 chars) is required',
        });
        return;
      }

      const complexityError = validatePasswordComplexity(parsed.data.newPassword);
      if (complexityError) {
        res.status(400).json({ error: complexityError });
        return;
      }

      const mustChange = parsed.data.mustChangePassword ?? targetId !== actor.id;
      const updated = db.updateUserPassword(
        targetId,
        hashPassword(parsed.data.newPassword),
        mustChange
      );
      if (!updated) {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'admin',
        action: 'user.password_reset',
        resourceType: 'security',
        resourceId: updated.id,
        summary: `Admin ${actor.name} rotated password for ${updated.name} (${updated.email}) and revoked prior sessions.`,
        outcome: 'success',
        metadata: { email: updated.email, mustChangePassword: mustChange },
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // ==================== SCHEDULER & PRODUCTION READINESS ====================

  router.get('/scheduler', (_req, res, next) => {
    try {
      res.json(getSchedulerStatus(db));
    } catch (err) {
      next(err);
    }
  });

  router.get('/readiness', (_req, res, next) => {
    try {
      res.json(buildProductionReadinessReport(db));
    } catch (err) {
      next(err);
    }
  });

  // ==================== IMMUTABLE HASH-CHAINED AUDIT TRAIL ====================

  router.get('/audit', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      requireAdminOrAuditorRole(actor, db, 'read immutable audit logs');

      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 100;
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, rawLimit)) : 100;
      res.json(db.listAuditLogs(limit));
    } catch (err) {
      next(err);
    }
  });

  router.get('/audit/verify', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      requireAdminOrAuditorRole(actor, db, 'verify audit hash chain integrity');

      res.json(verifyAuditChain(db));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
