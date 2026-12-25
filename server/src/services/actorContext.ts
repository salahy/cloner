import type { Request } from 'express';
import type { UserRole } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { appendAudit } from './auditService.js';
import { verifySessionToken } from './cryptoService.js';
import { parseCookies } from './securityMiddleware.js';

export const SESSION_COOKIE_NAME = 'echoform_session';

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
  authSource?: 'cookie' | 'header' | 'default' | 'system';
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

export function getAuthMode(): 'demo_hybrid' | 'enforced' {
  if (
    process.env.ECHOFORM_AUTH_MODE?.trim().toLowerCase() === 'enforced' ||
    process.env.NODE_ENV === 'production'
  ) {
    return 'enforced';
  }
  return 'demo_hybrid';
}

export function extractCookieActor(req: Request): ActorContext | null {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken) return null;

  const verified = verifySessionToken(rawToken);
  if (!verified) return null;

  return {
    id: verified.sub,
    name: verified.name,
    role: verified.role,
    email: verified.email,
    authenticated: true,
    authSource: 'cookie',
  };
}

/**
 * Resolves the active operator identity for RBAC, Four-Eyes Dual Control, and Audit Trails.
 * - Signed HttpOnly `echoform_session` cookie ALWAYS takes precedence over headers.
 * - In `enforced` auth mode, untrusted `X-Echoform-Actor-*` headers are IGNORED completely.
 * - In `demo_hybrid` mode (local dev / tests), falls back to actor headers then Maya Chen.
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
 * - If an `echoform_session` cookie is present and cryptographically valid, looks up `db.getUserById(verified.sub)`.
 * - Revoked (missing) or deactivated (`!user.active`) cookie users are rejected as unauthenticated `auditor`.
 * - Active cookie users return their live DB role/name/email.
 */
export function resolveVerifiedActor(req: Request, db: ClonerDatabase): ActorContext {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (rawToken) {
    const verified = verifySessionToken(rawToken);
    if (verified) {
      const dbUser = db.getUserById(verified.sub);
      if (!dbUser || !dbUser.active) {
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

export function requireAdminRole(
  actor: ActorContext,
  db: ClonerDatabase,
  actionDesc: string
): void {
  if (actor.role !== 'admin') {
    const msg = `Admin RBAC Enforcement: ${actor.name} (${actor.role}) is not authorized to ${actionDesc}. Sign in as an Admin.`;
    appendAudit(db, {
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

export function forbidAuditorRole(
  actor: ActorContext,
  db: ClonerDatabase,
  actionDesc: string
): void {
  if (actor.role === 'auditor') {
    const msg = `RBAC Read-Only Enforcement: Auditor ${actor.name} cannot ${actionDesc}.`;
    appendAudit(db, {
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
