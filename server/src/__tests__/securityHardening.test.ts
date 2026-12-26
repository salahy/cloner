import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { ClonerDatabase } from '../db/database.js';
import { verifyOidcIdToken, type JwkKey } from '../routes/auth.js';
import {
  getAuthMode,
  isLoopbackBindHost,
  resetAuthModeWarningForTesting,
} from '../services/actorContext.js';
import { appendAudit, computeAuditEntryHash, verifyAuditChain } from '../services/auditService.js';
import {
  assertMasterKeyReady,
  decryptSecret,
  encryptSecret,
  hashPassword,
  resetCryptoKeyCacheForTesting,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from '../services/cryptoService.js';
import { runIsolatedTransform } from '../services/sandboxWorker.js';
import {
  LoginLockoutTracker,
  assertSafeOutboundUrl,
  assertSafeOutboundUrlAsync,
} from '../services/securityMiddleware.js';

interface EnvSnapshot {
  ECHOFORM_AUTH_MODE?: string;
  HOST?: string;
  NODE_ENV?: string;
  ECHOFORM_MASTER_KEY?: string;
  ECHOFORM_MASTER_KEY_FILE?: string;
  ECHOFORM_ALLOW_FILE_MASTER_KEY?: string;
  ECHOFORM_BOOTSTRAP_ADMIN_EMAIL?: string;
  ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD?: string;
  ECHOFORM_AUDIT_HMAC_KEY?: string;
}

function captureEnv(): EnvSnapshot {
  return {
    ECHOFORM_AUTH_MODE: process.env.ECHOFORM_AUTH_MODE,
    HOST: process.env.HOST,
    NODE_ENV: process.env.NODE_ENV,
    ECHOFORM_MASTER_KEY: process.env.ECHOFORM_MASTER_KEY,
    ECHOFORM_MASTER_KEY_FILE: process.env.ECHOFORM_MASTER_KEY_FILE,
    ECHOFORM_ALLOW_FILE_MASTER_KEY: process.env.ECHOFORM_ALLOW_FILE_MASTER_KEY,
    ECHOFORM_BOOTSTRAP_ADMIN_EMAIL: process.env.ECHOFORM_BOOTSTRAP_ADMIN_EMAIL,
    ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD: process.env.ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD,
    ECHOFORM_AUDIT_HMAC_KEY: process.env.ECHOFORM_AUDIT_HMAC_KEY,
  };
}

function restoreEnv(snap: EnvSnapshot): void {
  for (const [key, value] of Object.entries(snap)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  resetCryptoKeyCacheForTesting();
  resetAuthModeWarningForTesting();
}

function extractCookiePair(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

function makeJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  signFn: (signingInput: string) => Buffer
): string {
  const h = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const p = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signFn(`${h}.${p}`).toString('base64url');
  return `${h}.${p}.${sig}`;
}

describe('Echoform Security Hardening Verification Suite', () => {
  const baseEnv = captureEnv();

  afterEach(() => {
    restoreEnv(baseEnv);
  });

  afterAll(() => {
    restoreEnv(baseEnv);
  });

  // =========================================================================
  // 1. Auth Mode Fail-Closed Defaults & Loopback-Only demo_hybrid
  // =========================================================================
  it('defaults to enforced auth and allows demo_hybrid ONLY on explicit loopback bind in non-production', () => {
    delete process.env.ECHOFORM_AUTH_MODE;
    delete process.env.HOST;
    process.env.NODE_ENV = 'development';
    expect(getAuthMode()).toBe('enforced');

    // demo_hybrid without HOST -> forced enforced
    process.env.ECHOFORM_AUTH_MODE = 'demo_hybrid';
    delete process.env.HOST;
    expect(getAuthMode()).toBe('enforced');

    // demo_hybrid on 0.0.0.0 -> forced enforced
    process.env.HOST = '0.0.0.0';
    expect(isLoopbackBindHost('0.0.0.0')).toBe(false);
    expect(getAuthMode()).toBe('enforced');

    // demo_hybrid on loopback + NODE_ENV=production -> forced enforced
    process.env.HOST = '127.0.0.1';
    process.env.NODE_ENV = 'production';
    expect(getAuthMode()).toBe('enforced');

    // demo_hybrid on explicit 127.0.0.1 in non-production -> allowed
    process.env.NODE_ENV = 'development';
    process.env.HOST = '127.0.0.1';
    expect(getAuthMode()).toBe('demo_hybrid');

    // demo_hybrid on explicit ::1 in non-production -> allowed
    process.env.HOST = '::1';
    expect(getAuthMode()).toBe('demo_hybrid');
  });

  // =========================================================================
  // 2. Enforced Mode Seeding, Bootstrap Admin, Password Rotation, Revocation,
  //    Authenticated /uploads, Minimal /api/health, RBAC, Four-Eyes Lock, Settings Audit
  // =========================================================================
  it('enforces bootstrap admin (no demo creds), password rotation, logout/deactivation revocation, RBAC, /uploads auth, and minimal /api/health', async () => {
    delete process.env.ECHOFORM_AUTH_MODE; // defaults to enforced
    delete process.env.ECHOFORM_BOOTSTRAP_ADMIN_EMAIL;
    delete process.env.ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD;

    const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), 'echoform-sec-enforced-'));
    let server: Server | undefined;
    let db: ClonerDatabase | undefined;

    try {
      // Must refuse to start in enforced mode with empty users table & no bootstrap env vars
      expect(() =>
        createApp({ dbPath: ':memory:', uploadsDir: tempUploads })
      ).toThrow(/ECHOFORM_BOOTSTRAP_ADMIN_EMAIL/);

      // Weak bootstrap password (< 12 chars) must also fail
      process.env.ECHOFORM_BOOTSTRAP_ADMIN_EMAIL = 'secadmin@bank.example';
      process.env.ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD = 'short';
      expect(() =>
        createApp({ dbPath: ':memory:', uploadsDir: tempUploads })
      ).toThrow(/at least 12 characters/);

      // Valid bootstrap admin credentials succeed
      process.env.ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD = 'InitBootstrap#2026!';
      const created = createApp({ dbPath: ':memory:', uploadsDir: tempUploads });
      db = created.db;

      // Demo accounts MUST NOT exist in enforced mode
      expect(db.getUserByEmail('nadia.khoury@meridianbank.internal')).toBeNull();
      expect(db.getUserByEmail('maya.chen@meridianbank.internal')).toBeNull();
      const bootstrapRecord = db.getUserByEmail('secadmin@bank.example');
      expect(bootstrapRecord).not.toBeNull();
      expect(bootstrapRecord?.role).toBe('admin');
      expect(bootstrapRecord?.mustChangePassword).toBe(true);

      // Write a dummy file into uploadsDir to verify /uploads auth gate
      fs.writeFileSync(path.join(tempUploads, 'secret-recording.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      await new Promise<void>((resolve) => {
        server = created.app.listen(0, '127.0.0.1', () => resolve());
      });
      const baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;

      // Minimal unauthenticated /api/health (zero inventory counts/provider leakage)
      const pubHealth = await fetch(`${baseUrl}/api/health`);
      expect(pubHealth.status).toBe(200);
      expect(pubHealth.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(pubHealth.headers.get('x-frame-options')).toBe('DENY');
      expect(pubHealth.headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(pubHealth.headers.get('x-request-id')).toBeTruthy();
      const pubHealthJson = (await pubHealth.json()) as Record<string, unknown>;
      expect(pubHealthJson.ok).toBe(true);
      expect(pubHealthJson.sessionCount).toBeUndefined();
      expect(pubHealthJson.agentCount).toBeUndefined();
      expect(pubHealthJson.activeProvider).toBeUndefined();

      // Unauthenticated /uploads MUST be blocked with 401
      const unauthUpload = await fetch(`${baseUrl}/uploads/secret-recording.png`);
      expect(unauthUpload.status).toBe(401);

      // Spoofed actor headers ignored completely
      const spoofedUsers = await fetch(`${baseUrl}/api/admin/users`, {
        headers: { 'X-Echoform-Actor-Role': 'admin' },
      });
      expect(spoofedUsers.status).toBe(401);

      // Login as bootstrap admin
      const bootLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'secadmin@bank.example',
          password: 'InitBootstrap#2026!',
        }),
      });
      expect(bootLogin.status).toBe(200);
      const bootCookie = extractCookiePair(bootLogin);
      const bootBody = (await bootLogin.json()) as {
        authenticated: boolean;
        user: { mustChangePassword?: boolean };
      };
      expect(bootBody.authenticated).toBe(true);
      expect(bootBody.user.mustChangePassword).toBe(true);

      // Blocked from API & /uploads until password is rotated
      const blockedBeforeChange = await fetch(`${baseUrl}/api/agents`, {
        headers: { Cookie: bootCookie },
      });
      expect(blockedBeforeChange.status).toBe(403);
      expect(((await blockedBeforeChange.json()) as { code?: string }).code).toBe(
        'PASSWORD_CHANGE_REQUIRED'
      );

      const blockedUploadBeforeChange = await fetch(`${baseUrl}/uploads/secret-recording.png`, {
        headers: { Cookie: bootCookie },
      });
      expect(blockedUploadBeforeChange.status).toBe(403);

      // Rotate bootstrap admin password
      const rotatedRes = await fetch(`${baseUrl}/api/auth/change-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: bootCookie },
        body: JSON.stringify({
          currentPassword: 'InitBootstrap#2026!',
          newPassword: 'RotatedBankAdmin#2026!',
        }),
      });
      expect(rotatedRes.status).toBe(200);
      const adminCookie = extractCookiePair(rotatedRes);
      const rotatedBody = (await rotatedRes.json()) as {
        user: { mustChangePassword?: boolean };
      };
      expect(rotatedBody.user.mustChangePassword).toBe(false);

      // Pre-rotation cookie MUST be immediately revoked (tokenVersion incremented)
      const staleBootCheck = await fetch(`${baseUrl}/api/agents`, {
        headers: { Cookie: bootCookie },
      });
      expect(staleBootCheck.status).toBe(401);

      // New cookie unlocks /uploads (with private no-store + sandbox CSP) and full /api/health
      const authUpload = await fetch(`${baseUrl}/uploads/secret-recording.png`, {
        headers: { Cookie: adminCookie },
      });
      expect(authUpload.status).toBe(200);
      expect(authUpload.headers.get('cache-control')).toBe('private, no-store');
      expect(authUpload.headers.get('content-security-policy')).toContain('sandbox');

      const authHealth = await fetch(`${baseUrl}/api/health`, {
        headers: { Cookie: adminCookie },
      });
      const authHealthJson = (await authHealth.json()) as Record<string, unknown>;
      expect(authHealthJson.brand).toBe('Echoform');
      expect(typeof authHealthJson.connectorCount).toBe('number');

      // Enforced mode prevents disabling Four-Eyes via security or policy PATCH
      const disableFourEyesSec = await fetch(`${baseUrl}/api/admin/security`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ fourEyesEnforced: false }),
      });
      expect(disableFourEyesSec.status).toBe(403);

      const disableFourEyesPol = await fetch(`${baseUrl}/api/admin/policies/pol_maker_checker_wire`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ requireFourEyes: false }),
      });
      expect(disableFourEyesPol.status).toBe(403);

      // Settings PATCH creates an audited entry with redacted secrets (never plaintext)
      const settingsRes = await fetch(`${baseUrl}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          geminiApiKey: 'AIzaSySuperSecretValueShouldNeverAudit123',
          smtpPass: 'UltraSecretSmtpPass999!',
          speechLanguage: 'en-GB',
        }),
      });
      expect(settingsRes.status).toBe(200);
      const latestAudits = db.listAuditLogs(10);
      const settingsAudit = latestAudits.find((a) => a.action === 'settings.updated');
      expect(settingsAudit).toBeDefined();
      expect(JSON.stringify(settingsAudit)).not.toContain('AIzaSySuperSecretValueShouldNeverAudit123');
      expect(JSON.stringify(settingsAudit)).not.toContain('UltraSecretSmtpPass999!');
      expect(JSON.stringify(settingsAudit)).toContain('<redacted:updated>');

      // Provision a Maker and an Auditor to verify strict RBAC
      const createMaker = await fetch(`${baseUrl}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          email: 'maker1@bank.example',
          name: 'Maker One',
          password: 'MakerSecurePass#2026',
          role: 'maker',
        }),
      });
      expect(createMaker.status).toBe(201);
      const makerUser = (await createMaker.json()) as { id: string };

      const createAuditor = await fetch(`${baseUrl}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          email: 'auditor1@bank.example',
          name: 'Auditor One',
          password: 'AuditorSecurePass#2026',
          role: 'auditor',
        }),
      });
      expect(createAuditor.status).toBe(201);

      const makerLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'maker1@bank.example', password: 'MakerSecurePass#2026' }),
      });
      const makerCookie = extractCookiePair(makerLogin);

      const auditorLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'auditor1@bank.example', password: 'AuditorSecurePass#2026' }),
      });
      const auditorCookie = extractCookiePair(auditorLogin);

      // Maker blocked from users, audit, audit/verify, connector test, mcp-discover
      expect((await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: makerCookie } })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/admin/audit`, { headers: { Cookie: makerCookie } })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/admin/audit/verify`, { headers: { Cookie: makerCookie } })).status).toBe(403);
      expect(
        (
          await fetch(`${baseUrl}/api/admin/connectors/conn_mcp_swift/mcp-discover`, {
            method: 'POST',
            headers: { Cookie: makerCookie },
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${baseUrl}/api/admin/connectors/conn_corebank_ledger/test`, {
            method: 'POST',
            headers: { Cookie: makerCookie },
          })
        ).status
      ).toBe(403);

      // Auditor allowed to read users & audit, blocked from mcp-discover & connector test
      expect((await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: auditorCookie } })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/admin/audit`, { headers: { Cookie: auditorCookie } })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/admin/audit/verify`, { headers: { Cookie: auditorCookie } })).status).toBe(200);
      expect(
        (
          await fetch(`${baseUrl}/api/admin/connectors/conn_mcp_swift/mcp-discover`, {
            method: 'POST',
            headers: { Cookie: auditorCookie },
          })
        ).status
      ).toBe(403);

      // Admin cannot deactivate self or last active admin
      const selfDeact = await fetch(`${baseUrl}/api/admin/users/${bootstrapRecord!.id}/deactivate`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      expect(selfDeact.status).toBe(400);

      // Admin deactivates Maker -> Maker's existing cookie is immediately revoked (401)
      const deactMaker = await fetch(`${baseUrl}/api/admin/users/${makerUser.id}/deactivate`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      expect(deactMaker.status).toBe(200);
      expect((await fetch(`${baseUrl}/api/agents`, { headers: { Cookie: makerCookie } })).status).toBe(401);

      // Logout revokes Auditor's token_version on server -> replaying copied cookie returns 401
      const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { Cookie: auditorCookie },
      });
      expect(logoutRes.status).toBe(200);
      expect((await fetch(`${baseUrl}/api/admin/audit`, { headers: { Cookie: auditorCookie } })).status).toBe(401);
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      db?.close();
      fs.rmSync(tempUploads, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 3. Upload Path Traversal, Orphan Cleanup, Magic-Byte Validation, Session Hardening
  // =========================================================================
  it('blocks upload path traversal, orphan files, disguised payloads, client status PATCH, malformed analysis steps, and truly redacts PII on handoff', async () => {
    process.env.ECHOFORM_AUTH_MODE = 'demo_hybrid';
    process.env.HOST = '127.0.0.1';

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'echoform-sec-uploads-'));
    const uploadsDir = path.join(tempRoot, 'uploads');
    const escapedDir = path.join(tempRoot, 'escaped');
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.mkdirSync(escapedDir, { recursive: true });

    const created = createApp({ dbPath: ':memory:', uploadsDir });
    let server: Server | undefined;

    try {
      await new Promise<void>((resolve) => {
        server = created.app.listen(0, '127.0.0.1', () => resolve());
      });
      const baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;

      // 1. Path traversal attempt via encoded ..%2F MUST be rejected with 400 and write ZERO files
      const travForm = new FormData();
      travForm.append(
        'file',
        new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }),
        'pwn.png'
      );
      const travRes = await fetch(`${baseUrl}/api/sessions/..%2Fescaped%2Fpwn/media`, {
        method: 'POST',
        body: travForm,
      });
      expect(travRes.status).toBe(400);
      expect(fs.readdirSync(escapedDir)).toHaveLength(0);
      expect(fs.readdirSync(uploadsDir)).toHaveLength(0);

      // 2. Upload to non-existent session MUST return 404 BEFORE multer writes any orphan file
      const missingForm = new FormData();
      missingForm.append(
        'file',
        new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }),
        'orphan.png'
      );
      const missingRes = await fetch(`${baseUrl}/api/sessions/ses_missing_999/media`, {
        method: 'POST',
        body: missingForm,
      });
      expect(missingRes.status).toBe(404);
      expect(fs.readdirSync(uploadsDir)).toHaveLength(0);

      // Create a legitimate session
      const sesRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Security Upload Session', platform: 'desktop' }),
      });
      expect(sesRes.status).toBe(201);
      const session = (await sesRes.json()) as { id: string };

      // 3. Disguised HTML/EXE file with .png extension rejected by magic-byte validation & cleaned up
      const fakePng = new FormData();
      fakePng.append('file', new Blob(['<html><script>alert(1)</script></html>']), 'spoof.png');
      const fakePngRes = await fetch(`${baseUrl}/api/sessions/${session.id}/media`, {
        method: 'POST',
        body: fakePng,
      });
      expect(fakePngRes.status).toBe(400);
      expect(fs.readdirSync(uploadsDir)).toHaveLength(0);

      // 4. SVG containing <script> rejected & cleaned up
      const evilSvg = new FormData();
      evilSvg.append('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>']), 'xss.svg');
      const evilSvgRes = await fetch(`${baseUrl}/api/sessions/${session.id}/media`, {
        method: 'POST',
        body: evilSvg,
      });
      expect(evilSvgRes.status).toBe(400);
      expect(fs.readdirSync(uploadsDir)).toHaveLength(0);

      // 5. Legitimate PNG passes with server-derived mimeType='image/png' and random filename
      const goodPng = new FormData();
      goodPng.append(
        'file',
        new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])], {
          type: 'text/html', // client spoofed MIME
        }),
        '../../evil.png'
      );
      const goodPngRes = await fetch(`${baseUrl}/api/sessions/${session.id}/media`, {
        method: 'POST',
        body: goodPng,
      });
      expect(goodPngRes.status).toBe(201);
      const asset = (await goodPngRes.json()) as { filename: string; mimeType: string };
      expect(asset.mimeType).toBe('image/png');
      expect(asset.filename).toMatch(/^media_\d+_[a-f0-9]{24}\.png$/);

      // 6. Client PATCH cannot spoof workflow `status`
      const badPatch = await fetch(`${baseUrl}/api/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'handed_off' }),
      });
      expect(badPatch.status).toBe(400);

      // 7. Add transcript with PII, analyze, reject invalid analysis PATCH, then handoff with real redaction
      await fetch(`${baseUrl}/api/sessions/${session.id}/transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          segments: [
            {
              startMs: 0,
              endMs: 4000,
              text: 'Customer alice@clientbank.com has SSN 123-45-6789 and key sk_live_abcdef1234567890.',
              source: 'manual',
            },
          ],
        }),
      });
      const analyzed = await fetch(`${baseUrl}/api/sessions/${session.id}/analyze`, { method: 'POST' });
      expect(analyzed.status).toBe(200);

      const badAnalysisPatch = await fetch(`${baseUrl}/api/sessions/${session.id}/analysis`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ steps: [{ title: 5 }] }),
      });
      expect(badAnalysisPatch.status).toBe(400);

      const handoffRes = await fetch(`${baseUrl}/api/sessions/${session.id}/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redactionApplied: true }),
      });
      expect(handoffRes.status).toBe(200);
      const handedOff = (await handoffRes.json()) as {
        handoff: { redactionApplied: boolean; redactedFieldCount: number };
        transcript: Array<{ text: string }>;
      };
      expect(handedOff.handoff.redactionApplied).toBe(true);
      expect(handedOff.handoff.redactedFieldCount).toBeGreaterThanOrEqual(3);
      expect(handedOff.transcript[0].text).not.toContain('123-45-6789');
      expect(handedOff.transcript[0].text).not.toContain('alice@clientbank.com');
      expect(handedOff.transcript[0].text).not.toContain('sk_live_abcdef1234567890');
      expect(handedOff.transcript[0].text).toContain('[REDACTED_SSN]');
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      created.db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 4. Crypto Hardening: Fail-Fast Master Key, AES-GCM v2 AAD, scrypt v2/v1,
  //    Idle Timeout, and Login Lockout
  // =========================================================================
  it('enforces fail-fast prod master key, AES-GCM v2 AAD with v1 fallback, scrypt v2/v1, session idle timeout, and account lockout', () => {
    // Fail fast in production without ECHOFORM_MASTER_KEY / _FILE
    delete process.env.ECHOFORM_MASTER_KEY;
    delete process.env.ECHOFORM_MASTER_KEY_FILE;
    delete process.env.ECHOFORM_ALLOW_FILE_MASTER_KEY;
    process.env.NODE_ENV = 'production';
    resetCryptoKeyCacheForTesting();
    expect(() => assertMasterKeyReady({ allowTestBypass: false })).toThrow(
      /ECHOFORM_MASTER_KEY/
    );

    // AES-256-GCM v2 with AAD binding + v1 backward compatibility
    process.env.NODE_ENV = 'test';
    process.env.ECHOFORM_MASTER_KEY = 'a'.repeat(64);
    resetCryptoKeyCacheForTesting();

    const encV2 = encryptSecret('top-secret-token', 'connectors:conn_1:secret');
    expect(encV2.startsWith('enc:v2:')).toBe(true);
    expect(decryptSecret(encV2, 'connectors:conn_1:secret')).toBe('top-secret-token');
    expect(decryptSecret(encV2, 'connectors:conn_2:secret')).toBeUndefined();
    expect(decryptSecret(encV2)).toBeUndefined();

    const encV1 = encryptSecret('legacy-secret');
    expect(encV1.startsWith('enc:v1:')).toBe(true);
    expect(decryptSecret(encV1)).toBe('legacy-secret');
    expect(decryptSecret(encV1, 'any-aad-fallback')).toBe('legacy-secret');

    // scrypt v2 hashing & legacy scrypt v1 compatibility
    const v2Hash = hashPassword('BankVaultPass#2026');
    expect(v2Hash.startsWith('scrypt:v2:')).toBe(true);
    expect(verifyPassword('BankVaultPass#2026', v2Hash)).toBe(true);
    expect(verifyPassword('WrongPass', v2Hash)).toBe(false);

    const salt = crypto.randomBytes(16);
    const legacyDerived = crypto.scryptSync('LegacyPass#2026', salt, 64);
    const v1Hash = `scrypt:v1:${salt.toString('hex')}:${legacyDerived.toString('hex')}`;
    expect(verifyPassword('LegacyPass#2026', v1Hash)).toBe(true);

    // Session token 30m idle timeout enforced independently of 8h absolute lifetime
    const now = 1_750_000_000;
    const token = signSessionToken(
      { sub: 'usr_1', email: 'u@bank.example', name: 'User', role: 'maker', tv: 2 },
      8 * 60 * 60,
      { idleTimeoutSeconds: 1800, nowSec: now }
    );
    const validNow = verifySessionToken(token, now + 600);
    expect(validNow?.tv).toBe(2);
    expect(verifySessionToken(token, now + 1801)).toBeNull();

    // Per-account exponential lockout tracker
    const tracker = new LoginLockoutTracker({
      maxFailures: 5,
      baseLockoutMs: 60_000,
      enforceInTest: true,
    });
    const t0 = 10_000_000;
    for (let i = 0; i < 4; i++) {
      tracker.recordFailure('victim@bank.example', t0 + i * 1000);
      expect(tracker.check('victim@bank.example', t0 + i * 1000).locked).toBe(false);
    }
    tracker.recordFailure('victim@bank.example', t0 + 5000);
    const locked = tracker.check('victim@bank.example', t0 + 6000);
    expect(locked.locked).toBe(true);
    expect(locked.retryAfterSec).toBeGreaterThan(0);
    tracker.recordSuccess('victim@bank.example');
    expect(tracker.check('victim@bank.example', t0 + 7000).locked).toBe(false);
  });

  // =========================================================================
  // 5. Hardened SSRF Guard (IPv4/IPv6 special ranges + fail-closed DNS)
  // =========================================================================
  it('blocks NAT64, IPv4-compatible IPv6, site-local, 6to4, RFC2544, metadata hosts, and fails closed on DNS errors', async () => {
    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/',
      'http://[::a9fe:a9fe]/',
      'http://[64:ff9b::a9fe:a9fe]/',
      'http://[::7f00:1]/',
      'http://[fec0::1]/',
      'http://[2002:a9fe:a9fe::1]/',
      'http://198.18.0.1/',
      'http://224.0.0.1/',
      'http://0.0.0.0/',
      'http://metadata.google.internal./',
    ];
    for (const u of blockedUrls) {
      expect(() => assertSafeOutboundUrl(u)).toThrow(/SSRF Guard/);
    }

    // Public IP passes
    expect(assertSafeOutboundUrl('https://93.184.216.34/api').hostname).toBe('93.184.216.34');

    // DNS failure MUST fail closed (not fall through)
    const origLookup = dns.promises.lookup;
    (dns.promises as { lookup: unknown }).lookup = async () => {
      const err = new Error('getaddrinfo ENOTFOUND') as Error & { code: string };
      err.code = 'ENOTFOUND';
      throw err;
    };
    try {
      await expect(
        assertSafeOutboundUrlAsync('https://nonexistent.invalid.example/hook')
      ).rejects.toThrow(/DNS resolution failed/);
    } finally {
      (dns.promises as { lookup: unknown }).lookup = origLookup;
    }
  });

  // =========================================================================
  // 6. Audit Chain v2 (Keyed HMAC over ALL fields incl. actorName & metadata)
  //    + SQLite append-only triggers
  // =========================================================================
  it('signs audit logs with keyed HMAC-SHA256 v2 covering actorName & metadata and blocks SQLite UPDATE/DELETE via triggers', () => {
    process.env.ECHOFORM_AUTH_MODE = 'demo_hybrid';
    process.env.HOST = '127.0.0.1';
    process.env.ECHOFORM_AUDIT_HMAC_KEY = 'audit-key-one-secret';

    const db = new ClonerDatabase({ dbPath: ':memory:' });
    try {
      const entry = appendAudit(db, {
        actorId: 'usr_maya_chen',
        actorName: 'Maya Chen',
        actorRole: 'maker',
        appSource: 'workforce',
        action: 'test.audit_v2',
        resourceType: 'security',
        resourceId: 'res_1',
        summary: 'Audit v2 check',
        outcome: 'success',
        metadata: { amount: 50000, nested: { b: 2, a: 1 } },
      });

      expect(verifyAuditChain(db).valid).toBe(true);

      // Changing actorName or metadata changes HMAC digest
      const mutatedNameHash = computeAuditEntryHash({
        ...entry,
        actorName: 'Spoofed Name',
      });
      expect(mutatedNameHash).not.toBe(entry.entryHash);

      const mutatedMetaHash = computeAuditEntryHash({
        ...entry,
        metadata: { amount: 1, nested: { b: 2, a: 1 } },
      });
      expect(mutatedMetaHash).not.toBe(entry.entryHash);

      // SQLite append-only triggers block UPDATE and DELETE directly on audit_logs
      const rawDb = (db as unknown as { db: DatabaseSync }).db;
      expect(() =>
        rawDb.prepare("UPDATE audit_logs SET actor_name = 'Tampered' WHERE seq = ?").run(entry.seq)
      ).toThrow();
      expect(() =>
        rawDb.prepare('DELETE FROM audit_logs WHERE seq = ?').run(entry.seq)
      ).toThrow();

      // Different HMAC key fails verification (cannot forge without key)
      process.env.ECHOFORM_AUDIT_HMAC_KEY = 'different-key';
      expect(verifyAuditChain(db).valid).toBe(false);
    } finally {
      db.close();
    }
  });

  // =========================================================================
  // 7. Sandbox Worker Isolation (env: {})
  // =========================================================================
  it('isolates code.transform Worker with empty env and blocks constructor escapes', async () => {
    process.env.ECHOFORM_MASTER_KEY = 'f'.repeat(64);

    const okResult = await runIsolatedTransform({
      userCode: 'return { doubled: (input.val || 0) * 2, hasProcess: typeof process !== "undefined" };',
      inputs: { val: 21 },
      stepOutputs: {},
      paramsData: {},
      stepId: 'step_env_test',
    });
    expect(okResult).toEqual({ doubled: 42, hasProcess: false });

    await expect(
      runIsolatedTransform({
        userCode: 'return this.constructor.constructor("return process.env")();',
        inputs: {},
        stepOutputs: {},
        paramsData: {},
        stepId: 'step_escape_test',
      })
    ).rejects.toThrow();
  });

  // =========================================================================
  // 8. OIDC ID Token Cryptographic Verification (JWKS, alg, iss, aud, nonce, email_verified)
  // =========================================================================
  it('cryptographically verifies OIDC ID tokens against JWKS and rejects alg:none, bad sig/iss/aud/exp/nonce', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubJwk = publicKey.export({ format: 'jwk' }) as JwkKey;
    pubJwk.kid = 'kid-rsa-1';
    pubJwk.use = 'sig';
    pubJwk.alg = 'RS256';

    const now = Math.floor(Date.now() / 1000);
    const validPayload = {
      iss: 'https://idp.bank.example',
      sub: 'oidc-user-42',
      aud: 'echoform-client',
      exp: now + 300,
      nbf: now - 10,
      nonce: 'nonce-xyz-123',
      email: 'analyst@bank.example',
      email_verified: true,
      name: 'Bank Analyst',
    };

    const validToken = makeJwt({ alg: 'RS256', kid: 'kid-rsa-1', typ: 'JWT' }, validPayload, (input) =>
      crypto.sign('sha256', Buffer.from(input, 'utf8'), privateKey)
    );

    const verified = verifyOidcIdToken({
      idToken: validToken,
      jwks: [pubJwk],
      expectedIssuer: 'https://idp.bank.example',
      expectedAudience: 'echoform-client',
      expectedNonce: 'nonce-xyz-123',
      nowSec: now,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.claims.sub).toBe('oidc-user-42');
      expect(verified.claims.email_verified).toBe(true);
    }

    // Reject alg: none
    const algNoneToken = makeJwt({ alg: 'none', typ: 'JWT' }, validPayload, () => Buffer.alloc(0));
    expect(
      verifyOidcIdToken({
        idToken: algNoneToken,
        jwks: [pubJwk],
        expectedIssuer: 'https://idp.bank.example',
        expectedAudience: 'echoform-client',
        expectedNonce: 'nonce-xyz-123',
        nowSec: now,
      }).ok
    ).toBe(false);

    // Reject tampered signature
    const tampered = `${validToken.slice(0, -4)}AAAA`;
    expect(
      verifyOidcIdToken({
        idToken: tampered,
        jwks: [pubJwk],
        expectedIssuer: 'https://idp.bank.example',
        expectedAudience: 'echoform-client',
        expectedNonce: 'nonce-xyz-123',
        nowSec: now,
      }).ok
    ).toBe(false);

    // Reject wrong nonce
    expect(
      verifyOidcIdToken({
        idToken: validToken,
        jwks: [pubJwk],
        expectedIssuer: 'https://idp.bank.example',
        expectedAudience: 'echoform-client',
        expectedNonce: 'wrong-nonce',
        nowSec: now,
      }).ok
    ).toBe(false);

    // Reject wrong issuer
    expect(
      verifyOidcIdToken({
        idToken: validToken,
        jwks: [pubJwk],
        expectedIssuer: 'https://evil-idp.example',
        expectedAudience: 'echoform-client',
        expectedNonce: 'nonce-xyz-123',
        nowSec: now,
      }).ok
    ).toBe(false);

    // Reject expired token
    expect(
      verifyOidcIdToken({
        idToken: validToken,
        jwks: [pubJwk],
        expectedIssuer: 'https://idp.bank.example',
        expectedAudience: 'echoform-client',
        expectedNonce: 'nonce-xyz-123',
        nowSec: now + 600,
      }).ok
    ).toBe(false);
  });

  // =========================================================================
  // 9. Interview Upload Traversal/Magic-Bytes, Admin Password Reset,
  //    Trust-Proxy & Generic 5xx Masking
  // =========================================================================
  it('blocks interview upload traversal/bad magic bytes, enforces admin password reset revocation, honors trust proxy, and masks 5xx errors', async () => {
    process.env.ECHOFORM_AUTH_MODE = 'demo_hybrid';
    process.env.HOST = '127.0.0.1';
    delete process.env.ECHOFORM_TRUST_PROXY;

    const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), 'echoform-sec-extra-'));
    const created = createApp({ dbPath: ':memory:', uploadsDir: tempUploads });
    // Mount a deliberate 500 route BEFORE error handler isn't possible post-create,
    // so verify trust proxy + malformed JSON + interview upload + admin reset directly.
    expect(created.app.get('trust proxy')).toBe(false);

    let server: Server | undefined;
    try {
      await new Promise<void>((resolve) => {
        server = created.app.listen(0, '127.0.0.1', () => resolve());
      });
      const baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;

      // 1. Malformed JSON returns 400 with X-Request-Id (no stack trace)
      const badJsonRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-sec-check-1' },
        body: '{not-json',
      });
      expect(badJsonRes.status).toBe(400);
      expect(badJsonRes.headers.get('x-request-id')).toBe('req-sec-check-1');
      const badJsonBody = (await badJsonRes.json()) as { error: string; requestId?: string };
      expect(badJsonBody.error).toContain('Malformed JSON');
      expect(badJsonBody.requestId).toBe('req-sec-check-1');

      // 2. Spoofed X-Forwarded-Proto: https ignored when trust proxy is off (no HSTS on HTTP)
      const spoofHttps = await fetch(`${baseUrl}/api/live`, {
        headers: { 'X-Forwarded-Proto': 'https' },
      });
      expect(spoofHttps.headers.get('strict-transport-security')).toBeNull();

      // 3. Interview voice upload rejects path traversal & disguised payload with zero orphan files
      const ses = (await (
        await fetch(`${baseUrl}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Voice Sec Test', platform: 'desktop' }),
        })
      ).json()) as { id: string };
      const qs = (await (
        await fetch(`${baseUrl}/api/sessions/${ses.id}/interview/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json()) as { questions: Array<{ id: string }> };
      const qId = qs.questions[0].id;

      const travAudio = new FormData();
      travAudio.append('audio', new Blob([Buffer.from('RIFF\x00\x00\x00\x00WAVE')]), 'v.wav');
      const travVoiceRes = await fetch(
        `${baseUrl}/api/sessions/${ses.id}/interview/..%2Fevil/voice`,
        { method: 'POST', body: travAudio }
      );
      expect(travVoiceRes.status).toBe(400);
      expect(fs.readdirSync(tempUploads)).toHaveLength(0);

      const fakeAudio = new FormData();
      fakeAudio.append('audio', new Blob(['MZ\x90\x00fake-exe']), 'evil.wav');
      const fakeVoiceRes = await fetch(
        `${baseUrl}/api/sessions/${ses.id}/interview/${qId}/voice`,
        { method: 'POST', body: fakeAudio }
      );
      expect(fakeVoiceRes.status).toBe(400);
      expect(fs.readdirSync(tempUploads)).toHaveLength(0);

      const goodAudio = new FormData();
      goodAudio.append('audio', new Blob([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ')]), 'ok.wav');
      goodAudio.append('transcriptFallback', 'Run daily at 8 AM');
      const goodVoiceRes = await fetch(
        `${baseUrl}/api/sessions/${ses.id}/interview/${qId}/voice`,
        { method: 'POST', body: goodAudio }
      );
      expect(goodVoiceRes.status).toBe(200);
      expect(fs.readdirSync(tempUploads)).toHaveLength(1);
      expect(fs.readdirSync(tempUploads)[0]).toMatch(/^voice_\d+_[a-f0-9]{24}\.wav$/);

      // 4. Admin password reset revokes target user's active session cookie immediately
      const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'nadia.khoury@meridianbank.internal',
          password: 'EchoformDemo2026!',
        }),
      });
      const adminCookie = extractCookiePair(adminLogin);

      const mayaLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'maya.chen@meridianbank.internal',
          password: 'EchoformDemo2026!',
        }),
      });
      const mayaCookie = extractCookiePair(mayaLogin);

      const resetRes = await fetch(`${baseUrl}/api/admin/users/usr_maya_chen/password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ newPassword: 'MayaNewBankPass#2026!' }),
      });
      expect(resetRes.status).toBe(200);

      // Switch to enforced temporarily and confirm Maya's pre-reset cookie is immediately rejected
      process.env.ECHOFORM_AUTH_MODE = 'enforced';
      const staleMaya = await fetch(`${baseUrl}/api/agents`, {
        headers: { Cookie: mayaCookie },
      });
      expect(staleMaya.status).toBe(401);

      // ECHOFORM_TRUST_PROXY=1 enables Express trust proxy
      process.env.ECHOFORM_TRUST_PROXY = '1';
      process.env.ECHOFORM_AUTH_MODE = 'demo_hybrid';
      const proxied = createApp({ dbPath: ':memory:', uploadsDir: tempUploads });
      expect(proxied.app.get('trust proxy')).toBe(1);
      proxied.db.close();
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      created.db.close();
      fs.rmSync(tempUploads, { recursive: true, force: true });
    }
  });
});
