import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AuthSessionState, AuthUser, UserRole } from '@cloner/shared';
import type { ClonerDatabase, DbAuthUser } from '../db/database.js';
import {
  DEFAULT_ACTOR,
  HOST_SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  getAuthMode,
  resolveVerifiedActor,
} from '../services/actorContext.js';
import { appendAudit } from '../services/auditService.js';
import {
  SESSION_ABSOLUTE_TTL_SEC,
  getEncryptionStatus,
  hashPassword,
  signOidcStateCookie,
  signSessionToken,
  verifyDummyPassword,
  verifyOidcStateCookie,
  verifyPassword,
} from '../services/cryptoService.js';
import {
  LoginLockoutTracker,
  assertSafeOutboundUrlAsync,
  createRateLimiter,
  isRequestSecure,
  parseCookies,
  safePinnedHttpRequest,
} from '../services/securityMiddleware.js';

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(200),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(12, 'New password must be at least 12 characters').max(200),
});

const demoSwitchSchema = z.object({
  role: z.enum(['maker', 'checker', 'admin', 'auditor']),
});

export function validatePasswordComplexity(password: string): string | null {
  if (password.length < 12) {
    return 'Password must be at least 12 characters long.';
  }
  let classes = 0;
  if (/[a-z]/.test(password)) classes += 1;
  if (/[A-Z]/.test(password)) classes += 1;
  if (/[0-9]/.test(password)) classes += 1;
  if (/[^a-zA-Z0-9]/.test(password)) classes += 1;
  if (classes < 3) {
    return 'Password must include at least 3 of: lowercase, uppercase, digits, and symbols.';
  }
  return null;
}

export function setSessionCookie(
  req: Request,
  res: Response,
  user: AuthUser,
  tokenVersion = 0,
  options?: { absoluteExp?: number; jti?: string }
): void {
  const nowSec = Math.floor(Date.now() / 1000);
  const absExp = options?.absoluteExp ?? nowSec + SESSION_ABSOLUTE_TTL_SEC;
  const maxAge = Math.max(1, absExp - nowSec);

  const token = signSessionToken(
    {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      tv: tokenVersion,
      jti: options?.jti,
    },
    SESSION_ABSOLUTE_TTL_SEC,
    { nowSec, absoluteExp: absExp }
  );
  const secure = isRequestSecure(req);
  const cookieName = secure ? HOST_SESSION_COOKIE_NAME : SESSION_COOKIE_NAME;

  const parts = [
    `${cookieName}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAge}`,
  ];
  if (secure) {
    parts.push('Secure');
  }
  res.append('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  res.append(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`
  );
  if (isRequestSecure(req)) {
    res.append(
      'Set-Cookie',
      `${HOST_SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure`
    );
  }
}

function buildSessionState(
  authenticated: boolean,
  user: AuthUser | DbAuthUser
): AuthSessionState & { user: AuthUser & { mustChangePassword?: boolean } } {
  return {
    authenticated,
    authMode: getAuthMode(),
    encryptionAtRest: getEncryptionStatus().enabled,
    user,
  };
}

async function fallbackDemoUser(db: ClonerDatabase, req: Request): Promise<AuthUser> {
  const headerId = req.header('X-Echoform-Actor-Id')?.trim();
  if (headerId) {
    const byId = await db.getUserById(headerId);
    if (byId) {
      const { passwordHash: _p, tokenVersion: _tv, ...safe } = byId;
      return safe;
    }
  }

  const headerRole = req.header('X-Echoform-Actor-Role')?.trim().toLowerCase() as
    | UserRole
    | undefined;
  if (headerRole && ['maker', 'checker', 'admin', 'auditor'].includes(headerRole)) {
    const byRole = await db.getUserByRole(headerRole);
    if (byRole) return byRole;
  }

  const mayaById = await db.getUserById(DEFAULT_ACTOR.id);
  if (mayaById) {
    const { passwordHash: _p, tokenVersion: _tv, ...safe } = mayaById;
    return safe;
  }
  const mayaByRole = await db.getUserByRole('maker');
  if (mayaByRole) {
    return mayaByRole;
  }

  return {
    id: DEFAULT_ACTOR.id,
    email: DEFAULT_ACTOR.email ?? 'maya.chen@meridianbank.internal',
    name: DEFAULT_ACTOR.name,
    role: DEFAULT_ACTOR.role,
    title: 'Senior Wire Operations Analyst',
    department: 'Global Treasury & Settlements',
    active: true,
    createdAt: new Date().toISOString(),
  };
}

// ==================== OIDC JWT / JWKS VERIFICATION ====================

export interface OidcVerifiedClaims {
  sub: string;
  iss: string;
  aud: string | string[];
  exp: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  groups?: string[];
  roles?: string[];
}

export interface JwkKey {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  [key: string]: unknown;
}

const ALLOWED_OIDC_ALGS = new Set([
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
]);

function verifyJwtSignatureWithJwk(
  alg: string,
  signingInput: string,
  signatureB64Url: string,
  jwk: JwkKey
): boolean {
  if (!ALLOWED_OIDC_ALGS.has(alg)) return false;
  let pubKey: crypto.KeyObject;
  try {
    pubKey = crypto.createPublicKey({
      key: jwk as unknown as crypto.JsonWebKey,
      format: 'jwk',
    });
  } catch {
    return false;
  }

  const data = Buffer.from(signingInput, 'utf8');
  const sig = Buffer.from(signatureB64Url, 'base64url');

  try {
    if (alg === 'EdDSA') {
      return crypto.verify(null, data, pubKey, sig);
    }
    const hashBits = alg.slice(2); // '256' | '384' | '512'
    const digestAlg = `sha${hashBits}`;
    if (alg.startsWith('RS')) {
      return crypto.verify(digestAlg, data, pubKey, sig);
    }
    if (alg.startsWith('PS')) {
      return crypto.verify(
        digestAlg,
        data,
        {
          key: pubKey,
          padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
          saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
        },
        sig
      );
    }
    if (alg.startsWith('ES')) {
      return crypto.verify(
        digestAlg,
        data,
        { key: pubKey, dsaEncoding: 'ieee-p1363' },
        sig
      );
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Cryptographically verifies an OIDC ID token against a JWKS key set and validates
 * `alg`, `iss`, `aud` (+ `azp`), `exp`, `nbf`, `nonce`, and `sub`.
 */
export function verifyOidcIdToken(params: {
  idToken: string;
  jwks: JwkKey[];
  expectedIssuer: string;
  expectedAudience: string;
  expectedNonce: string;
  nowSec?: number;
}): { ok: true; claims: OidcVerifiedClaims } | { ok: false; error: string } {
  const parts = params.idToken.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, error: 'Malformed OIDC ID token.' };
  }

  let header: { alg?: unknown; kid?: unknown; typ?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as {
      alg?: unknown;
      kid?: unknown;
      typ?: unknown;
    };
    const decoded = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return { ok: false, error: 'Invalid OIDC ID token payload.' };
    }
    payload = decoded as Record<string, unknown>;
  } catch {
    return { ok: false, error: 'Unable to parse OIDC ID token.' };
  }

  const alg = typeof header.alg === 'string' ? header.alg : '';
  if (!ALLOWED_OIDC_ALGS.has(alg)) {
    return { ok: false, error: `Unsupported or insecure OIDC ID token algorithm "${alg}".` };
  }

  const kid = typeof header.kid === 'string' ? header.kid : undefined;
  const candidateKeys = kid
    ? params.jwks.filter((k) => k.kid === kid && (!k.use || k.use === 'sig'))
    : params.jwks.filter((k) => !k.use || k.use === 'sig');

  if (candidateKeys.length === 0) {
    return { ok: false, error: 'No matching signing key found in OIDC JWKS.' };
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  const sigValid = candidateKeys.some((k) =>
    verifyJwtSignatureWithJwk(alg, signingInput, parts[2], k)
  );
  if (!sigValid) {
    return { ok: false, error: 'OIDC ID token signature verification failed.' };
  }

  const normalizedExpectedIss = params.expectedIssuer.trim().replace(/\/+$/, '');
  const actualIss = typeof payload.iss === 'string' ? payload.iss.trim().replace(/\/+$/, '') : '';
  if (!actualIss || actualIss !== normalizedExpectedIss) {
    return { ok: false, error: 'OIDC ID token issuer (iss) mismatch.' };
  }

  const aud = payload.aud;
  const audValid =
    aud === params.expectedAudience ||
    (Array.isArray(aud) &&
      aud.includes(params.expectedAudience) &&
      (aud.length === 1 || payload.azp === params.expectedAudience));
  if (!audValid) {
    return { ok: false, error: 'OIDC ID token audience (aud/azp) mismatch.' };
  }

  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const skewSec = 60;
  if (typeof payload.exp !== 'number' || payload.exp + skewSec <= nowSec) {
    return { ok: false, error: 'OIDC ID token has expired.' };
  }
  if (typeof payload.nbf === 'number' && payload.nbf - skewSec > nowSec) {
    return { ok: false, error: 'OIDC ID token is not yet valid (nbf).' };
  }

  const tokenNonce = typeof payload.nonce === 'string' ? payload.nonce : '';
  const expectedNonceBuf = Buffer.from(params.expectedNonce, 'utf8');
  const actualNonceBuf = Buffer.from(tokenNonce, 'utf8');
  if (
    !tokenNonce ||
    expectedNonceBuf.length !== actualNonceBuf.length ||
    !crypto.timingSafeEqual(expectedNonceBuf, actualNonceBuf)
  ) {
    return { ok: false, error: 'OIDC ID token nonce mismatch.' };
  }

  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  if (!sub) {
    return { ok: false, error: 'OIDC ID token missing subject (sub).' };
  }

  return {
    ok: true,
    claims: {
      sub,
      iss: actualIss,
      aud: aud as string | string[],
      exp: payload.exp,
      nonce: tokenNonce,
      email: typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : undefined,
      email_verified: payload.email_verified === true,
      name: typeof payload.name === 'string' ? payload.name.trim() : undefined,
      groups: Array.isArray(payload.groups)
        ? payload.groups.filter((g): g is string => typeof g === 'string')
        : undefined,
      roles: Array.isArray(payload.roles)
        ? payload.roles.filter((r): r is string => typeof r === 'string')
        : undefined,
    },
  };
}

function resolveOidcProvisionedRole(claims: OidcVerifiedClaims): UserRole {
  const memberships = new Set([
    ...(claims.groups ?? []),
    ...(claims.roles ?? []),
  ]);
  const adminGroup = process.env.ECHOFORM_OIDC_ADMIN_GROUP?.trim();
  const checkerGroup = process.env.ECHOFORM_OIDC_CHECKER_GROUP?.trim();
  const auditorGroup = process.env.ECHOFORM_OIDC_AUDITOR_GROUP?.trim();

  if (adminGroup && memberships.has(adminGroup)) return 'admin';
  if (checkerGroup && memberships.has(checkerGroup)) return 'checker';
  if (auditorGroup && memberships.has(auditorGroup)) return 'auditor';

  const defaultRole = process.env.ECHOFORM_OIDC_DEFAULT_ROLE?.trim().toLowerCase();
  if (defaultRole === 'auditor' || defaultRole === 'checker' || defaultRole === 'maker') {
    return defaultRole;
  }
  return 'maker';
}

export function createAuthRouter(db: ClonerDatabase): Router {
  const router = Router();
  const loginLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
    keyPrefix: 'auth-login',
  });
  const loginLockout = new LoginLockoutTracker({
    maxFailures: 5,
    windowMs: 15 * 60_000,
    baseLockoutMs: 60_000,
    maxLockoutMs: 15 * 60_000,
  });

  // Throttle unauthenticated failed-login audit rows per (ip, email) to prevent audit flooding
  const failedAuditBuckets = new Map<string, { count: number; windowStartMs: number }>();
  const shouldAuditFailedLogin = (ip: string, email: string): boolean => {
    const now = Date.now();
    if (failedAuditBuckets.size > 5_000) {
      for (const [k, v] of failedAuditBuckets.entries()) {
        if (now - v.windowStartMs > 60_000) failedAuditBuckets.delete(k);
      }
    }
    const key = `${ip}|${email}`;
    const existing = failedAuditBuckets.get(key);
    if (!existing || now - existing.windowStartMs > 60_000) {
      failedAuditBuckets.set(key, { count: 1, windowStartMs: now });
      return true;
    }
    existing.count += 1;
    return existing.count <= 5;
  };

  // GET /api/auth/me
  router.get('/me', async (req, res, next) => {
    try {
      const verifiedActor = await resolveVerifiedActor(req, db);
      if (verifiedActor.authenticated) {
        const dbUser = await db.getUserById(verifiedActor.id);
        if (dbUser && dbUser.active) {
          const { passwordHash: _p, tokenVersion: _tv, ...safeUser } = dbUser;
          res.json(buildSessionState(true, safeUser));
          return;
        }
      }

      const authMode = getAuthMode();
      if (authMode === 'enforced') {
        res.json(
          buildSessionState(false, {
            id: 'usr_unauthenticated',
            email: '',
            name: 'Unauthenticated',
            role: 'auditor',
            title: 'Sign-In Required',
            department: '',
            active: false,
            createdAt: new Date().toISOString(),
          })
        );
        return;
      }

      const demoUser = await fallbackDemoUser(db, req);
      res.json(buildSessionState(false, demoUser));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/auth/login
  router.post('/login', loginLimiter, async (req, res, next) => {
    try {
      const parsed = loginSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Valid email and password are required',
        });
        return;
      }

      const normalizedEmail = parsed.data.email.toLowerCase();
      const lockoutStatus = await loginLockout.checkAsync(normalizedEmail);
      if (lockoutStatus.locked) {
        res.setHeader('Retry-After', String(lockoutStatus.retryAfterSec));
        res.status(429).json({
          error: 'Account temporarily locked due to repeated failed login attempts. Try again later.',
        });
        return;
      }

      const record = await db.getUserByEmail(normalizedEmail);
      let passwordOk = false;
      if (!record) {
        // Equalize CPU work for unknown emails to mitigate timing-based account enumeration
        verifyDummyPassword(parsed.data.password);
      } else {
        passwordOk = verifyPassword(parsed.data.password, record.passwordHash);
      }

      if (!record || !record.active || !passwordOk) {
        await loginLockout.recordFailureAsync(normalizedEmail);
        const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
        if (shouldAuditFailedLogin(clientIp, normalizedEmail)) {
          await appendAudit(db, {
            actorId: record?.id ?? 'usr_unknown',
            actorName: record?.name ?? normalizedEmail,
            actorRole: record?.role ?? 'auditor',
            appSource: 'admin',
            action: 'auth.login_failed',
            resourceType: 'security',
            resourceId: normalizedEmail,
            summary: `Failed password login attempt for ${normalizedEmail}.`,
            outcome: 'blocked',
            metadata: { email: normalizedEmail },
          });
        }
        res.status(401).json({ error: 'Invalid email or password' });
        return;
      }

      await loginLockout.recordSuccessAsync(normalizedEmail);

      const updatedUser = (await db.updateUserLastLogin(record.id)) ?? {
        id: record.id,
        email: record.email,
        name: record.name,
        role: record.role,
        title: record.title,
        department: record.department,
        active: record.active,
        createdAt: record.createdAt,
        lastLoginAt: new Date().toISOString(),
        mustChangePassword: record.mustChangePassword,
      };

      setSessionCookie(req, res, updatedUser, record.tokenVersion);

      await appendAudit(db, {
        actorId: updatedUser.id,
        actorName: updatedUser.name,
        actorRole: updatedUser.role,
        appSource: 'admin',
        action: 'auth.login',
        resourceType: 'security',
        resourceId: updatedUser.id,
        summary: `${updatedUser.name} (${updatedUser.role}) authenticated via scrypt credentials and received a signed HttpOnly session cookie.`,
        outcome: 'success',
        metadata: {
          email: updatedUser.email,
          authMode: getAuthMode(),
          mustChangePassword: record.mustChangePassword,
        },
      });

      res.json(buildSessionState(true, updatedUser));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/auth/change-password
  router.post('/change-password', loginLimiter, async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      if (getAuthMode() === 'enforced' && !actor.authenticated) {
        res.status(401).json({ error: 'Authentication required to change password.' });
        return;
      }

      const dbUser = await db.getUserById(actor.id);
      if (!dbUser || !dbUser.active) {
        res.status(401).json({ error: 'Authenticated user account not found or inactive.' });
        return;
      }

      const parsed = changePasswordSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Current and new passwords are required',
        });
        return;
      }

      if (!verifyPassword(parsed.data.currentPassword, dbUser.passwordHash)) {
        res.status(401).json({ error: 'Current password is incorrect.' });
        return;
      }

      if (parsed.data.newPassword === parsed.data.currentPassword) {
        res.status(400).json({ error: 'New password must be different from your current password.' });
        return;
      }

      const complexityError = validatePasswordComplexity(parsed.data.newPassword);
      if (complexityError) {
        res.status(400).json({ error: complexityError });
        return;
      }

      const updatedUser = await db.updateUserPassword(
        dbUser.id,
        hashPassword(parsed.data.newPassword),
        false
      );
      if (!updatedUser) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }

      const refreshed = await db.getUserById(dbUser.id);
      const newVersion = refreshed?.tokenVersion ?? dbUser.tokenVersion + 1;
      setSessionCookie(req, res, updatedUser, newVersion);

      await appendAudit(db, {
        actorId: updatedUser.id,
        actorName: updatedUser.name,
        actorRole: updatedUser.role,
        appSource: 'admin',
        action: 'auth.password_changed',
        resourceType: 'security',
        resourceId: updatedUser.id,
        summary: `${updatedUser.name} (${updatedUser.role}) rotated password and invalidated prior sessions.`,
        outcome: 'success',
        metadata: { email: updatedUser.email, clearedMustChangePassword: dbUser.mustChangePassword },
      });

      res.json(buildSessionState(true, updatedUser));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/auth/demo-switch
  router.post('/demo-switch', async (req, res, next) => {
    try {
      if (getAuthMode() === 'enforced') {
        res.status(403).json({
          error:
            'Demo role switching is disabled in enforced auth mode (demo_hybrid requires explicit loopback opt-in).',
        });
        return;
      }

      const parsed = demoSwitchSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error:
            parsed.error.issues[0]?.message ??
            'Valid role (maker, checker, admin, auditor) is required',
        });
        return;
      }

      const user = await db.getUserByRole(parsed.data.role);
      if (!user) {
        res.status(404).json({ error: `No active demo user found for role "${parsed.data.role}"` });
        return;
      }

      const withSecrets = await db.getUserById(user.id);
      const updatedUser = (await db.updateUserLastLogin(user.id)) ?? user;
      setSessionCookie(req, res, updatedUser, withSecrets?.tokenVersion ?? 0);

      await appendAudit(db, {
        actorId: updatedUser.id,
        actorName: updatedUser.name,
        actorRole: updatedUser.role,
        appSource: 'admin',
        action: 'auth.demo_switch',
        resourceType: 'security',
        resourceId: updatedUser.id,
        summary: `Demo session switched to ${updatedUser.name} (${updatedUser.role}) with signed HttpOnly cookie.`,
        outcome: 'success',
        metadata: { email: updatedUser.email, role: updatedUser.role },
      });

      res.json(buildSessionState(true, updatedUser));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/auth/logout
  router.post('/logout', async (req, res, next) => {
    try {
      const existing = await resolveVerifiedActor(req, db);
      clearSessionCookie(req, res);
      if (existing.authenticated && existing.authSource === 'cookie') {
        // Server-side revocation: bump per-user token_version so any copied cookie is immediately invalid
        await db.bumpUserTokenVersion(existing.id);
        await appendAudit(db, {
          actorId: existing.id,
          actorName: existing.name,
          actorRole: existing.role,
          appSource: 'admin',
          action: 'auth.logout',
          resourceType: 'security',
          resourceId: existing.id,
          summary: `${existing.name} (${existing.role}) signed out, cleared cookie, and revoked active session tokens.`,
          outcome: 'success',
          metadata: {},
        });
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ==================== OIDC / Entra ID / Okta SSO ====================

  const OIDC_STATE_COOKIE = 'echoform_oidc_state';

  function getOidcConfig() {
    const issuer = process.env.ECHOFORM_OIDC_ISSUER?.trim().replace(/\/+$/, '') ?? '';
    const clientId = process.env.ECHOFORM_OIDC_CLIENT_ID?.trim() ?? '';
    const clientSecret = process.env.ECHOFORM_OIDC_CLIENT_SECRET?.trim() ?? '';
    const redirectUri = process.env.ECHOFORM_OIDC_REDIRECT_URI?.trim() ?? '';
    const allowedDomains = (process.env.ECHOFORM_OIDC_ALLOWED_DOMAINS ?? '')
      .split(',')
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    const configured = Boolean(issuer && clientId && clientSecret && redirectUri);
    return { issuer, clientId, clientSecret, redirectUri, allowedDomains, configured };
  }

  // GET /api/auth/oidc/status
  router.get('/oidc/status', (_req, res) => {
    const cfg = getOidcConfig();
    res.json({
      configured: cfg.configured,
      issuer: cfg.configured ? cfg.issuer : undefined,
      redirectUri: cfg.configured ? cfg.redirectUri : undefined,
    });
  });

  // GET /api/auth/oidc/start
  router.get('/oidc/start', async (req, res, next) => {
    try {
      const cfg = getOidcConfig();
      if (!cfg.configured) {
        res.status(503).json({
          error:
            'OIDC SSO is not configured. Set ECHOFORM_OIDC_ISSUER, ECHOFORM_OIDC_CLIENT_ID, ECHOFORM_OIDC_CLIENT_SECRET, and ECHOFORM_OIDC_REDIRECT_URI.',
        });
        return;
      }

      const discoveryUrl = `${cfg.issuer}/.well-known/openid-configuration`;
      const discRes = await safePinnedHttpRequest(discoveryUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: 5_000,
        ssrf: { allowLocalhostForDemo: false },
      });
      if (discRes.status < 200 || discRes.status >= 300) {
        res.status(502).json({ error: `OIDC discovery failed (HTTP ${discRes.status}).` });
        return;
      }

      const metadata = JSON.parse(discRes.bodyText) as {
        issuer?: string;
        authorization_endpoint?: string;
      };
      if (
        metadata.issuer &&
        metadata.issuer.trim().replace(/\/+$/, '') !== cfg.issuer
      ) {
        res.status(502).json({ error: 'OIDC discovery issuer mismatch.' });
        return;
      }
      if (!metadata.authorization_endpoint) {
        res.status(502).json({ error: 'OIDC discovery response missing authorization_endpoint.' });
        return;
      }
      await assertSafeOutboundUrlAsync(metadata.authorization_endpoint, {
        allowLocalhostForDemo: false,
      });

      const state = crypto.randomBytes(24).toString('base64url');
      const nonce = crypto.randomBytes(24).toString('base64url');
      const codeVerifier = crypto.randomBytes(32).toString('base64url');
      const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

      const signedStateCookie = signOidcStateCookie({
        state,
        nonce,
        codeVerifier,
        exp: Math.floor(Date.now() / 1000) + 300,
      });

      const secure = isRequestSecure(req);
      const cookieParts = [
        `${OIDC_STATE_COOKIE}=${encodeURIComponent(signedStateCookie)}`,
        'HttpOnly',
        'SameSite=Lax',
        'Path=/',
        'Max-Age=300',
      ];
      if (secure) cookieParts.push('Secure');
      res.append('Set-Cookie', cookieParts.join('; '));

      const authUrl = new URL(metadata.authorization_endpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', cfg.clientId);
      authUrl.searchParams.set('redirect_uri', cfg.redirectUri);
      authUrl.searchParams.set('scope', 'openid email profile');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('nonce', nonce);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');

      res.redirect(302, authUrl.toString());
    } catch (err) {
      next(err);
    }
  });

  // GET /api/auth/oidc/callback
  router.get('/oidc/callback', async (req, res, next) => {
    try {
      const cfg = getOidcConfig();
      if (!cfg.configured) {
        res.status(503).json({ error: 'OIDC SSO is not configured.' });
        return;
      }

      const cookies = parseCookies(req.header('cookie'));
      const rawStateCookie = cookies[OIDC_STATE_COOKIE] ?? '';
      const returnedState = typeof req.query.state === 'string' ? req.query.state : '';
      const code = typeof req.query.code === 'string' ? req.query.code : '';

      // Clear one-time state cookie immediately
      const secure = isRequestSecure(req);
      res.append(
        'Set-Cookie',
        `${OIDC_STATE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`
      );

      const statePayload = verifyOidcStateCookie(rawStateCookie);
      if (!statePayload || !returnedState || !code) {
        res.status(400).json({ error: 'Missing or expired OIDC state or authorization code.' });
        return;
      }
      const expectedBuf = Buffer.from(statePayload.state, 'utf8');
      const returnedBuf = Buffer.from(returnedState, 'utf8');
      if (
        expectedBuf.length !== returnedBuf.length ||
        !crypto.timingSafeEqual(expectedBuf, returnedBuf)
      ) {
        res.status(400).json({ error: 'Invalid OIDC state parameter.' });
        return;
      }

      const discoveryUrl = `${cfg.issuer}/.well-known/openid-configuration`;
      const discRes = await safePinnedHttpRequest(discoveryUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: 5_000,
        ssrf: { allowLocalhostForDemo: false },
      });
      if (discRes.status < 200 || discRes.status >= 300) {
        res.status(502).json({ error: `OIDC discovery failed (HTTP ${discRes.status}).` });
        return;
      }

      const metadata = JSON.parse(discRes.bodyText) as {
        issuer?: string;
        token_endpoint?: string;
        userinfo_endpoint?: string;
        jwks_uri?: string;
      };
      if (metadata.issuer && metadata.issuer.trim().replace(/\/+$/, '') !== cfg.issuer) {
        res.status(502).json({ error: 'OIDC discovery issuer mismatch.' });
        return;
      }
      if (!metadata.token_endpoint || !metadata.jwks_uri) {
        res.status(502).json({
          error: 'OIDC discovery response missing required token_endpoint or jwks_uri.',
        });
        return;
      }

      const [tokenRes, jwksRes] = await Promise.all([
        safePinnedHttpRequest(metadata.token_endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: cfg.redirectUri,
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            code_verifier: statePayload.codeVerifier,
          }).toString(),
          timeoutMs: 5_000,
          ssrf: { allowLocalhostForDemo: false },
        }),
        safePinnedHttpRequest(metadata.jwks_uri, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeoutMs: 5_000,
          ssrf: { allowLocalhostForDemo: false },
        }),
      ]);

      if (tokenRes.status < 200 || tokenRes.status >= 300) {
        res.status(401).json({ error: `OIDC token exchange failed (HTTP ${tokenRes.status}).` });
        return;
      }
      if (jwksRes.status < 200 || jwksRes.status >= 300) {
        res.status(502).json({ error: `OIDC JWKS fetch failed (HTTP ${jwksRes.status}).` });
        return;
      }

      const tokens = JSON.parse(tokenRes.bodyText) as {
        access_token?: string;
        id_token?: string;
      };
      const jwksPayload = JSON.parse(jwksRes.bodyText) as { keys?: JwkKey[] };
      if (!tokens.id_token || !Array.isArray(jwksPayload.keys) || jwksPayload.keys.length === 0) {
        res.status(401).json({
          error: 'OIDC identity provider did not return a verifiable ID token or JWKS keys.',
        });
        return;
      }

      const verifiedIdToken = verifyOidcIdToken({
        idToken: tokens.id_token,
        jwks: jwksPayload.keys,
        expectedIssuer: cfg.issuer,
        expectedAudience: cfg.clientId,
        expectedNonce: statePayload.nonce,
      });
      if (!verifiedIdToken.ok) {
        res.status(401).json({ error: verifiedIdToken.error });
        return;
      }

      const claims = verifiedIdToken.claims;
      let email = claims.email_verified ? (claims.email ?? '') : '';
      let emailVerified = claims.email_verified === true;
      let displayName = claims.name ?? '';

      // If email/verification was omitted from ID token, fetch UserInfo and verify matching sub + email_verified===true
      if ((!email || !emailVerified) && metadata.userinfo_endpoint && tokens.access_token) {
        const userInfoRes = await safePinnedHttpRequest(metadata.userinfo_endpoint, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${tokens.access_token}`,
            Accept: 'application/json',
          },
          timeoutMs: 5_000,
          ssrf: { allowLocalhostForDemo: false },
        });
        if (userInfoRes.status >= 200 && userInfoRes.status < 300) {
          const profile = JSON.parse(userInfoRes.bodyText) as {
            sub?: string;
            email?: string;
            name?: string;
            email_verified?: boolean;
          };
          if (profile.sub && profile.sub !== claims.sub) {
            res.status(401).json({ error: 'OIDC UserInfo subject (sub) mismatch.' });
            return;
          }
          if (profile.email_verified === true && typeof profile.email === 'string') {
            email = profile.email.trim().toLowerCase();
            emailVerified = true;
          }
          if (!displayName && typeof profile.name === 'string') {
            displayName = profile.name.trim();
          }
        }
      }

      if (!emailVerified || !email || !email.includes('@')) {
        res.status(403).json({
          error: 'OIDC sign-in requires a verified email address (email_verified=true).',
        });
        return;
      }

      if (cfg.allowedDomains.length > 0) {
        const emailDomain = email.split('@')[1]?.toLowerCase() ?? '';
        if (!cfg.allowedDomains.includes(emailDomain)) {
          res.status(403).json({
            error: `OIDC email domain "${emailDomain}" is not permitted for this tenant.`,
          });
          return;
        }
      }

      // Link strictly on (issuer, sub) to prevent email-collision account takeover
      const existingByOidc = await db.getUserByOidcIdentity(claims.iss, claims.sub);
      let user: AuthUser;
      let tokenVersion = 0;
      let provisioned = false;

      if (existingByOidc) {
        if (!existingByOidc.active) {
          res.status(403).json({ error: 'Your Echoform account is deactivated.' });
          return;
        }
        tokenVersion = existingByOidc.tokenVersion;
        user = (await db.updateUserLastLogin(existingByOidc.id)) ?? existingByOidc;
      } else {
        const existingByEmail = await db.getUserByEmail(email);
        if (existingByEmail) {
          // Never auto-link by email alone (especially admin accounts) unless explicitly enabled
          const allowEmailLinking = process.env.ECHOFORM_OIDC_ALLOW_EMAIL_LINKING === 'true';
          if (!allowEmailLinking || existingByEmail.role === 'admin') {
            res.status(403).json({
              error:
                'An account with this email already exists and is not linked to your OIDC subject (iss+sub). Contact an administrator.',
            });
            return;
          }
          if (!existingByEmail.active) {
            res.status(403).json({ error: 'Your Echoform account is deactivated.' });
            return;
          }
          await db.linkUserOidcIdentity(existingByEmail.id, claims.iss, claims.sub);
          tokenVersion = existingByEmail.tokenVersion;
          user = (await db.updateUserLastLogin(existingByEmail.id)) ?? existingByEmail;
        } else {
          if (process.env.ECHOFORM_OIDC_AUTO_PROVISION === 'false') {
            res.status(403).json({
              error: 'Automatic OIDC user provisioning is disabled. Contact an administrator.',
            });
            return;
          }
          const created = await db.createUser({
            email,
            name: displayName || email.split('@')[0] || 'SSO User',
            passwordHash: hashPassword(crypto.randomBytes(32).toString('hex')),
            role: resolveOidcProvisionedRole(claims),
            title: 'SSO Provisioned Analyst',
            department: 'Enterprise Operations',
            active: true,
            mustChangePassword: false,
            oidcIssuer: claims.iss,
            oidcSub: claims.sub,
          });
          provisioned = true;
          tokenVersion = 0;
          user = (await db.updateUserLastLogin(created.id)) ?? created;
        }
      }

      setSessionCookie(req, res, user, tokenVersion);

      await appendAudit(db, {
        actorId: user.id,
        actorName: user.name,
        actorRole: user.role,
        appSource: 'admin',
        action: 'auth.oidc_login',
        resourceType: 'security',
        resourceId: user.id,
        summary: `${user.name} (${user.role}) authenticated via verified OIDC SSO (${cfg.issuer}).`,
        outcome: 'success',
        metadata: { email: user.email, issuer: cfg.issuer, sub: claims.sub, provisioned },
      });

      res.redirect(302, '/workforce');
    } catch (err) {
      next(err);
    }
  });

  return router;
}
