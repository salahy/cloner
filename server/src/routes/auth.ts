import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AuthSessionState, AuthUser, UserRole } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import {
  DEFAULT_ACTOR,
  SESSION_COOKIE_NAME,
  extractCookieActor,
  getAuthMode,
} from '../services/actorContext.js';
import { appendAudit } from '../services/auditService.js';
import {
  getEncryptionStatus,
  hashPassword,
  signSessionToken,
  verifyPassword,
} from '../services/cryptoService.js';
import {
  assertSafeOutboundUrlAsync,
  createRateLimiter,
  parseCookies,
} from '../services/securityMiddleware.js';

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(200),
});

const demoSwitchSchema = z.object({
  role: z.enum(['maker', 'checker', 'admin', 'auditor']),
});

const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 7;

function setSessionCookie(req: Request, res: Response, user: AuthUser): void {
  const token = signSessionToken(
    {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    },
    SESSION_MAX_AGE_SEC
  );
  const isSecure =
    req.secure ||
    req.header('x-forwarded-proto')?.toLowerCase() === 'https' ||
    process.env.NODE_ENV === 'production';

  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${SESSION_MAX_AGE_SEC}`,
  ];
  if (isSecure) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res: Response): void {
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`
  );
}

function buildSessionState(authenticated: boolean, user: AuthUser): AuthSessionState {
  return {
    authenticated,
    authMode: getAuthMode(),
    encryptionAtRest: getEncryptionStatus().enabled,
    user,
  };
}

function fallbackDemoUser(db: ClonerDatabase, req: Request): AuthUser {
  const headerId = req.header('X-Echoform-Actor-Id')?.trim();
  if (headerId) {
    const byId = db.getUserById(headerId);
    if (byId) {
      const { passwordHash: _ignored, ...safe } = byId;
      return safe;
    }
  }

  const headerRole = req.header('X-Echoform-Actor-Role')?.trim().toLowerCase() as
    | UserRole
    | undefined;
  if (headerRole && ['maker', 'checker', 'admin', 'auditor'].includes(headerRole)) {
    const byRole = db.getUserByRole(headerRole);
    if (byRole) return byRole;
  }

  const maya = db.getUserById(DEFAULT_ACTOR.id) ?? db.getUserByRole('maker');
  if (maya) {
    if ('passwordHash' in maya) {
      const { passwordHash: _ignored, ...safe } = maya;
      return safe;
    }
    return maya;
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

export function createAuthRouter(db: ClonerDatabase): Router {
  const router = Router();
  const loginLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
    keyPrefix: 'auth-login',
  });

  // GET /api/auth/me
  router.get('/me', (req, res, next) => {
    try {
      const cookieActor = extractCookieActor(req);
      if (cookieActor) {
        const dbUser = db.getUserById(cookieActor.id);
        if (dbUser && dbUser.active) {
          const { passwordHash: _ignored, ...safeUser } = dbUser;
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

      const demoUser = fallbackDemoUser(db, req);
      res.json(buildSessionState(false, demoUser));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/auth/login
  router.post('/login', loginLimiter, (req, res, next) => {
    try {
      const parsed = loginSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Valid email and password are required',
        });
        return;
      }

      const record = db.getUserByEmail(parsed.data.email);
      if (!record || !record.active || !verifyPassword(parsed.data.password, record.passwordHash)) {
        appendAudit(db, {
          actorId: record?.id ?? 'usr_unknown',
          actorName: record?.name ?? parsed.data.email,
          actorRole: record?.role ?? 'auditor',
          appSource: 'admin',
          action: 'auth.login_failed',
          resourceType: 'security',
          resourceId: parsed.data.email.toLowerCase(),
          summary: `Failed password login attempt for ${parsed.data.email.toLowerCase()}.`,
          outcome: 'blocked',
          metadata: { email: parsed.data.email.toLowerCase() },
        });
        res.status(401).json({ error: 'Invalid email or password' });
        return;
      }

      const updatedUser = db.updateUserLastLogin(record.id) ?? {
        id: record.id,
        email: record.email,
        name: record.name,
        role: record.role,
        title: record.title,
        department: record.department,
        active: record.active,
        createdAt: record.createdAt,
        lastLoginAt: new Date().toISOString(),
      };

      setSessionCookie(req, res, updatedUser);

      appendAudit(db, {
        actorId: updatedUser.id,
        actorName: updatedUser.name,
        actorRole: updatedUser.role,
        appSource: 'admin',
        action: 'auth.login',
        resourceType: 'security',
        resourceId: updatedUser.id,
        summary: `${updatedUser.name} (${updatedUser.role}) authenticated via scrypt credentials and received a signed HttpOnly session cookie.`,
        outcome: 'success',
        metadata: { email: updatedUser.email, authMode: getAuthMode() },
      });

      res.json(buildSessionState(true, updatedUser));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/auth/demo-switch
  router.post('/demo-switch', (req, res, next) => {
    try {
      if (getAuthMode() === 'enforced') {
        res.status(403).json({
          error: 'Demo role switching is disabled when ECHOFORM_AUTH_MODE=enforced or NODE_ENV=production.',
        });
        return;
      }

      const parsed = demoSwitchSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Valid role (maker, checker, admin, auditor) is required',
        });
        return;
      }

      const user = db.getUserByRole(parsed.data.role);
      if (!user) {
        res.status(404).json({ error: `No active demo user found for role "${parsed.data.role}"` });
        return;
      }

      const updatedUser = db.updateUserLastLogin(user.id) ?? user;
      setSessionCookie(req, res, updatedUser);

      appendAudit(db, {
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
  router.post('/logout', (req, res) => {
    const existing = extractCookieActor(req);
    clearSessionCookie(res);
    if (existing) {
      appendAudit(db, {
        actorId: existing.id,
        actorName: existing.name,
        actorRole: existing.role,
        appSource: 'admin',
        action: 'auth.logout',
        resourceType: 'security',
        resourceId: existing.id,
        summary: `${existing.name} (${existing.role}) signed out and cleared session cookie.`,
        outcome: 'success',
        metadata: {},
      });
    }
    res.json({ ok: true });
  });

  // ==================== OIDC / Entra ID / Okta SSO ====================

  const OIDC_STATE_COOKIE = 'echoform_oidc_state';

  function getOidcConfig() {
    const issuer = process.env.ECHOFORM_OIDC_ISSUER?.trim().replace(/\/+$/, '') ?? '';
    const clientId = process.env.ECHOFORM_OIDC_CLIENT_ID?.trim() ?? '';
    const clientSecret = process.env.ECHOFORM_OIDC_CLIENT_SECRET?.trim() ?? '';
    const redirectUri = process.env.ECHOFORM_OIDC_REDIRECT_URI?.trim() ?? '';
    const configured = Boolean(issuer && clientId && clientSecret && redirectUri);
    return { issuer, clientId, clientSecret, redirectUri, configured };
  }

  function decodeIdTokenPayload(idToken: string): Record<string, unknown> | null {
    const parts = idToken.split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    try {
      const json = Buffer.from(parts[1], 'base64url').toString('utf8');
      const parsed = JSON.parse(json) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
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
      await assertSafeOutboundUrlAsync(discoveryUrl, { allowLocalhostForDemo: false });
      const discRes = await fetch(discoveryUrl, {
        method: 'GET',
        redirect: 'error',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      });
      if (!discRes.ok) {
        res.status(502).json({ error: `OIDC discovery failed (HTTP ${discRes.status}).` });
        return;
      }

      const metadata = (await discRes.json()) as { authorization_endpoint?: string };
      if (!metadata.authorization_endpoint) {
        res.status(502).json({ error: 'OIDC discovery response missing authorization_endpoint.' });
        return;
      }
      await assertSafeOutboundUrlAsync(metadata.authorization_endpoint, {
        allowLocalhostForDemo: false,
      });

      const state = crypto.randomBytes(24).toString('base64url');
      const isSecure =
        req.secure ||
        req.header('x-forwarded-proto')?.toLowerCase() === 'https' ||
        process.env.NODE_ENV === 'production';
      const cookieParts = [
        `${OIDC_STATE_COOKIE}=${encodeURIComponent(state)}`,
        'HttpOnly',
        'SameSite=Lax',
        'Path=/',
        'Max-Age=300',
      ];
      if (isSecure) cookieParts.push('Secure');
      res.append('Set-Cookie', cookieParts.join('; '));

      const authUrl = new URL(metadata.authorization_endpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', cfg.clientId);
      authUrl.searchParams.set('redirect_uri', cfg.redirectUri);
      authUrl.searchParams.set('scope', 'openid email profile');
      authUrl.searchParams.set('state', state);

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
      const expectedState = cookies[OIDC_STATE_COOKIE] ?? '';
      const returnedState = typeof req.query.state === 'string' ? req.query.state : '';
      const code = typeof req.query.code === 'string' ? req.query.code : '';

      // Clear one-time state cookie immediately
      res.append(
        'Set-Cookie',
        `${OIDC_STATE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`
      );

      if (!expectedState || !returnedState || !code) {
        res.status(400).json({ error: 'Missing OIDC state or authorization code.' });
        return;
      }
      const expectedBuf = Buffer.from(expectedState);
      const returnedBuf = Buffer.from(returnedState);
      if (
        expectedBuf.length !== returnedBuf.length ||
        !crypto.timingSafeEqual(expectedBuf, returnedBuf)
      ) {
        res.status(400).json({ error: 'Invalid OIDC state parameter.' });
        return;
      }

      const discoveryUrl = `${cfg.issuer}/.well-known/openid-configuration`;
      await assertSafeOutboundUrlAsync(discoveryUrl, { allowLocalhostForDemo: false });
      const discRes = await fetch(discoveryUrl, {
        method: 'GET',
        redirect: 'error',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      });
      if (!discRes.ok) {
        res.status(502).json({ error: `OIDC discovery failed (HTTP ${discRes.status}).` });
        return;
      }

      const metadata = (await discRes.json()) as {
        token_endpoint?: string;
        userinfo_endpoint?: string;
      };
      if (!metadata.token_endpoint) {
        res.status(502).json({ error: 'OIDC discovery response missing token_endpoint.' });
        return;
      }
      await assertSafeOutboundUrlAsync(metadata.token_endpoint, {
        allowLocalhostForDemo: false,
      });

      const tokenRes = await fetch(metadata.token_endpoint, {
        method: 'POST',
        redirect: 'error',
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
        }).toString(),
        signal: AbortSignal.timeout(5_000),
      });
      if (!tokenRes.ok) {
        res.status(401).json({ error: `OIDC token exchange failed (HTTP ${tokenRes.status}).` });
        return;
      }

      const tokens = (await tokenRes.json()) as {
        access_token?: string;
        id_token?: string;
      };

      let email = '';
      let displayName = '';

      if (metadata.userinfo_endpoint && tokens.access_token) {
        await assertSafeOutboundUrlAsync(metadata.userinfo_endpoint, {
          allowLocalhostForDemo: false,
        });
        const userInfoRes = await fetch(metadata.userinfo_endpoint, {
          method: 'GET',
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${tokens.access_token}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(5_000),
        });
        if (userInfoRes.ok) {
          const profile = (await userInfoRes.json()) as {
            email?: string;
            preferred_username?: string;
            name?: string;
            email_verified?: boolean;
          };
          if (profile.email_verified === false) {
            res.status(403).json({ error: 'OIDC account email is not verified.' });
            return;
          }
          email = (profile.email ?? profile.preferred_username ?? '').trim().toLowerCase();
          displayName = (profile.name ?? '').trim();
        }
      }

      if (!email && tokens.id_token) {
        const claims = decodeIdTokenPayload(tokens.id_token);
        if (claims?.email_verified === false) {
          res.status(403).json({ error: 'OIDC ID token email is not verified.' });
          return;
        }
        const claimedEmail =
          typeof claims?.email === 'string'
            ? claims.email
            : typeof claims?.preferred_username === 'string'
            ? claims.preferred_username
            : '';
        email = claimedEmail.trim().toLowerCase();
        if (typeof claims?.name === 'string') {
          displayName = claims.name.trim();
        }
      }

      if (!email || !email.includes('@')) {
        res.status(400).json({ error: 'OIDC identity provider did not return an email address.' });
        return;
      }

      const existing = db.getUserByEmail(email);
      let user: AuthUser;
      if (existing) {
        if (!existing.active) {
          res.status(403).json({ error: 'Your Echoform account is deactivated.' });
          return;
        }
        user = db.updateUserLastLogin(existing.id) ?? {
          id: existing.id,
          email: existing.email,
          name: existing.name,
          role: existing.role,
          title: existing.title,
          department: existing.department,
          active: existing.active,
          createdAt: existing.createdAt,
          lastLoginAt: new Date().toISOString(),
        };
      } else {
        const created = db.createUser({
          email,
          name: displayName || email.split('@')[0] || 'SSO User',
          passwordHash: hashPassword(crypto.randomBytes(32).toString('hex')),
          role: 'maker',
          title: 'SSO Provisioned Analyst',
          department: 'Enterprise Operations',
          active: true,
        });
        user = db.updateUserLastLogin(created.id) ?? created;
      }

      const token = signSessionToken(
        {
          sub: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        },
        SESSION_MAX_AGE_SEC
      );
      const isSecure =
        req.secure ||
        req.header('x-forwarded-proto')?.toLowerCase() === 'https' ||
        process.env.NODE_ENV === 'production';
      const sessionCookieParts = [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
        'HttpOnly',
        'SameSite=Lax',
        'Path=/',
        `Max-Age=${SESSION_MAX_AGE_SEC}`,
      ];
      if (isSecure) sessionCookieParts.push('Secure');
      res.append('Set-Cookie', sessionCookieParts.join('; '));

      appendAudit(db, {
        actorId: user.id,
        actorName: user.name,
        actorRole: user.role,
        appSource: 'admin',
        action: 'auth.oidc_login',
        resourceType: 'security',
        resourceId: user.id,
        summary: `${user.name} (${user.role}) authenticated via OIDC SSO (${cfg.issuer}).`,
        outcome: 'success',
        metadata: { email: user.email, issuer: cfg.issuer, provisioned: !existing },
      });

      res.redirect(302, '/workforce');
    } catch (err) {
      next(err);
    }
  });

  return router;
}
