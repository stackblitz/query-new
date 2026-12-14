import crypto from 'crypto';
import { and, desc, eq, gt, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { insertAuditEvents } from '@/lib/audit';
import { db } from '@/lib/db';
import { runCrossOrg } from '@/lib/db/org-context';
import { apiTokens, oauthAuthorizationCodes, oauthRefreshTokenHistory, profiles } from '@/lib/db/schema';
import { orgMemberCondition, orgMembershipRowCondition } from '@/lib/orgs/membership';
import { orgActiveCondition } from '@/lib/orgs/status';
import { generateRawToken, hashToken, tokenPrefix } from '../tokens';
import { clientHash } from './clients';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_CODE_TTL_SECONDS,
  REFRESH_TOKEN_PREFIX,
  REFRESH_TOKEN_TTL_SECONDS,
} from './config';
import { verifyPkce } from './pkce';

/**
 * Authorization codes and the grants they turn into.
 *
 * A grant is an api_tokens row (see the schema's comment), so resolveToken
 * authenticates its access token exactly like a personal token: revoked,
 * disabled user, left the org, suspended org all 401. Only codes, refreshes
 * and revocation live here.
 *
 * Creating and revoking a grant is audited in the same transaction, as
 * api_token.create / api_token.revoke with the grant's id: a restore's access
 * replay (src/lib/orgs/reapply-access.ts) re-applies these revocations too.
 */

/** The actor of revocations no person asked for: a replayed code, a reused refresh token. */
const SYSTEM_ACTOR = 'system:mcp-oauth';

/**
 * How long after a rotation the replaced refresh token is only refused, not
 * treated as theft: a client that sent two refreshes at once, or lost the
 * response to one, would otherwise lose its grant.
 */
const REFRESH_REUSE_GRACE_MS = 60_000;

/**
 * Live grants one user may hold in an org. Clients register anew on each
 * connection (the client_id is stateless), so reconnecting can't replace the
 * old grant by client; past this, the oldest are revoked instead.
 */
export const MAX_GRANTS_PER_USER = 10;

export class OAuthGrantError extends Error {
  constructor(readonly error: 'invalid_grant' | 'invalid_request', message: string) {
    super(message);
    this.name = 'OAuthGrantError';
  }
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Outcome = { ok: true; response: TokenResponse } | { ok: false; message: string };

const after = (seconds: number, now: number) => new Date(now + seconds * 1000);
const INVALID_REFRESH = 'The refresh token is invalid, expired or revoked';

function newTokenPair(now: number) {
  const access = generateRawToken();
  const refresh = REFRESH_TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  return {
    response: { access_token: access, token_type: 'Bearer' as const, expires_in: ACCESS_TOKEN_TTL_SECONDS, refresh_token: refresh },
    columns: {
      tokenHash: hashToken(access),
      prefix: tokenPrefix(access),
      expiresAt: after(ACCESS_TOKEN_TTL_SECONDS, now),
      refreshTokenHash: hashToken(refresh),
      refreshExpiresAt: after(REFRESH_TOKEN_TTL_SECONDS, now),
    },
  };
}

async function emailOf(tx: Tx, userId: string): Promise<string> {
  const [row] = await tx.select({ email: profiles.email }).from(profiles).where(eq(profiles.id, userId)).limit(1);
  return row?.email ?? `deleted-user:${userId}`;
}

/** Revokes grant `tokenId` (if still live) and audits it. */
async function revokeGrant(tx: Tx, tokenId: string, now: number, actor: string | null, reason: string): Promise<void> {
  const [revoked] = await tx
    // org-scope: the grant is found by id; its row names the org it acts in.
    .update(apiTokens)
    .set({ revokedAt: new Date(now) })
    .where(and(eq(apiTokens.id, tokenId), isNull(apiTokens.revokedAt)))
    .returning({ orgId: apiTokens.orgId, userId: apiTokens.userId });
  if (!revoked) return;
  await insertAuditEvents(tx, [
    { orgId: revoked.orgId, actorEmail: actor ?? (await emailOf(tx, revoked.userId)), action: 'api_token.revoke', target: tokenId, metadata: { reason } },
  ]);
}

/**
 * Records a user's approval and returns the code to send the client. Runs in
 * the approving request's org: the grant acts there.
 */
export async function createAuthorizationCode(
  input: { userId: string; orgId: string; clientId: string; clientName: string; redirectUri: string; codeChallenge: string },
  now: number = Date.now(),
): Promise<string> {
  const code = crypto.randomBytes(32).toString('base64url');
  // The table only grows by approvals; this user's spent ones go here.
  await db
    .delete(oauthAuthorizationCodes)
    .where(and(eq(oauthAuthorizationCodes.userId, input.userId), eq(oauthAuthorizationCodes.orgId, input.orgId), lt(oauthAuthorizationCodes.expiresAt, new Date(now))));
  await db.insert(oauthAuthorizationCodes).values({
    orgId: input.orgId,
    userId: input.userId,
    codeHash: hashToken(code),
    clientHash: clientHash(input.clientId),
    clientName: input.clientName,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    expiresAt: after(AUTHORIZATION_CODE_TTL_SECONDS, now),
  });
  return code;
}

/**
 * The authorization_code grant (RFC 6749 §4.1.3, PKCE §4.6). The code is
 * claimed before it is checked, so a failed attempt (wrong verifier, wrong
 * client) spends it too: whoever holds a stolen code gets one try. A code
 * presented again revokes the grant it produced, since one of the two
 * presenters is not the client.
 */
export async function exchangeAuthorizationCode(
  input: { code: string | null; clientId: string; redirectUri: string | null; codeVerifier: string | null },
  now: number = Date.now(),
): Promise<TokenResponse> {
  if (!input.code) throw new OAuthGrantError('invalid_request', 'code is required');
  const codeHash = hashToken(input.code);
  const invalid = 'The authorization code is invalid, expired or already used';
  // As resolveToken: while the sign-in policy can't be read, the deployment org's codes are refused.
  const member = await orgMemberCondition(oauthAuthorizationCodes.userId, oauthAuthorizationCodes.orgId).catch(() =>
    orgMembershipRowCondition(oauthAuthorizationCodes.userId, oauthAuthorizationCodes.orgId),
  );

  // Failures return rather than throw, so the claim (and a replay's
  // revocation) commit with them.
  const result = await runCrossOrg('an authorization code names the org its grant acts in', () => db.transaction(async (tx): Promise<Outcome> => {
    const [claimed] = await tx
      // org-scope: the code is the grant; its row names the org it acts in.
      .update(oauthAuthorizationCodes)
      .set({ usedAt: new Date(now) })
      .where(and(eq(oauthAuthorizationCodes.codeHash, codeHash), isNull(oauthAuthorizationCodes.usedAt)))
      .returning();

    if (!claimed) {
      const [replayed] = await tx
        .select({ tokenId: oauthAuthorizationCodes.tokenId })
        // org-scope: a replayed code is looked up by its hash alone, in whichever org it was issued.
        .from(oauthAuthorizationCodes)
        .where(eq(oauthAuthorizationCodes.codeHash, codeHash))
        .limit(1);
      if (replayed?.tokenId) await revokeGrant(tx, replayed.tokenId, now, SYSTEM_ACTOR, 'authorization code replayed');
      return { ok: false, message: invalid };
    }

    if (
      claimed.expiresAt.getTime() <= now ||
      claimed.clientHash !== clientHash(input.clientId) ||
      claimed.redirectUri !== input.redirectUri ||
      !verifyPkce(input.codeVerifier, claimed.codeChallenge)
    ) {
      return { ok: false, message: invalid };
    }

    // Disabling, removing or leaving revokes only grants that exist; one minted
    // from a code approved before that would outlive it (and a re-enable).
    const [stillAdmitted] = await tx
      .select({ id: oauthAuthorizationCodes.id })
      .from(oauthAuthorizationCodes)
      .innerJoin(profiles, eq(profiles.id, oauthAuthorizationCodes.userId))
      .where(
        and(
          eq(oauthAuthorizationCodes.id, claimed.id),
          eq(oauthAuthorizationCodes.orgId, claimed.orgId),
          isNull(profiles.disabledAt),
          member,
          orgActiveCondition(oauthAuthorizationCodes.orgId),
        ),
      )
      .limit(1);
    if (!stillAdmitted) return { ok: false, message: invalid };

    const { response, columns } = newTokenPair(now);
    const [grant] = await tx
      .insert(apiTokens)
      .values({
        orgId: claimed.orgId,
        userId: claimed.userId,
        name: claimed.clientName,
        oauthClientName: claimed.clientName,
        oauthClientHash: claimed.clientHash,
        ...columns,
      })
      .returning({ id: apiTokens.id });
    await tx
      .update(oauthAuthorizationCodes)
      .set({ tokenId: grant.id })
      .where(and(eq(oauthAuthorizationCodes.id, claimed.id), eq(oauthAuthorizationCodes.orgId, claimed.orgId)));
    await insertAuditEvents(tx, [
      {
        orgId: claimed.orgId,
        actorEmail: await emailOf(tx, claimed.userId),
        action: 'api_token.create',
        target: grant.id,
        metadata: { name: claimed.clientName, oauth: true },
      },
    ]);

    const surplus = await tx
      .select({ id: apiTokens.id })
      .from(apiTokens)
      .where(
        and(
          eq(apiTokens.userId, claimed.userId),
          eq(apiTokens.orgId, claimed.orgId),
          isNotNull(apiTokens.oauthClientHash),
          isNull(apiTokens.revokedAt),
          gt(apiTokens.refreshExpiresAt, new Date(now)),
        ),
      )
      .orderBy(desc(apiTokens.createdAt), desc(apiTokens.id))
      .offset(MAX_GRANTS_PER_USER);
    for (const old of surplus) await revokeGrant(tx, old.id, now, SYSTEM_ACTOR, 'grant limit reached');
    return { ok: true, response };
  }));

  if (!result.ok) throw new OAuthGrantError('invalid_grant', result.message);
  return result.response;
}

/**
 * The refresh_token grant (RFC 6749 §6), with rotation: the grant's access
 * and refresh tokens are both replaced, so a refresh token works once. The
 * UPDATE does the whole check in one statement, so two concurrent refreshes
 * with the same token cannot both succeed.
 *
 * Every replaced refresh token goes to oauth_refresh_token_history. One
 * presented again after REFRESH_REUSE_GRACE_MS means someone other than the
 * client holds the grant, so it is revoked (RFC 9700 §4.14.2): whoever
 * refreshed first, attacker or client, loses it, and the user connects again.
 *
 * Bound to the client by its hash, not by verifying the client_id's
 * signature, so grants outlive an AUTH_SECRET rotation.
 */
export async function refreshGrant(
  input: { refreshToken: string | null; clientId: string },
  now: number = Date.now(),
): Promise<TokenResponse> {
  if (!input.refreshToken?.startsWith(REFRESH_TOKEN_PREFIX)) throw new OAuthGrantError('invalid_grant', INVALID_REFRESH);
  const presented = hashToken(input.refreshToken);
  const client = clientHash(input.clientId);
  const { response, columns } = newTokenPair(now);

  const result = await runCrossOrg('a refresh token names its org', () => db.transaction(async (tx): Promise<Outcome> => {
    const [rotated] = await tx
      // org-scope: the refresh token is the grant; its row names the org it acts in.
      .update(apiTokens)
      .set(columns)
      .where(
        and(
          eq(apiTokens.refreshTokenHash, presented),
          eq(apiTokens.oauthClientHash, client),
          isNull(apiTokens.revokedAt),
          gt(apiTokens.refreshExpiresAt, new Date(now)),
        ),
      )
      .returning({ id: apiTokens.id, orgId: apiTokens.orgId });
    if (rotated) {
      await tx.insert(oauthRefreshTokenHistory).values({ orgId: rotated.orgId, tokenId: rotated.id, tokenHash: presented, rotatedAt: new Date(now) });
      // Older than a refresh token's life: expired anyway, nothing left to detect.
      await tx
        .delete(oauthRefreshTokenHistory)
        .where(
          and(
            eq(oauthRefreshTokenHistory.tokenId, rotated.id),
            eq(oauthRefreshTokenHistory.orgId, rotated.orgId),
            lt(oauthRefreshTokenHistory.rotatedAt, new Date(now - REFRESH_TOKEN_TTL_SECONDS * 1000)),
          ),
        );
      return { ok: true, response };
    }

    const [reused] = await tx
      .select({ tokenId: oauthRefreshTokenHistory.tokenId, rotatedAt: oauthRefreshTokenHistory.rotatedAt })
      // org-scope: a reused refresh token is looked up by its hash alone, in whichever org its grant acts.
      .from(oauthRefreshTokenHistory)
      .innerJoin(apiTokens, eq(apiTokens.id, oauthRefreshTokenHistory.tokenId))
      .where(and(eq(oauthRefreshTokenHistory.tokenHash, presented), eq(apiTokens.oauthClientHash, client), isNull(apiTokens.revokedAt)))
      .limit(1);
    if (reused && now - reused.rotatedAt.getTime() > REFRESH_REUSE_GRACE_MS) {
      await revokeGrant(tx, reused.tokenId, now, SYSTEM_ACTOR, 'refresh token reused');
    }
    return { ok: false, message: INVALID_REFRESH };
  }));

  if (!result.ok) throw new OAuthGrantError('invalid_grant', result.message);
  return result.response;
}

/**
 * Token revocation (RFC 7009): either of a grant's tokens ends the grant.
 * Only OAuth grants, and only the presenting client's; a personal token is
 * revoked from Settings. Unknown tokens are not an error (§2.2).
 */
export async function revokeOAuthToken(raw: string, clientId: string, now: number = Date.now()): Promise<void> {
  const hash = hashToken(raw);
  await runCrossOrg('a token names its org', () => db.transaction(async (tx) => {
    const [grant] = await tx
      .select({ id: apiTokens.id })
      // org-scope: the token is the grant; its row names the org it acts in.
      .from(apiTokens)
      .where(
        and(
          or(eq(apiTokens.tokenHash, hash), eq(apiTokens.refreshTokenHash, hash)),
          isNotNull(apiTokens.oauthClientHash),
          eq(apiTokens.oauthClientHash, clientHash(clientId)),
          isNull(apiTokens.revokedAt),
        ),
      )
      .limit(1);
    if (grant) await revokeGrant(tx, grant.id, now, null, 'revoked by the app');
  }));
}
