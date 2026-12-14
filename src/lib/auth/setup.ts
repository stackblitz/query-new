import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { redactEmail } from '@/lib/redact-email';
import { normalizeEmail } from './validation';

// Server-only: the one-time setup link of a first-run install (nothing stored,
// no ORG_CONFIG_PACK; ./config.ts). While the install has no owner, every
// start mints a link, prints it to the server log and, when a sender is
// configured, emails it to BOOTSTRAP_ADMIN_EMAIL. Opening it (/setup) signs in
// as BOOTSTRAP_ADMIN_EMAIL, or as the address typed there, and makes that
// address owner. Printing a credential is deliberate: whoever reads the
// server log runs the install, so they are who should own it. A link works
// once, for SETUP_LINK_MAX_AGE_HOURS, and only while there is no owner; the
// first use ends every other link.
//
// Links are rows of app.auth_verification_tokens, beside email sign-in links,
// under an identifier no email normalises to. Only a hash is stored: plain
// SHA-256, where Auth.js salts its links' with AUTH_SECRET, so neither flow
// accepts the other's token.

export const SETUP_LINK_MAX_AGE_HOURS = 24;
export const SETUP_IDENTIFIER = 'setup:install';

type Env = Record<string, string | undefined>;

export function hashSetupToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The emails of the active owners: who a first-run install admits once it has one. */
export async function getFirstRunOwners(): Promise<string[]> {
  // Imported lazily, like every DB use reachable from ./config.ts.
  const { db } = await import('@/lib/db');
  const { profiles } = await import('@/lib/db/schema');
  const rows = await db
    .select({ email: profiles.email })
    .from(profiles)
    .where(and(eq(profiles.role, 'owner'), isNull(profiles.disabledAt)));
  return rows.flatMap((r) => (r.email ? [r.email] : []));
}

/** Whether setup links are accepted now: a first-run install with no owner (./config.ts offers the method). */
async function setupOpen(): Promise<boolean> {
  const [{ getAuthSettings }, { SIGN_IN_ORG_ID }] = await Promise.all([import('./config'), import('./sign-in-org')]);
  return (await getAuthSettings(SIGN_IN_ORG_ID)).providers.some((p) => p.type === 'setup');
}

/** Who the link signs in as: BOOTSTRAP_ADMIN_EMAIL when set, else the address typed on /setup. */
function setupEmail(typed: unknown, env: Env): string | null {
  const candidate = env.BOOTSTRAP_ADMIN_EMAIL?.trim() || (typeof typed === 'string' ? typed.trim() : '');
  return z.email().safeParse(candidate).success ? normalizeEmail(candidate) : null;
}

/** A new setup link while setup is open, else null. Earlier links keep working until they expire. */
export async function issueSetupLink(now = new Date()): Promise<string | null> {
  if (!(await setupOpen())) return null;
  const { db } = await import('@/lib/db');
  const { authVerificationTokens: t } = await import('@/lib/db/schema');
  const { getAppUrl } = await import('@/lib/app-url');
  const token = randomBytes(32).toString('base64url');
  await db.delete(t).where(and(eq(t.identifier, SETUP_IDENTIFIER), lt(t.expires, now)));
  await db.insert(t).values({
    identifier: SETUP_IDENTIFIER,
    tokenHash: hashSetupToken(token),
    expires: new Date(now.getTime() + SETUP_LINK_MAX_AGE_HOURS * 3_600_000),
  });
  return `${getAppUrl()}/setup?token=${token}`;
}

export type SetupLinkStatus = 'valid' | 'invalid' | 'closed';

/** What /setup shows for `token`: the form, "invalid or expired", or "already set up". */
export async function getSetupLinkStatus(token: unknown, now = new Date()): Promise<SetupLinkStatus> {
  if (!(await setupOpen())) return 'closed';
  if (typeof token !== 'string' || !token) return 'invalid';
  const { db } = await import('@/lib/db');
  const { authVerificationTokens: t } = await import('@/lib/db/schema');
  const [row] = await db
    .select({ expires: t.expires })
    .from(t)
    .where(and(eq(t.identifier, SETUP_IDENTIFIER), eq(t.tokenHash, hashSetupToken(token)), gt(t.expires, now)))
    .limit(1);
  return row ? 'valid' : 'invalid';
}

/**
 * Uses `token`: makes its address owner and ends every setup link, all under
 * the role lock (src/lib/roles/bootstrap.ts) so two uses, or a use racing a
 * seed, can't both make an owner. The setup provider's authorize
 * (src/lib/auth/providers.ts) calls it; the address returned is who signs in.
 */
export async function redeemSetupLink(
  token: unknown,
  typedEmail: unknown,
  env: Env = process.env,
  now = new Date(),
): Promise<{ email: string } | Exclude<SetupLinkStatus, 'valid'>> {
  if (typeof token !== 'string' || !token) return 'invalid';
  const email = setupEmail(typedEmail, env);
  if (!email) return 'invalid';
  if (!(await setupOpen())) return 'closed';

  const { db } = await import('@/lib/db');
  const { authVerificationTokens: t, profiles } = await import('@/lib/db/schema');
  const { ROLE_LOCK_KEY } = await import('@/lib/roles/bootstrap');
  const { PROFILE_ACCESS_CHANNEL } = await import('@/lib/db/pg-notify');

  const result = await db.transaction(async (tx): Promise<{ email: string } | 'invalid' | 'closed'> => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_LOCK_KEY}))`);
    // Active owners only, as getFirstRunOwners (and so setupOpen) counts them.
    const owners = await tx
      .select({ id: profiles.id })
      .from(profiles)
      .where(and(eq(profiles.role, 'owner'), isNull(profiles.disabledAt)))
      .limit(1);
    if (owners.length > 0) return 'closed';
    // Sign-in refuses a disabled profile after authorize (src/auth.ts), so
    // making it owner here would end every link and leave nobody signed in.
    const [existing] = await tx.select({ disabledAt: profiles.disabledAt }).from(profiles).where(eq(profiles.email, email)).limit(1);
    if (existing?.disabledAt) return 'invalid';
    // Deleted on use, in one statement, so two concurrent uses can't both succeed.
    const used = await tx
      .delete(t)
      .where(and(eq(t.identifier, SETUP_IDENTIFIER), eq(t.tokenHash, hashSetupToken(token)), gt(t.expires, now)))
      .returning({ identifier: t.identifier });
    if (used.length === 0) return 'invalid';
    await tx
      .insert(profiles)
      .values({ email, role: 'owner' })
      .onConflictDoUpdate({ target: profiles.email, set: { role: sql`excluded.role`, updatedAt: now } });
    await tx.delete(t).where(eq(t.identifier, SETUP_IDENTIFIER));
    await tx.execute(sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`);
    return { email };
  });

  if (typeof result === 'object') {
    const { invalidateProfileAccessCache } = await import('@/lib/admin');
    const { invalidateAuthSettingsCache } = await import('./config');
    invalidateProfileAccessCache();
    invalidateAuthSettingsCache();
    console.log(`[roles] Bootstrapped roles (setup link); owner: ${redactEmail(email)}`);
  }
  return result;
}

/**
 * Server start (src/instrumentation.ts): mints a setup link while setup is
 * open, prints it, and emails it to BOOTSTRAP_ADMIN_EMAIL when a sender is
 * configured. A failed email is logged, not thrown: the printed link still works.
 */
export async function announceSetupLink(env: Env = process.env): Promise<void> {
  const url = await issueSetupLink();
  if (!url) return;
  const bootstrapEmail = env.BOOTSTRAP_ADMIN_EMAIL?.trim();
  console.log(
    [
      `[setup] This install has no owner yet. Open this link within ${SETUP_LINK_MAX_AGE_HOURS} hours to sign in as its first owner${bootstrapEmail ? ` (${redactEmail(bootstrapEmail)})` : ''}:`,
      `[setup]   ${url}`,
      '[setup] It works once. Every start prints a new one until setup is done.',
    ].join('\n'),
  );
  if (!bootstrapEmail) return;
  const [{ getEmailStatus }, { SINGLE_ORG_ID }] = await Promise.all([import('@/lib/email/settings'), import('@/lib/db/schema')]);
  // The sign-in org: until the org is resolved before sign-in.
  if (!(await getEmailStatus(SINGLE_ORG_ID)).configured) return;
  const [{ sendEmail }, { setupLinkEmail }] = await Promise.all([import('@/lib/email/send'), import('@/lib/email/templates')]);
  try {
    await sendEmail(SINGLE_ORG_ID, bootstrapEmail, setupLinkEmail({ url, expiresInHours: SETUP_LINK_MAX_AGE_HOURS }));
    console.log('[setup] Also emailed the link to BOOTSTRAP_ADMIN_EMAIL.');
  } catch (err) {
    // sendEmail has logged its own failure, credentials redacted.
    console.error(`[setup] setup link not emailed: ${err instanceof Error ? err.name : 'unknown error'}`);
  }
}
