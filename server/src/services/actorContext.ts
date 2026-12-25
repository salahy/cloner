import type { Request } from 'express';
import type { UserRole } from '@cloner/shared';

export interface ActorContext {
  id: string;
  name: string;
  role: UserRole;
}

export const DEFAULT_ACTOR: ActorContext = {
  id: 'usr_maya_chen',
  name: 'Maya Chen',
  role: 'maker',
};

const VALID_ROLES = new Set<UserRole>(['maker', 'checker', 'admin', 'auditor']);

export function extractActorContext(req: Request): ActorContext {
  const rawId = req.header('X-Echoform-Actor-Id')?.trim();
  const rawName = req.header('X-Echoform-Actor-Name')?.trim();
  const rawRole = req.header('X-Echoform-Actor-Role')?.trim().toLowerCase();

  const role: UserRole =
    rawRole && VALID_ROLES.has(rawRole as UserRole)
      ? (rawRole as UserRole)
      : DEFAULT_ACTOR.role;

  return {
    id: rawId && rawId.length > 0 ? rawId : DEFAULT_ACTOR.id,
    name: rawName && rawName.length > 0 ? rawName : DEFAULT_ACTOR.name,
    role,
  };
}
