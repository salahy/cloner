import type { Request } from 'express';
import type { UserRole, WorkerTokenSummary } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { appendAudit } from './auditService.js';
import { verifySessionToken, type SessionTokenPayload } from './cryptoService.js';
import { parseCookies } from './securityMiddleware.js';

export const SESSION_COOKIE_NAME = 'echoform_session';
export const HOST_SESSION_COOKIE_NAME = '__Host-echoform_session';

export class HttpError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export interface ActorContext {
  id: string;
  name: string;
  role: UserRole;
  email?: string;
  authenticated?: boolean;
  authSource?: 'cookie' | 'header' | 'default' | 'system' | 'worker_token';
  mustChangePassword?: boolean;
  tokenVersion?: number;
  sessionExp?: number;
  sessionIdleExp?: number;
  sessionJti?: string;
}

export type WorkerAuthenticatedRequest = Request & {
  workerToken?: WorkerTokenSummary;
};

/**
 * Extracts a dedicated worker API token from `X-Echoform-Worker-Token` or
 * `Authorization: Bearer <token>`.
 */
export function extractWorkerTokenFromRequest(req: Request): string | undefined {
  const headerToken = req.header('x-echoform-worker-token')?.trim();
  if (headerToken && headerToken.length > 0) {
    return headerToken;
  }
  const authHeader = req.header('authorization')?.trim();
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token.length > 0) {
      return token;
    }
  }
  return undefined;
}

export const DEFAULT_ACTOR: ActorContext = {
  id: 'usr_maya_chen',
  name: 'Maya Chen',
  role: 'maker',
  email: 'maya.chen@meridianbank.internal',
  authenticated: false,
  authSource: 'default',
};

const VALID_ROLES = new Set<UserRole>(['maker', 'checker', 'admin', 'auditor']);
const warnedDemoHybridRejections = new Set<string>();

export function resetAuthModeWarningForTesting(): void {
  warnedDemoHybridRejections.clear();
}

/**
 * Returns true ONLY when the configured bind host is an explicit loopback address.
 */
export function isLoopbackBindHost(rawHost: string | undefined = process.env.HOST): boolean {
  const normalized = (rawHost ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

/**
 * Resolves the effective authentication mode (fail-closed default: `enforced`).
 * `demo_hybrid` is permitted ONLY when:
 *   1. ECHOFORM_AUTH_MODE=demo_hybrid is explicitly set, AND
 *   2. NODE_ENV !== 'production', AND
 *   3. HOST is explicitly bound to loopback (127.0.0.1, ::1, or localhost).
 * Any attempt to enable demo_hybrid on a non-loopback or production bind logs loudly
 * and runs in `enforced` mode anyway.
 */
export function getAuthMode(): 'demo_hybrid' | 'enforced' {
  const requested = process.env.ECHOFORM_AUTH_MODE?.trim().toLowerCase();
  if (requested !== 'demo_hybrid') {
    return 'enforced';
  }

  const nodeEnv = process.env.NODE_ENV ?? '';
  const bindHost = process.env.HOST ?? '(unset)';
  if (nodeEnv === 'production' || !isLoopbackBindHost(process.env.HOST)) {
    const warnKey = `${nodeEnv}|${bindHost}`;
    if (!warnedDemoHybridRejections.has(warnKey)) {
      warnedDemoHybridRejections.add(warnKey);
      console.error(
        `[Echoform Security] REFUSING ECHOFORM_AUTH_MODE=demo_hybrid (NODE_ENV=${
          nodeEnv || '(unset)'
        }, HOST=${bindHost}). demo_hybrid requires NODE_ENV!==production AND an explicit loopback bind (HOST=127.0.0.1 or ::1). Forcing authMode=enforced.`
      );
    }
    return 'enforced';
  }

  return 'demo_hybrid';
}

export function extractSessionTokenFromRequest(req: Request): string | undefined {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[HOST_SESSION_COOKIE_NAME] || cookies[SESSION_COOKIE_NAME] || undefined;
}

export function extractVerifiedSessionPayload(req: Request): SessionTokenPayload | null {
  const rawToken = extractSessionTokenFromRequest(req);
  if (!rawToken) return null;
  return verifySessionToken(rawToken);
}

export function extractCookieActor(req: Request): ActorContext | null {
  const verified = extractVerifiedSessionPayload(req);
  if (!verified) return null;

  return {
    id: verified.sub,
    name: verified.name,
    role: verified.role,
    email: verified.email,
    authenticated: true,
    authSource: 'cookie',
    tokenVersion: verified.tv,
    sessionExp: verified.exp,
    sessionIdleExp: verified.idleExp,
    sessionJti: verified.jti,
  };
}

/**
 * Resolves the active operator identity for RBAC, Four-Eyes Dual Control, and Audit Trails.
 * - Signed HttpOnly session cookie ALWAYS takes precedence over headers.
 * - In `enforced` auth mode (the default), untrusted `X-Echoform-Actor-*` headers are IGNORED completely.
 * - In `demo_hybrid` mode (explicit loopback dev/test only), falls back to actor headers then Maya Chen.
 */
export function extractActorContext(req: Request): ActorContext {
  const cookieActor = extractCookieActor(req);
  if (cookieActor) {
    return cookieActor;
  }

  if (getAuthMode() === 'enforced') {
    return {
      id: 'usr_unauthenticated',
      name: 'Unauthenticated',
      role: 'auditor',
      authenticated: false,
      authSource: 'default',
    };
  }

  const rawId = req.header('X-Echoform-Actor-Id')?.trim();
  const rawName = req.header('X-Echoform-Actor-Name')?.trim();
  const rawRole = req.header('X-Echoform-Actor-Role')?.trim().toLowerCase();

  const hasHeaders = Boolean(rawId || rawName || rawRole);
  const role: UserRole =
    rawRole && VALID_ROLES.has(rawRole as UserRole)
      ? (rawRole as UserRole)
      : DEFAULT_ACTOR.role;

  return {
    id: rawId && rawId.length > 0 ? rawId : DEFAULT_ACTOR.id,
    name: rawName && rawName.length > 0 ? rawName : DEFAULT_ACTOR.name,
    role,
    authenticated: false,
    authSource: hasHeaders ? 'header' : 'default',
  };
}

/**
 * Resolves and verifies the active operator against the live users table.
 * - Validates HMAC signature, absolute expiry, idle expiry, user existence, active status,
 *   and per-user `tokenVersion` (for immediate logout/password-change/deactivation revocation).
 * - Revoked, deactivated, or mismatched-tokenVersion cookie users are rejected as unauthenticated `auditor`.
 */
export async function resolveVerifiedActor(
  req: Request,
  db: ClonerDatabase
): Promise<ActorContext> {
  const rawToken = extractSessionTokenFromRequest(req);
  if (rawToken) {
    const verified = verifySessionToken(rawToken);
    if (verified) {
      const dbUser = await db.getUserById(verified.sub);
      if (!dbUser || !dbUser.active || dbUser.tokenVersion !== verified.tv) {
        return {
          id: 'usr_unauthenticated',
          name: 'Unauthenticated',
          role: 'auditor',
          authenticated: false,
          authSource: 'default',
        };
      }
      return {
        id: dbUser.id,
        name: dbUser.name,
        role: dbUser.role,
        email: dbUser.email,
        authenticated: true,
        authSource: 'cookie',
        mustChangePassword: dbUser.mustChangePassword,
        tokenVersion: dbUser.tokenVersion,
        sessionExp: verified.exp,
        sessionIdleExp: verified.idleExp,
        sessionJti: verified.jti,
      };
    }
  }

  if (getAuthMode() === 'enforced') {
    return {
      id: 'usr_unauthenticated',
      name: 'Unauthenticated',
      role: 'auditor',
      authenticated: false,
      authSource: 'default',
    };
  }

  return extractActorContext(req);
}

export async function requireAdminRole(
  actor: ActorContext,
  db: ClonerDatabase,
  actionDesc: string
): Promise<void> {
  if (actor.role !== 'admin') {
    const msg = `Admin RBAC Enforcement: ${actor.name} (${actor.role}) is not authorized to ${actionDesc}. Sign in as an Admin.`;
    await appendAudit(db, {
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      appSource: 'admin',
      action: 'rbac.admin_required_blocked',
      resourceType: 'security',
      resourceId: actionDesc.slice(0, 80),
      summary: msg,
      outcome: 'blocked',
      metadata: { attemptedRole: actor.role, actionDesc },
    });
    throw new HttpError(403, msg);
  }
}

export async function requireAdminOrAuditorRole(
  actor: ActorContext,
  db: ClonerDatabase,
  actionDesc: string
): Promise<void> {
  if (actor.role !== 'admin' && actor.role !== 'auditor') {
    const msg = `RBAC Enforcement: ${actor.name} (${actor.role}) is not authorized to ${actionDesc}. Sign in as an Admin or Auditor.`;
    await appendAudit(db, {
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      appSource: 'admin',
      action: 'rbac.admin_or_auditor_required_blocked',
      resourceType: 'security',
      resourceId: actionDesc.slice(0, 80),
      summary: msg,
      outcome: 'blocked',
      metadata: { attemptedRole: actor.role, actionDesc },
    });
    throw new HttpError(403, msg);
  }
}

export async function forbidAuditorRole(
  actor: ActorContext,
  db: ClonerDatabase,
  actionDesc: string
): Promise<void> {
  if (actor.role === 'auditor') {
    const msg = `RBAC Read-Only Enforcement: Auditor ${actor.name} cannot ${actionDesc}.`;
    await appendAudit(db, {
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      appSource: 'admin',
      action: 'rbac.auditor_write_blocked',
      resourceType: 'security',
      resourceId: actionDesc.slice(0, 80),
      summary: msg,
      outcome: 'blocked',
      metadata: { attemptedRole: actor.role, actionDesc },
    });
    throw new HttpError(403, msg);
  }
}
