/**
 * Whether `user` (getAuthenticatedUser's result) is someone acting as another
 * person: an org admin's impersonation (POST /api/admin/impersonate) or a
 * platform admin's support session, which sets `isImpersonating`
 * too; `supportSessionId` is checked as well so the guard can't drift from it.
 *
 * Routes that mint a credential or change an identity refuse while this is
 * true: the result would outlive the impersonation and let the admin
 * keep acting as the member, with nothing tying later use back to them.
 */
export function isActingAsSomeoneElse(user: { email: string; isImpersonating?: boolean; supportSessionId?: string }): boolean {
  return user.isImpersonating === true || Boolean(user.supportSessionId);
}
