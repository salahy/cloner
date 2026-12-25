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
  signSessionToken,
  verifyPassword,
} from '../services/cryptoService.js';
import { createRateLimiter } from '../services/securityMiddleware.js';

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

  return router;
}
