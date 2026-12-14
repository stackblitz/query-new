import type { ProfileRole } from '@/lib/db/schema';

/**
 * Whether someone with `actorRole` reaches someone with `targetRole` under the
 * rules in ./manage.ts: only an owner reaches an owner; owners and admins reach
 * admins and members. Roles only: whether the actor may act at all is
 * isAdminRole's. Its own module, free of DB code, so the impersonation route
 * asks the same rule without loading the role writers.
 */
export function reachesRole(actorRole: ProfileRole, targetRole: ProfileRole): boolean {
  return targetRole !== 'owner' || actorRole === 'owner';
}
